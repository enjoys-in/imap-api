import { MailboxEntity, type MessageEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import type { EmailSummary, ImapService, MailboxSession } from "./ImapService";
import { mailboxStorageService } from "./MailboxStorageService";
import {
	type StoredMessageInput,
	messageStorageService,
} from "./MessageStorageService";

const BACKFILL_CHUNK = 100;
const NEW_MESSAGE_CHUNK = 500;
/** Newest stored rows whose flags are re-read when the server has no CONDSTORE. */
const RECONCILE_WINDOW = 100;
/** Messages missing from the store that one sync fetches back in. */
const HEAL_CHUNK = 500;
const SYNC_WINDOW = 50;
const MAX_PASSES = 25;
/** Stored rows re-read per chunk when establishing a CONDSTORE baseline. */
const BASELINE_CHUNK = 500;

const toStored = (message: EmailSummary): StoredMessageInput => ({
	uid: message.uid,
	message_id: message.message_id ?? null,
	in_reply_to: message.in_reply_to ?? null,
	references: message.references ?? [],
	subject: message.subject ?? null,
	from_address: message.from ?? null,
	to_address: message.to ?? null,
	date: message.date ? new Date(message.date) : null,
	size: message.size ?? null,
	content_type: message.type ?? null,
	flags: Array.from(message.flags ?? []),
	attachments: message.attachments,
});

const sameFlags = (a: string[], b: string[]) =>
	a.length === b.length &&
	JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

export interface SyncDelta {
	path: string;
	added: (Omit<EmailSummary, "flags"> & { flags: string[] })[];
	stored: number;
	removed: number[];
	updated: { uid: number; flags: string[] }[];
	previousTotal: number;
	totalCount: number;
	unseenCount: number;
	uidNext: number;
	uidValidity: number;
}

/**
 * Where the next sync should resume. The SELECT snapshot of UIDNEXT is not
 * enough on its own: a message that arrives between SELECT and the
 * `UID FETCH cursor:*` is already stored, and resuming from the snapshot
 * would announce it a second time. Servers that omit UIDNEXT fall back to
 * the highest stored UID.
 */
async function nextCursor(
	mailboxId: number,
	uidNext: number,
	cursor: number | null,
): Promise<number | null> {
	const { max } = await messageStorageService.bounds(mailboxId);
	const candidates = [uidNext || 0, max > 0 ? max + 1 : 0, cursor ?? 0];
	const best = Math.max(...candidates);
	return best > 0 ? best : null;
}

/** New messages found by a sync, whichever caller ran it. */
export interface ArrivalEvent {
	connectionId: number;
	path: string;
	uids: number[];
	uidValidity: number;
}

export type ArrivalListener = (event: ArrivalEvent) => void | Promise<void>;

export class MessageSyncService {
	private readonly arrivalListeners = new Set<ArrivalListener>();

	/**
	 * Subscribe to new-message arrivals. Every sync consumes the arrivals it
	 * sees (the cursor moves on), so work that must see every new message,
	 * such as the vacation responder, hooks in here rather than into one of
	 * the callers (SSE stream, folder watcher, push watcher, page loads).
	 */
	onArrivals(listener: ArrivalListener): () => void {
		this.arrivalListeners.add(listener);
		return () => {
			this.arrivalListeners.delete(listener);
		};
	}

	private emitArrivals(event: ArrivalEvent): void {
		if (event.uids.length === 0) {
			return;
		}
		for (const listener of this.arrivalListeners) {
			try {
				void Promise.resolve(listener(event)).catch(() => undefined);
			} catch {
				// A failing listener must never break a sync.
			}
		}
	}

	private readonly inFlight = new Map<
		string,
		{ startedAt: number; deep: boolean; task: Promise<SyncDelta> }
	>();

	async getPage(
		imap: ImapService,
		connectionId: number,
		path: string,
		offset: number,
		limit: number,
		options: { stored?: boolean } = {},
	) {
		const mailbox = await mailboxStorageService.ensureMailbox(
			connectionId,
			path,
		);

		if (options.stored) {
			const stored = await this.storedPage(mailbox, offset, limit);
			if (stored) {
				return stored;
			}
		}

		return imap.withMailbox(path, async (box) => {
			const { exists, uidNext, uidValidity, highestModseq } = box.info;

			const { cursor, epochReset } = await this.resetIfStale(mailbox, box);
			const previousNext = cursor ?? mailbox.uid_next;
			const pulled = await this.pullNew(box, mailbox.id, limit, cursor);
			const fresh = new Set(pulled.map((message) => message.uid));
			if (!epochReset) {
				this.emitArrivals({
					connectionId,
					path,
					uidValidity,
					uids: pulled
						.filter((message) =>
							cursor !== null
								? true
								: previousNext !== null && message.uid >= previousNext,
						)
						.map((message) => message.uid),
				});
			}

			let rows: MessageEntity[] = [];
			for (let pass = 0; pass < MAX_PASSES; pass++) {
				rows = await messageStorageService.getPage(mailbox.id, offset, limit);
				if (rows.length < limit) {
					const added = await this.backfill(box, mailbox.id);
					if (added.length > 0) {
						for (const uid of added) {
							fresh.add(uid);
						}
						continue;
					}
				}
				const { removed } = await this.reconcile(
					box,
					mailbox.id,
					rows.filter((row) => !fresh.has(row.uid)),
				);
				if (removed.length === 0) {
					break;
				}
			}

			const synced = await nextCursor(mailbox.id, uidNext, cursor);
			await mailboxStorageService.updateMailboxCounts(
				connectionId,
				path,
				{
					total_count: exists,
					...(uidNext ? { uid_next: uidNext } : {}),
					uid_validity: uidValidity,
					...(synced !== null ? { synced_uid_next: synced } : {}),
					...(highestModseq ? { highest_modseq: highestModseq } : {}),
				},
				{ epochHandled: true },
			);

			return {
				emails: rows.map((row) => messageStorageService.toEmail(row)).reverse(),
				totalCount: exists,
				hasMore: offset + rows.length < exists,
				uidNext,
				uidValidity,
			};
		});
	}

	private async storedPage(
		mailbox: MailboxEntity,
		offset: number,
		limit: number,
	) {
		const synced =
			mailbox.synced_uid_next !== null &&
			mailbox.synced_uid_next !== undefined &&
			mailbox.uid_validity !== null &&
			mailbox.uid_validity !== undefined;
		if (!synced) {
			return null;
		}

		const total = Number(mailbox.total_count);
		const rows = await messageStorageService.getPage(mailbox.id, offset, limit);
		if (rows.length < limit && offset + rows.length < total) {
			return null;
		}

		return {
			emails: rows.map((row) => messageStorageService.toEmail(row)).reverse(),
			totalCount: total,
			hasMore: offset + rows.length < total,
			uidNext: Number(mailbox.uid_next ?? mailbox.synced_uid_next),
			uidValidity: Number(mailbox.uid_validity),
		};
	}

	async readStored(
		connectionId: number,
		path: string,
		offset: number,
		limit: number,
	) {
		const mailbox = await mailboxStorageService.ensureMailbox(
			connectionId,
			path,
		);
		const rows = await messageStorageService.getPage(mailbox.id, offset, limit);
		return rows.map((row) => messageStorageService.toEmail(row)).reverse();
	}

	/**
	 * Sync one folder. `deep` (manual refresh) also re-reads the flags of
	 * every stored message when the server cannot report flag changes
	 * itself (no CONDSTORE baseline); routine syncs only re-read the newest.
	 */
	async syncMailbox(
		imap: ImapService,
		connectionId: number,
		path: string,
		after: boolean | number = false,
		options: { deep?: boolean } = {},
	): Promise<SyncDelta> {
		const key = `${connectionId}:${path}`;
		const deep = Boolean(options.deep);
		const since = after === true ? Date.now() : after === false ? null : after;
		// A routine sync already running does not satisfy a deep request.
		const covers = (run: { startedAt: number; deep: boolean }) =>
			(since === null || run.startedAt > since) && (!deep || run.deep);

		const running = this.inFlight.get(key);
		if (running) {
			if (covers(running)) {
				return running.task;
			}
			await running.task.catch(() => undefined);
			const next = this.inFlight.get(key);
			if (next && covers(next)) {
				return next.task;
			}
		}

		const entry = {
			startedAt: Date.now(),
			deep,
			task: this.runSync(imap, connectionId, path, deep).finally(() => {
				if (this.inFlight.get(key) === entry) {
					this.inFlight.delete(key);
				}
			}),
		};
		this.inFlight.set(key, entry);
		return entry.task;
	}

	private async runSync(
		imap: ImapService,
		connectionId: number,
		path: string,
		deep = false,
	): Promise<SyncDelta> {
		const mailbox = await mailboxStorageService.ensureMailbox(
			connectionId,
			path,
		);

		return imap.withMailbox(path, async (box) => {
			const { exists, uidNext, uidValidity, highestModseq } = box.info;

			const { cursor, epochReset } = await this.resetIfStale(mailbox, box);
			const previousNext = cursor ?? mailbox.uid_next;
			const pulled = await this.pullNew(box, mailbox.id, SYNC_WINDOW, cursor);
			const fresh = new Set(pulled.map((message) => message.uid));
			// After a UIDVALIDITY change the old uid_next means nothing, so
			// re-pulled messages must not be announced (or pushed) as new.
			const arrived = epochReset
				? []
				: cursor !== null
					? pulled
					: pulled.filter(
							(message) => previousNext !== null && message.uid >= previousNext,
						);

			const refreshed = await this.refreshStored(
				imap,
				box,
				mailbox,
				fresh,
				cursor,
				epochReset,
			);
			const { modseqSafe } = refreshed;
			let { removed, updated } = refreshed;
			// Manual refresh without CONDSTORE: flags changed in another client
			// on older messages are only visible by re-reading them all.
			if (deep && !modseqSafe) {
				const full = await this.reconcileAll(box, mailbox.id, fresh);
				removed = [...new Set([...removed, ...full.removed])];
				const byUid = new Map(updated.map((change) => [change.uid, change]));
				for (const change of full.updated) byUid.set(change.uid, change);
				updated = [...byUid.values()];
			}

			const unseen = exists === 0 ? [] : await box.search({ seen: false });

			this.emitArrivals({
				connectionId,
				path,
				uidValidity,
				uids: arrived.map((message) => message.uid),
			});

			const synced = await nextCursor(mailbox.id, uidNext, cursor);
			await mailboxStorageService.updateMailboxCounts(
				connectionId,
				path,
				{
					total_count: exists,
					unseen_count: unseen.length,
					...(uidNext ? { uid_next: uidNext } : {}),
					uid_validity: uidValidity,
					...(synced !== null ? { synced_uid_next: synced } : {}),
					...(highestModseq ? { highest_modseq: highestModseq } : {}),
				},
				{ epochHandled: true },
			);
			// Only now is every stored message known to match the server as of
			// highestModseq; the next sync can ask for changes since then.
			if (modseqSafe && highestModseq) {
				await InjectRepository(MailboxEntity).update(
					{ id: mailbox.id },
					{ synced_modseq: highestModseq },
				);
			}

			return {
				path,
				added: arrived.map((message) => ({
					...message,
					flags: Array.from(message.flags ?? []),
				})),
				stored: pulled.length,
				removed,
				updated,
				previousTotal: Number(mailbox.total_count),
				totalCount: exists,
				unseenCount: unseen.length,
				uidNext: uidNext || (synced ?? 0),
				uidValidity,
			};
		});
	}

	/**
	 * Bring stored flags and removals up to date.
	 *
	 * With CONDSTORE and a trustworthy baseline (synced_modseq from an
	 * unbroken run of syncs), one FETCH ... CHANGEDSINCE covers the whole
	 * folder, and with QRESYNC its VANISHED list covers removals. Without a
	 * baseline the newest RECONCILE_WINDOW rows are diffed as before; when
	 * CONDSTORE is on, every stored row is diffed once so a baseline can be
	 * recorded.
	 */
	private async refreshStored(
		imap: ImapService,
		box: MailboxSession,
		mailbox: MailboxEntity,
		fresh: Set<number>,
		cursor: number | null,
		epochReset: boolean,
	): Promise<{
		removed: number[];
		updated: { uid: number; flags: string[] }[];
		modseqSafe: boolean;
	}> {
		const asModseq = (value: unknown): bigint | null => {
			try {
				return value === null || value === undefined || value === ""
					? null
					: BigInt(String(value));
			} catch {
				return null;
			}
		};
		const baselineValue =
			!epochReset && cursor !== null ? asModseq(mailbox.synced_modseq) : null;
		const baseline = baselineValue !== null ? baselineValue.toString() : null;
		const currentValue = asModseq(box.info.highestModseq);
		const current = currentValue !== null ? currentValue.toString() : null;

		if (
			baseline &&
			current &&
			baselineValue !== null &&
			currentValue !== null
		) {
			if (currentValue <= baselineValue) {
				// Nothing changed in the folder since the last full reconcile.
				return { removed: [], updated: [], modseqSafe: true };
			}
			const changes = await imap.changesSinceInSelected(baseline);
			if (changes) {
				const updated = [...changes.flags]
					.filter(([uid]) => !fresh.has(uid))
					.map(([uid, flags]) => ({ uid, flags }));
				await messageStorageService.updateFlags(mailbox.id, updated);
				let removed = changes.vanished.filter((uid) => !fresh.has(uid));
				await messageStorageService.deleteUids(mailbox.id, removed);
				if (!changes.vanishedReported) {
					// CONDSTORE alone does not report expunges.
					const gone = await this.detectRemovals(box, mailbox.id);
					removed = [...new Set([...removed, ...gone])];
				}
				return { removed, updated, modseqSafe: true };
			}
		}

		if (current && imap.condstoreEnabled()) {
			return {
				...(await this.reconcileAll(box, mailbox.id, fresh)),
				modseqSafe: true,
			};
		}

		// No CONDSTORE: re-read flags of the newest rows, and find removals
		// across everything stored (not only those rows).
		const rows = await messageStorageService.getPage(
			mailbox.id,
			0,
			RECONCILE_WINDOW,
		);
		const recent = await this.reconcile(
			box,
			mailbox.id,
			rows.filter((row) => !fresh.has(row.uid)),
		);
		const gone = await this.detectRemovals(box, mailbox.id);
		return {
			removed: [...new Set([...recent.removed, ...gone])],
			updated: recent.updated,
			modseqSafe: false,
		};
	}

	/**
	 * Messages deleted on the server (by any client) that are still stored,
	 * found without QRESYNC and without re-reading the whole folder.
	 *
	 * The store holds every server message between its lowest and highest
	 * stored UID (new mail is pulled from the cursor, older mail is backfilled
	 * downwards). Sequence numbers are dense, so the server's count for that
	 * range is seq(max) - seq(min) + 1. Two tiny FETCHes per sync therefore
	 * prove nothing was removed; only on a mismatch is the range searched
	 * and diffed.
	 * Messages the store is missing inside that range are fetched back in
	 * (not announced as new: they are not new mail).
	 */
	private async detectRemovals(
		box: MailboxSession,
		mailboxId: number,
	): Promise<number[]> {
		const { min, max, count } = await messageStorageService.bounds(mailboxId);
		if (count === 0) {
			return [];
		}
		// Server messages in [min, max] = seq(max) - seq(min) + 1. Independent of
		// EXISTS, so mail arriving meanwhile cannot mask a deletion.
		const first = await box.seqOf(min);
		const last = first === null ? null : await box.seqOf(max);
		if (first !== null && last !== null && last - first + 1 === count) {
			return [];
		}

		// Only the stored range: anything above it is new mail, which the
		// regular pull announces. (Filtering also guards against servers that
		// answer a range with UIDs outside it.)
		const onServer = new Set(
			(await box.search({ uid: `${min}:${max}` })).filter(
				(uid) => uid >= min && uid <= max,
			),
		);
		const stored = await messageStorageService.uids(mailboxId);
		const storedSet = new Set(stored);
		const removed = stored.filter((uid) => !onServer.has(uid));
		await messageStorageService.deleteUids(mailboxId, removed);

		const missing = [...onServer]
			.filter((uid) => !storedSet.has(uid))
			.sort((a, b) => b - a)
			.slice(0, HEAL_CHUNK);
		if (missing.length > 0) {
			const fetched = await box.fetch(missing.join(","), true);
			await messageStorageService.upsertMany(mailboxId, fetched.map(toStored));
		}
		return removed;
	}

	/** Diff every stored row against the server, chunk by chunk. */
	private async reconcileAll(
		box: MailboxSession,
		mailboxId: number,
		fresh: Set<number>,
	): Promise<{
		removed: number[];
		updated: { uid: number; flags: string[] }[];
	}> {
		const removed: number[] = [];
		const updated: { uid: number; flags: string[] }[] = [];
		const rows: MessageEntity[] = [];
		for (let offset = 0; ; offset += BASELINE_CHUNK) {
			const page = await messageStorageService.getPage(
				mailboxId,
				offset,
				BASELINE_CHUNK,
			);
			rows.push(...page);
			if (page.length < BASELINE_CHUNK) break;
		}
		const pending = rows.filter((row) => !fresh.has(row.uid));
		for (let i = 0; i < pending.length; i += BASELINE_CHUNK) {
			const result = await this.reconcile(
				box,
				mailboxId,
				pending.slice(i, i + BASELINE_CHUNK),
			);
			removed.push(...result.removed);
			updated.push(...result.updated);
		}
		return { removed, updated };
	}

	private async resetIfStale(
		mailbox: MailboxEntity,
		box: MailboxSession,
	): Promise<{ cursor: number | null; epochReset: boolean }> {
		const { exists, uidValidity } = box.info;
		const changed =
			mailbox.uid_validity !== null &&
			mailbox.uid_validity !== undefined &&
			Number(mailbox.uid_validity) !== uidValidity;
		if (exists === 0 || changed) {
			await messageStorageService.deleteAll(mailbox.id);
			return { cursor: null, epochReset: changed };
		}
		return { cursor: mailbox.synced_uid_next, epochReset: false };
	}

	private async pullNew(
		box: MailboxSession,
		mailboxId: number,
		window: number,
		cursor: number | null,
	): Promise<EmailSummary[]> {
		const { exists, uidNext } = box.info;
		if (exists === 0) {
			return [];
		}

		const { max } = await messageStorageService.bounds(mailboxId);
		let fetched: EmailSummary[] = [];

		if (max === 0 || cursor === null) {
			const start = Math.max(exists - window + 1, 1);
			fetched = await box.fetch(`${start}:${exists}`, false);
		} else if (!uidNext || uidNext > cursor) {
			// No UIDNEXT from the server: ask for everything from the cursor on.
			if (uidNext && uidNext - cursor <= NEW_MESSAGE_CHUNK) {
				fetched = await box.fetch(`${cursor}:*`, true);
			} else {
				const uids = await box.search({ uid: `${cursor}:*` });
				for (let i = 0; i < uids.length; i += NEW_MESSAGE_CHUNK) {
					fetched.push(
						...(await box.fetch(
							uids.slice(i, i + NEW_MESSAGE_CHUNK).join(","),
							true,
						)),
					);
				}
			}
			fetched = fetched.filter((message) => message.uid >= cursor);
		}

		await messageStorageService.upsertMany(mailboxId, fetched.map(toStored));
		return fetched;
	}

	private async backfill(
		box: MailboxSession,
		mailboxId: number,
	): Promise<number[]> {
		const { min } = await messageStorageService.bounds(mailboxId);
		if (min <= 1) {
			return [];
		}

		const older = await box.search({ uid: `1:${min - 1}` });
		if (older.length === 0) {
			return [];
		}

		const chunk = older.sort((a, b) => a - b).slice(-BACKFILL_CHUNK);
		const fetched = await box.fetch(chunk.join(","), true);
		await messageStorageService.upsertMany(mailboxId, fetched.map(toStored));
		return fetched.map((message) => message.uid);
	}

	private async reconcile(
		box: MailboxSession,
		mailboxId: number,
		rows: MessageEntity[],
	): Promise<{
		removed: number[];
		updated: { uid: number; flags: string[] }[];
	}> {
		if (rows.length === 0) {
			return { removed: [], updated: [] };
		}

		const current = await box.flags(rows.map((row) => row.uid));
		const removed = rows
			.filter((row) => !current.has(row.uid))
			.map((row) => row.uid);
		const updated = rows
			.filter((row) => {
				const flags = current.get(row.uid);
				return flags !== undefined && !sameFlags(row.flags, flags);
			})
			.map((row) => ({
				uid: row.uid,
				flags: current.get(row.uid) as string[],
			}));

		await messageStorageService.deleteUids(mailboxId, removed);
		await messageStorageService.updateFlags(mailboxId, updated);
		for (const change of updated) {
			const row = rows.find((candidate) => candidate.uid === change.uid);
			if (row) {
				row.flags = change.flags;
			}
		}

		return { removed, updated };
	}
}

export const messageSyncService = new MessageSyncService();
