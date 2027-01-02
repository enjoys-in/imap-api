import type { MailboxEntity } from "@/factory/entities";
import { Logging } from "@/logs";
import { imapCache } from "../cache/ImapCacheService";
import { formatImapError } from "../helpers/error.helper";
import { getFolderSpecial } from "../helpers/folder.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import { ImapCapability } from "./CapabilityManager";
import { imapEventHub } from "./ImapEventHub";
import type { FolderStatus, ImapService } from "./ImapService";
import { ImapStreamEvent } from "./ImapStreamEvent";
import { mailboxStorageService } from "./MailboxStorageService";
import { messageMutationService } from "./MessageMutationService";
import { messageSyncService } from "./MessageSyncService";
import {
	type PresenceLevel,
	type PresenceSnapshot,
	presenceRank,
	streamPresence,
} from "./StreamPresence";
import { announceSync } from "./SyncAnnouncer";
import { syncFrequencyStore } from "./SyncFrequencyStore";
import { type CountedFolder, folderDiffers } from "./folderDiff";
import type { NotifyEvent } from "./imapNotify";
import { watchConfig } from "./watchConfig";

const MAX_BACKOFF_STEPS = 6;
const SWEEP_SLACK = 0.9;
const MIN_GRACE_MS = 1_000;
const HOT_SPECIALS = new Set(["Inbox", "Drafts", "Sent"]);
const INBOX = "INBOX";
const PUSH_GUARD_MS = 25_000;
/** Lets a burst of NOTIFY pushes gather into one check. */
const NOTIFY_DEBOUNCE_MS = 60;
/**
 * A pushed folder that our own move or flag change is still settling is
 * checked again after this long, instead of waiting for the next sweep.
 */
const NOTIFY_RETRY_MS = 2_000;

export function folderWatchInterval(): number {
	return watchConfig().sweepMs;
}

interface Watch {
	email: string;
	connectionId: number;
	subscribers: number;
	timer: NodeJS.Timeout | null;
	running: boolean;
	stopped: boolean;
	failures: number;
	lastSweep: number;
	level: PresenceLevel;
	wake: boolean;
	paths: Set<string>;
	unsubscribe: () => void;
	/** The connection whose NOTIFY pushes this watch listens to. */
	imap: ImapService | null;
	onNotify: (event: NotifyEvent) => void;
	/** Folders NOTIFY reported as changed, with the STATUS it sent. */
	pushed: Map<string, FolderStatus["status"]>;
	/** NOTIFY reported a created, deleted or renamed folder. */
	listChanged: boolean;
}

interface Plan {
	level: PresenceLevel;
	sweepEvery: number;
	hotEvery: number;
	goneInMs: number;
	relyOnPush: boolean;
}

export interface WatchCadence {
	inboxEverySeconds: number | null;
	foldersEverySeconds: number | null;
}

interface PathStatus {
	path: string;
	status: FolderStatus["status"];
}

export class FolderWatcher {
	private readonly watches = new Map<number, Watch>();

