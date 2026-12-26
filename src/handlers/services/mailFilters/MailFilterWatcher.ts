import { Logging } from "@/logs";
import { AppEvents } from "@/utils/services/Events";
import { formatImapError } from "../../helpers/error.helper";
import { getAuthenticatedImapService } from "../../helpers/session.helper";
import { mailboxStorageService } from "../MailboxStorageService";
import { messageSyncService } from "../MessageSyncService";
import { streamPresence } from "../StreamPresence";
import { announceSync } from "../SyncAnnouncer";
import { folderDiffers } from "../folderDiff";
import imapBaseService from "../imapBaseService";
import { filterSettingsStore } from "./FilterSettingsStore";
import { serverFiltersEnabled } from "./MailFilterEngine";
import { hasActiveFilters } from "./filterPlan";

/**
 * Checks INBOX for accounts with filters on and no open AirSend tab, so
 * filters apply while nobody is signed in. An open stream already syncs
 * INBOX through IDLE and the folder watcher. The sync reports new mail to
 * MailFilterEngine through the arrival hook, like every other sync.
 */

const INBOX = "INBOX";
const DEFAULT_WATCH_MS = 60_000;
const MIN_WATCH_MS = 10_000;
const MAX_BACKOFF_MS = 10 * 60 * 1000;
const BATCH = 4;

/** MAIL_FILTER_WATCH_INTERVAL_MS; 0 turns the background check off. */
export function filterWatchInterval(): number {
	if (!serverFiltersEnabled()) return 0;
	const raw = process.env.MAIL_FILTER_WATCH_INTERVAL_MS;
	if (raw === undefined || raw.trim() === "") return DEFAULT_WATCH_MS;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) return 0;
	return Math.max(MIN_WATCH_MS, value);
}

export class MailFilterWatcher {
	private timer: NodeJS.Timeout | null = null;
	private running = false;
	private readonly backoff = new Map<
		number,
		{ count: number; until: number }
	>();

	start(): boolean {
		if (this.timer || filterWatchInterval() === 0) return Boolean(this.timer);
		const tick = () => {
			this.timer = setTimeout(() => {
				void this.runOnce().finally(() => {
					if (this.timer) tick();
				});
			}, filterWatchInterval() || DEFAULT_WATCH_MS);
			this.timer.unref?.();
		};
		tick();
		return true;
	}

	stop(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/** Returns how many accounts were synced. */
	async runOnce(): Promise<number> {
		if (this.running || filterWatchInterval() === 0) return 0;
		this.running = true;
		let synced = 0;
		try {
			const ids = await filterSettingsStore.connectionIds();
			for (let i = 0; i < ids.length; i += BATCH) {
				const results = await Promise.all(
					ids.slice(i, i + BATCH).map((id) => this.check(id)),
				);
				synced += results.filter(Boolean).length;
			}
		} catch (error) {
			Logging.dev(`[MailFilterWatcher] ${formatImapError(error)}`, "error");
		} finally {
			this.running = false;
		}
		return synced;
	}

	private async check(connectionId: number): Promise<boolean> {
		if (streamPresence.snapshot(connectionId).level !== "gone") return false;
		const blocked = this.backoff.get(connectionId);
		if (blocked && Date.now() < blocked.until) return false;
		try {
			const settings = await filterSettingsStore.load(connectionId);
			if (!hasActiveFilters(settings)) return false;
			const synced = await this.checkInbox(connectionId);
			this.backoff.delete(connectionId);
			return synced;
		} catch (error) {
			const count = (blocked?.count ?? 0) + 1;
			const wait = Math.min(filterWatchInterval() * 2 ** count, MAX_BACKOFF_MS);
			this.backoff.set(connectionId, { count, until: Date.now() + wait });
			Logging.dev(
				`[MailFilterWatcher] ${connectionId}: ${formatImapError(error)}`,
				"error",
			);
			return false;
		}
	}

	private async checkInbox(connectionId: number): Promise<boolean> {
		const user = await imapBaseService.getUserById(connectionId);
		if (!user) return false;
		const imap = await getAuthenticatedImapService(
			user.imap_username,
			connectionId,
		);
		const [current] = await imap.pathStatuses([INBOX]);
		const status = current?.status;
		if (!status) return false;
		if (
			!(await filterSettingsStore.readMark(connectionId)) &&
			status.uidNext > 0
		) {
			// Baseline from the live mailbox: mail already there is never filtered.
			await filterSettingsStore.writeMark(connectionId, {
				uidValidity: status.uidValidity,
				lastUid: status.uidNext - 1,
			});
		}
		const row = await mailboxStorageService.getMailboxByPath(
			connectionId,
			INBOX,
		);
		if (row && !folderDiffers(row, status)) return false;
		const delta = await messageSyncService.syncMailbox(
			imap,
			connectionId,
			INBOX,
		);
		await announceSync(
			{
				imap,
				email: user.imap_username,
				connectionId,
				publish: () => undefined,
				isClosed: () => false,
			},
			delta,
		);
		return true;
	}
}

export const mailFilterWatcher = new MailFilterWatcher();

AppEvents.on("start", () => {
	mailFilterWatcher.start();
});
AppEvents.on("shutdown", () => {
	mailFilterWatcher.stop();
});
