import { UserSettingsEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import { In } from "typeorm";
import { mailboxStorageService } from "../MailboxStorageService";
import {
	type FilterSettings,
	JUNK_DEFAULTS,
	SCREENER_DEFAULTS,
	type ScreenedMessage,
	type ScreenerSettings,
} from "./filterTypes";
import {
	SCREENER_LIMITS,
	cleanJunk,
	cleanMuted,
	cleanRules,
	cleanScreener,
} from "./filterValidators";

/**
 * Filter settings and the filter high-water mark, kept as sections of the
 * per-account user_settings table (no extra table or column).
 */

export const FILTER_SECTIONS = ["rules", "junk", "screener", "muted"] as const;
export type FilterSection = (typeof FILTER_SECTIONS)[number];
export const isFilterSection = (value: string): value is FilterSection =>
	(FILTER_SECTIONS as readonly string[]).includes(value);

/** Highest INBOX UID already filtered, per UIDVALIDITY epoch. */
export interface FilterMark {
	uidValidity: number;
	lastUid: number;
}

const MARK_SECTION = "filter_state";

const CLEANERS = {
	rules: cleanRules,
	junk: cleanJunk,
	screener: cleanScreener,
	muted: cleanMuted,
} as const;

export type StoredFilters = FilterSettings & {
	stored: Record<FilterSection, boolean>;
};

export class FilterSettingsStore {
	private readonly locks = new Map<number, Promise<unknown>>();

	private get repo() {
		return InjectRepository(UserSettingsEntity);
	}

	/** Runs `task` after every earlier task for the same account (screener read-modify-write). */
	private withLock<T>(
		connectionId: number,
		task: () => Promise<T>,
	): Promise<T> {
		const previous = this.locks.get(connectionId) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(task);
		const tail = run.catch(() => undefined);
		this.locks.set(connectionId, tail);
		void tail.then(() => {
			if (this.locks.get(connectionId) === tail)
				this.locks.delete(connectionId);
		});
		return run;
	}

	private async write(connectionId: number, section: string, data: unknown) {
		await this.repo.upsert(
			{ connection_id: connectionId, section, data: data as never },
			["connection_id", "section"],
		);
	}

	async load(connectionId: number): Promise<StoredFilters> {
		const rows = await this.repo.find({
			where: { connection_id: connectionId, section: In([...FILTER_SECTIONS]) },
		});
		const raw = new Map(rows.map((row) => [row.section, row.data as unknown]));
		// Stored data was validated on write; cleaning again tolerates old shapes.
		const safe = <T>(section: FilterSection, fallback: T): T => {
			if (!raw.has(section)) return fallback;
			try {
				return CLEANERS[section](raw.get(section)) as T;
			} catch {
				return fallback;
			}
		};
		return {
			rules: safe("rules", []),
			junk: safe("junk", { ...JUNK_DEFAULTS }),
			screener: safe("screener", { ...SCREENER_DEFAULTS }),
			muted: safe("muted", []),
			stored: {
				rules: raw.has("rules"),
				junk: raw.has("junk"),
				screener: raw.has("screener"),
				muted: raw.has("muted"),
			},
		};
	}

	/** Validates and stores one section; the screener queue is merged, not replaced. */
	async save(connectionId: number, section: FilterSection, input: unknown) {
		const clean = CLEANERS[section](input);
		if (section !== "screener") {
			await this.write(connectionId, section, clean);
			return clean;
		}
		return this.withLock(connectionId, async () => {
			const current = (await this.load(connectionId)).screener;
			const merged = mergeScreener(current, clean as ScreenerSettings);
			await this.write(connectionId, section, merged);
			return merged;
		});
	}

	/** Records messages held by the screener on the server. */
	async hold(
		connectionId: number,
		held: { address: string; name: string; message: ScreenedMessage }[],
	): Promise<void> {
		if (held.length === 0) return;
		await this.withLock(connectionId, async () => {
			const screener = (await this.load(connectionId)).screener;
			const incoming: ScreenerSettings = { ...screener, queue: [] };
			for (const { address, name, message } of held) {
				const entry = incoming.queue.find((s) => s.address === address);
				if (entry) entry.messages.unshift(message);
				else
					incoming.queue.push({
						address,
						name: name || address,
						firstSeenAt: new Date().toISOString(),
						messages: [message],
					});
			}
			await this.write(
				connectionId,
				"screener",
				mergeScreener(screener, incoming),
			);
		});
	}

	/** Accounts that saved at least one filter section. */
	async connectionIds(): Promise<number[]> {
		const rows = await this.repo
			.createQueryBuilder("s")
			.select("DISTINCT s.connection_id", "id")
			.where("s.section IN (:...sections)", { sections: [...FILTER_SECTIONS] })
			.getRawMany<{ id: number }>();
		return rows.map((row) => Number(row.id)).filter((id) => id > 0);
	}

	async readMark(connectionId: number): Promise<FilterMark | null> {
		const row = await this.repo.findOne({
			where: { connection_id: connectionId, section: MARK_SECTION },
		});
		const data = row?.data as Partial<FilterMark> | undefined;
		return Number.isFinite(data?.uidValidity) && Number.isFinite(data?.lastUid)
			? {
					uidValidity: Number(data?.uidValidity),
					lastUid: Number(data?.lastUid),
				}
			: null;
	}

	async writeMark(connectionId: number, mark: FilterMark): Promise<void> {
		await this.write(connectionId, MARK_SECTION, mark);
	}

	/**
	 * Starts the mark at the stored INBOX UIDNEXT, so turning filters on
	 * never touches mail that was already there.
	 */
	async ensureMark(connectionId: number): Promise<void> {
		if (await this.readMark(connectionId)) return;
		const inbox = await mailboxStorageService.getMailboxByPath(
			connectionId,
			"INBOX",
		);
		const uidNext = Number(inbox?.uid_next ?? 0);
		const uidValidity = Number(inbox?.uid_validity ?? 0);
		if (uidNext > 0 && uidValidity > 0) {
			await this.writeMark(connectionId, { uidValidity, lastUid: uidNext - 1 });
		}
	}
}

/**
 * Client queue plus anything the server held since the client last loaded
 * it; senders on the decided list leave the queue.
 */
export function mergeScreener(
	stored: ScreenerSettings,
	incoming: ScreenerSettings,
): ScreenerSettings {
	const decided = [...new Set([...stored.decided, ...incoming.decided])].slice(
		-SCREENER_LIMITS.MAX_DECIDED,
	);
	const done = new Set(decided);
	const byAddress = new Map(incoming.queue.map((s) => [s.address, { ...s }]));
	for (const sender of stored.queue) {
		const entry = byAddress.get(sender.address);
		if (!entry) {
			byAddress.set(sender.address, sender);
			continue;
		}
		const seen = new Set(entry.messages.map((m) => `${m.folderId}|${m.id}`));
		entry.messages = [
			...entry.messages,
			...sender.messages.filter((m) => !seen.has(`${m.folderId}|${m.id}`)),
		].slice(0, SCREENER_LIMITS.MAX_HELD);
		entry.firstSeenAt =
			sender.firstSeenAt < entry.firstSeenAt
				? sender.firstSeenAt
				: entry.firstSeenAt;
	}
	return {
		enabled: incoming.enabled,
		decided,
		queue: [...byAddress.values()]
			.filter((s) => !done.has(s.address))
			.slice(0, SCREENER_LIMITS.MAX_QUEUE),
	};
}

export const filterSettingsStore = new FilterSettingsStore();