	acquire(email: string, connectionId: number): () => void {
		if (watchConfig().sweepMs === 0) {
			return () => undefined;
		}

		let watch = this.watches.get(connectionId);
		if (!watch) {
			const created: Watch = {
				email,
				connectionId,
				subscribers: 0,
				timer: null,
				running: false,
				stopped: false,
				failures: 0,
				lastSweep: 0,
				level: "active",
				wake: false,
				paths: new Set(),
				unsubscribe: () => undefined,
				imap: null,
				onNotify: () => undefined,
				pushed: new Map(),
				listChanged: false,
			};
			created.unsubscribe = streamPresence.subscribe(connectionId, (snapshot) =>
				this.nudge(created, snapshot),
			);
			created.onNotify = (event) => this.notified(created, event);
			this.watches.set(connectionId, created);
			this.schedule(created);
			void this.imapFor(created).catch(() => undefined);
			void syncFrequencyStore
				.load(connectionId)
				.then(() => this.refresh(connectionId))
				.catch((error) =>
					Logging.dev(`[FolderWatcher] ${email}: ${formatImapError(error)}`),
				);
			watch = created;
		}
		watch.subscribers++;

		const owner = watch;
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			owner.subscribers--;
			if (owner.subscribers <= 0) {
				this.stop(owner);
			}
		};
	}

	refresh(connectionId: number): void {
		const watch = this.watches.get(connectionId);
		if (watch && !watch.running) {
			this.schedule(watch);
		}
	}

	cadence(connectionId: number): WatchCadence {
		const watch = this.watches.get(connectionId);
		const plan = watch ? this.plan(watch) : null;
		if (!plan || plan.level === "gone") {
			return { inboxEverySeconds: null, foldersEverySeconds: null };
		}
		const folders = Math.round(plan.sweepEvery / 1000);
		return {
			inboxEverySeconds:
				plan.hotEvery && !plan.relyOnPush
					? Math.round(plan.hotEvery / 1000)
					: folders,
			foldersEverySeconds: folders,
		};
	}

	activeWatchers(): number {
		return this.watches.size;
	}

	subscriberCount(connectionId: number): number {
		return this.watches.get(connectionId)?.subscribers ?? 0;
	}

	private stop(watch: Watch) {
		watch.stopped = true;
		watch.unsubscribe();
		watch.imap?.offNotify(watch.onNotify);
		watch.imap = null;
		if (watch.timer) {
			clearTimeout(watch.timer);
			watch.timer = null;
		}
		if (this.watches.get(watch.connectionId) === watch) {
			this.watches.delete(watch.connectionId);
		}
	}

	private plan(watch: Watch): Plan {
		const config = watchConfig();
		const snapshot = streamPresence.snapshot(watch.connectionId);
		if (config.sweepMs === 0 || snapshot.level === "gone") {
			return {
				level: "gone",
				sweepEvery: 0,
				hotEvery: 0,
				goneInMs: 0,
				relyOnPush: false,
			};
		}
		const goneAt =
			(snapshot.lastSeen ?? 0) + config.pingWindowMs * config.maxMissedWindows;
		const goneInMs = Math.max(0, goneAt - Date.now());
		const plan = this.pollPlan(watch, snapshot.level, goneInMs);
		if (!watch.imap?.isNotifying()) {
			return plan;
		}
		// NOTIFY pushes every folder's changes: no hot-folder polling, and the
		// full sweep only as a slow safety net for a push that went missing.
		return {
			...plan,
			sweepEvery: plan.sweepEvery * config.notifySweepFactor,
			hotEvery: 0,
			relyOnPush: false,
		};
	}

	/** Polling timing for servers without NOTIFY. */
	private pollPlan(
		watch: Watch,
		level: Exclude<PresenceLevel, "gone">,
		goneInMs: number,
	): Plan {
		const config = watchConfig();
		const chosenMs = syncFrequencyStore.everyMs(watch.connectionId);
		if (chosenMs > 0) {
			return {
				level,
				sweepEvery: Math.max(chosenMs, config.sweepMs),
				hotEvery: PUSH_GUARD_MS,
				goneInMs,
				relyOnPush: true,
			};
		}
		if (level === "active") {
			return {
				level: "active",
				sweepEvery: config.sweepMs,
				hotEvery: config.hotMs,
				goneInMs,
				relyOnPush: false,
			};
		}
		return {
			level,
			sweepEvery: config.backgroundMs,
			hotEvery: 0,
			goneInMs,
			relyOnPush: false,
		};
	}

	/**
	 * The account's connection, listening to its NOTIFY pushes. The factory
	 * can replace the ImapService, so the listener follows the current one.
	 */
	private async imapFor(watch: Watch): Promise<ImapService> {
		const imap = await getAuthenticatedImapService(
			watch.email,
			watch.connectionId,
		);
		if (!watch.stopped && watch.imap !== imap) {
			watch.imap?.offNotify(watch.onNotify);
			watch.imap = imap;
			imap.onNotify(watch.onNotify);
		}
		return imap;
	}

	private notified(watch: Watch, event: NotifyEvent) {
		if (watch.stopped) {
			return;
		}
		switch (event.kind) {
			case "status":
				watch.pushed.set(event.path, event.status);
				break;
			case "list":
				watch.listChanged = true;
				break;
			case "ready":
			case "overflow":
				// NOTIFY was off for a while (new connection, or the server dropped
				// its queue): changes may have been missed, so sweep everything.
				watch.lastSweep = 0;
				break;
		}
		watch.wake = true;
		if (!watch.running) {
			this.schedule(watch);
		}
	}

	private nudge(watch: Watch, snapshot: PresenceSnapshot) {
		if (watch.stopped) {
			return;
		}
		const previous = watch.level;
		const raised = presenceRank(snapshot.level) > presenceRank(previous);
		watch.level = snapshot.level;
		if (snapshot.level === "gone") {
			return;
		}
		if (raised) {
			watch.lastSweep = 0;
		}
		if (presenceRank(snapshot.level) < presenceRank(previous)) {
			return;
		}
		watch.wake = true;
		if (!watch.running) {
			this.schedule(watch);
		}
	}

	private schedule(watch: Watch) {
		if (watch.stopped) {
			return;
		}
		const plan = this.plan(watch);
		watch.level = plan.level;
		if (watch.timer) {
			clearTimeout(watch.timer);
			watch.timer = null;
		}
		if (plan.level === "gone") {
			watch.wake = false;
			return;
		}
		const sweepDueIn = Math.max(
			MIN_GRACE_MS,
			watch.lastSweep + plan.sweepEvery - Date.now(),
		);
		const base = plan.relyOnPush
			? Math.min(plan.hotEvery, sweepDueIn)
			: plan.hotEvery || plan.sweepEvery;
		const backoff = Math.min(1 + watch.failures, MAX_BACKOFF_STEPS);
		const paced = base * backoff;
		const pushesWaiting = watch.pushed.size > 0 || watch.listChanged;
		let delay: number;
		if (watch.wake) {
			delay = pushesWaiting ? NOTIFY_DEBOUNCE_MS : 0;
		} else if (pushesWaiting) {
			delay = Math.min(paced, NOTIFY_RETRY_MS * backoff, plan.goneInMs + 5);
		} else {
			delay = Math.min(paced, plan.goneInMs + 5);
		}
		watch.wake = false;
		watch.timer = setTimeout(() => {
			watch.timer = null;
			void this.tick(watch);
		}, delay);
		watch.timer.unref?.();
	}

	private async tick(watch: Watch) {
		if (watch.running || watch.stopped) {
			return;
		}
		const plan = this.plan(watch);
		watch.level = plan.level;
		if (plan.level === "gone") {
			return;
		}

		watch.running = true;
		// Taken now so pushes that arrive during this check wait for the next.
		const pushed = new Map(watch.pushed);
		const listChanged = watch.listChanged;
		watch.pushed.clear();
		watch.listChanged = false;
		try {
			const now = Date.now();
			let sweep =
				listChanged || now - watch.lastSweep >= plan.sweepEvery * SWEEP_SLACK;
			if (!sweep && pushed.size > 0) {
				// A pushed folder the stored list lacks needs the full sweep.
				sweep = !(await this.checkPushed(watch, pushed));
			} else if (
				plan.relyOnPush &&
				!sweep &&
				!(await this.needsInboxCheck(watch))
			) {
				watch.failures = 0;
				return;
			}
			if (sweep || pushed.size === 0) {
				await this.check(watch, plan, sweep);
			}
			if (sweep) {
				watch.lastSweep = now;
			}
			await this.restoreFocus(watch);
			watch.failures = 0;
		} catch (error) {
			if (watch.failures === 0) {
				Logging.dev(
					`[FolderWatcher] ${watch.email}: ${formatImapError(error)}`,
				);
			}
			watch.failures++;
			// Keep what NOTIFY reported, so the retry still checks it.
			for (const [path, status] of pushed) {
				if (!watch.pushed.has(path)) {
					watch.pushed.set(path, status);
				}
			}
			watch.listChanged ||= listChanged;
		} finally {
			watch.running = false;
			this.schedule(watch);
		}
	}

	private async needsInboxCheck(watch: Watch): Promise<boolean> {
		const imap = await this.imapFor(watch);
		return (
			imap.capabilities.supports(ImapCapability.IDLE) && !imap.isPushing(INBOX)
		);
	}

	private publish(watch: Watch) {
		return (event: string, data: unknown) =>
			imapEventHub.publish(watch.email, event, data);
	}

	private hotPaths(rows: MailboxEntity[]) {
		return rows
			.filter(
				(row) =>
					row.path === "INBOX" ||
					HOT_SPECIALS.has(
						getFolderSpecial(row.name, row.special_use ?? undefined),
					),
			)
			.map((row) => row.path);
	}

	/**
	 * Sync the folders NOTIFY reported, using the STATUS it sent, the same way
	 * a sweep syncs a folder whose counts moved. Returns false, having done
	 * nothing, when a reported folder is not in the stored list yet.
	 */
	private async checkPushed(
		watch: Watch,
		pushed: Map<string, FolderStatus["status"]>,
	): Promise<boolean> {
		const imap = await this.imapFor(watch);
		const rows = await mailboxStorageService.getMailboxes(watch.connectionId);
		watch.paths = new Set(rows.map((row) => row.path));
		if ([...pushed.keys()].some((path) => !watch.paths.has(path))) {
			return false;
		}

		// A STATUS without every item (other servers) is read again here.
		const unread = [...pushed]
			.filter(([, status]) => !status)
			.map(([path]) => path);
		const read = new Map(
			unread.length > 0
				? (await imap.pathStatuses(unread)).map(
						({ path, status }) => [path, status] as const,
					)
				: [],
		);
		const statuses = [...pushed].map(([path, status]) => ({
			path,
			status: status ?? read.get(path) ?? null,
		}));
		if (watch.stopped) {
			return true;
		}

		const busy = new Set<string>();
		await this.syncDiffering(
			watch,
			imap,
			rows,
			statuses,
			new Set(),
			NOTIFY_RETRY_MS,
			busy,
		);
		// Our own change to that folder is still settling: look again shortly
		// rather than at the next sweep.
		for (const { path, status } of statuses) {
			if (busy.has(path) && !watch.pushed.has(path)) {
				watch.pushed.set(path, status);
			}
		}
		return true;
	}

	private async check(watch: Watch, plan: Plan, sweep: boolean) {
		const { email, connectionId } = watch;
		const imap = await this.imapFor(watch);
		// The NOTIFY safety sweep is slow; its long interval must not also keep
		// it off every folder we changed in the last minutes.
		const grace = imap.isNotifying()
			? NOTIFY_RETRY_MS
			: Math.max(MIN_GRACE_MS, plan.hotEvery || plan.sweepEvery);

		if (!sweep) {
			const rows = await mailboxStorageService.getMailboxes(connectionId);
			watch.paths = new Set(rows.map((row) => row.path));
			const wanted = this.hotPaths(rows);
			if (wanted.length === 0) {
				return;
			}
			const statuses = await imap.pathStatuses(wanted);
			if (watch.stopped) {
				return;
			}
			await this.syncDiffering(watch, imap, rows, statuses, new Set(), grace);
			return;
		}

		const listed = await imap.folderStatuses();
		if (watch.stopped) {
			return;
		}

		let rows = await mailboxStorageService.getMailboxes(connectionId);
		const listedPaths = new Set(listed.map(({ box }) => box.path));
		const knownPaths = new Set(rows.map((row) => row.path));
		const created = listed.filter(({ box }) => !knownPaths.has(box.path));
		const removed = rows.filter((row) => !listedPaths.has(row.path));

		if (created.length > 0 || removed.length > 0) {
			await mailboxStorageService.saveMailboxes(
				connectionId,
				listed.map(({ box }) => box),
			);
			rows = await mailboxStorageService.getMailboxes(connectionId);
			await imapCache.invalidateMailboxes(email);

			const publish = this.publish(watch);
			for (const { box, status } of created) {
				publish(ImapStreamEvent.MAILBOX_CHANGE, {
					path: box.path,
					count: status?.messages ?? 0,
					prevCount: status?.messages ?? 0,
					newCount: 0,
					totalCount: status?.messages ?? 0,
					unreadCount: status?.unseen ?? 0,
					messages: [],
					quota: null,
				});
			}
			for (const row of removed) {
				publish(ImapStreamEvent.MAILBOX_CHANGE, {
					path: row.path,
					count: 0,
					prevCount: 0,
					newCount: 0,
					totalCount: 0,
					unreadCount: 0,
					messages: [],
					quota: null,
				});
			}
		}

		watch.paths = new Set(rows.map((row) => row.path));
		await this.syncDiffering(
			watch,
			imap,
			rows,
			listed.map(({ box, status }) => ({ path: box.path, status })),
			new Set(created.map(({ box }) => box.path)),
			grace,
		);
	}

	private async syncDiffering(
		watch: Watch,
		imap: ImapService,
		rows: MailboxEntity[],
		statuses: PathStatus[],
		createdPaths: Set<string>,
		grace: number,
		busy?: Set<string>,
	) {
		const byPath = new Map(rows.map((row) => [row.path, row]));
		for (const { path, status } of statuses) {
			if (!status || watch.stopped) {
				continue;
			}
			const row = byPath.get(path);
			if (row && !folderDiffers(row, status)) {
				continue;
			}
			if (messageMutationService.isBusy(watch.connectionId, path, grace)) {
				busy?.add(path);
				continue;
			}
			await this.syncFolder(watch, imap, path, row, createdPaths.has(path));
		}
	}

	private async restoreFocus(watch: Watch) {
		if (!watch.paths.has(INBOX) || watch.stopped) {
			return;
		}
		try {
			const imap = await this.imapFor(watch);
			await imap.focus(INBOX);
		} catch {
			return;
		}
	}

	private async syncFolder(
		watch: Watch,
		imap: ImapService,
		path: string,
		before: CountedFolder | undefined,
		isNew: boolean,
	) {
		const { email, connectionId } = watch;
		const delta = await messageSyncService.syncMailbox(
			imap,
			connectionId,
			path,
		);

		const publish = this.publish(watch);
		const announced = await announceSync(
			{
				imap,
				email,
				connectionId,
				publish,
				isClosed: () => watch.stopped,
			},
			delta,
		);
		if (watch.stopped) {
			return;
		}

		const countsMoved =
			!before ||
			Number(before.total_count) !== delta.totalCount ||
			Number(before.unseen_count) !== delta.unseenCount;
		if (!announced && countsMoved && !isNew) {
			publish(ImapStreamEvent.MAILBOX_CHANGE, {
				path,
				count: delta.totalCount,
				prevCount: delta.totalCount,
				newCount: 0,
				totalCount: delta.totalCount,
				unreadCount: delta.unseenCount,
				messages: [],
				quota: null,
			});
		}
	}
}

export const folderWatcher = new FolderWatcher();
