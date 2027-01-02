import { MailboxEntity, MailboxQuotaEntity } from "@/factory/entities";
import { ImapUsersEmailConnectionEntity } from "@/factory/entities/imap.entity";
import { InjectRepository } from "@/factory/typeorm";
import { Logging } from "@/logs";
import type { ListResponse, StatusObject } from "imapflow";
import { imapCache } from "../cache/ImapCacheService";
import { toClientMailbox } from "../helpers/email.helper";
import { messageStorageService } from "./MessageStorageService";
import type { ClientQuota } from "./QuotaService";

/**
 * A folder as imapflow lists it (optionally with its STATUS), or an already
 * flattened record that carries snake_case counters.
 */
export type RawMailbox = Partial<Omit<ListResponse, "status">> & {
	path: string;
	status?: Partial<StatusObject>;
	special_use?: string | null;
	total_count?: string | number;
	unseen_count?: string | number;
	messages?: number;
	unseen?: number;
	uidValidity?: bigint | number | string | null;
	uid_validity?: bigint | number | string | null;
	uidNext?: number | null;
	uid_next?: number | null;
	highestModseq?: bigint | number | string | null;
	highest_modseq?: bigint | number | string | null;
};

interface RawQuotaUsage {
	usage?: number | string;
	used?: number | string;
	limit?: number | string;
}

/** A quota as imapflow's getQuota returns it, or with `message`/`usage` keys. */
export interface RawQuota {
	storage?: RawQuotaUsage;
	message?: RawQuotaUsage;
	messages?: RawQuotaUsage;
}

const sameValidity = (
	stored: string | number | null | undefined,
	incoming: string | number | null | undefined,
) =>
	stored === null ||
	stored === undefined ||
	incoming === null ||
	incoming === undefined ||
	Number(stored) === Number(incoming);

export class MailboxStorageService {
	private get mailboxRepo() {
		return InjectRepository(MailboxEntity);
	}

	private get quotaRepo() {
		return InjectRepository(MailboxQuotaEntity);
	}

	private get connectionRepo() {
		return InjectRepository(ImapUsersEmailConnectionEntity);
	}

	/**
	 * A UIDVALIDITY change means every stored UID of the folder now names a
	 * different message (or none). Drop the stored messages and the sync
	 * cursor, and the cached bodies, so nothing from the old epoch is served.
	 *
	 * Every writer of uid_validity goes through here; otherwise a writer that
	 * stores the new value first would hide the change from MessageSyncService.
	 */
	private async resetEpoch(mailbox: MailboxEntity): Promise<void> {
		Logging.dev(
			`[MailboxStorage] UIDVALIDITY changed for ${mailbox.path} (connection ${mailbox.connection_id}); dropping stored messages`,
		);
		await messageStorageService.deleteAll(mailbox.id);
		await this.mailboxRepo.update(
			{ id: mailbox.id },
			{ synced_uid_next: null, uid_next: null, synced_modseq: null },
		);
		try {
			const owner = await this.connectionRepo.findOne({
				where: { id: mailbox.connection_id },
				select: { id: true, imap_username: true },
			});
			if (owner?.imap_username) {
				await imapCache.invalidateEmailBody(owner.imap_username, mailbox.path);
			}
		} catch (error) {
			Logging.dev(
				`[MailboxStorage] Body cache invalidation failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Retrieve all stored mailboxes for a connection from the database.
	 */
	async getMailboxes(connectionId: number): Promise<MailboxEntity[]> {
		return this.mailboxRepo.find({
			where: { connection_id: connectionId },
			order: { id: "ASC" },
		});
	}

	/**
	 * Retrieve a single mailbox by path for a connection.
	 */
	async getMailboxByPath(
		connectionId: number,
		path: string,
	): Promise<MailboxEntity | null> {
		return this.mailboxRepo.findOne({
			where: { connection_id: connectionId, path },
		});
	}

	async ensureMailbox(
		connectionId: number,
		path: string,
	): Promise<MailboxEntity> {
		const existing = await this.getMailboxByPath(connectionId, path);
		if (existing) {
			return existing;
		}
		await this.mailboxRepo.upsert(
			[{ connection_id: connectionId, name: path, path }],
			["connection_id", "path"],
		);
		const created = await this.getMailboxByPath(connectionId, path);
		if (!created) {
			throw new Error(`Mailbox ${path} could not be stored`);
		}
		return created;
	}

	/**
	 * Persist raw IMAP mailbox metadata into PostgreSQL.
	 * Performs atomic upsert and prunes removed mailboxes.
	 */
	async saveMailboxes(
		connectionId: number,
		rawMailboxes: RawMailbox[],
	): Promise<MailboxEntity[]> {
		if (!rawMailboxes || rawMailboxes.length === 0) {
			return [];
		}

		const entities: Partial<MailboxEntity>[] = rawMailboxes.map((box) => {
			const totalCount =
				box.total_count ?? box.status?.messages ?? box.messages;
			const unseenCount = box.unseen_count ?? box.status?.unseen ?? box.unseen;
			const uidValidity =
				box.status?.uidValidity ?? box.uidValidity ?? box.uid_validity;
			const uidNext = box.status?.uidNext ?? box.uidNext ?? box.uid_next;
			const modseq =
				box.status?.highestModseq ?? box.highestModseq ?? box.highest_modseq;

			return {
				connection_id: connectionId,
				name: box.name || box.path,
				path: box.path,
				delimiter: box.delimiter || "/",
				special_use: box.specialUse || box.special_use || null,
				listed: Boolean(box.listed),
				subscribed: Boolean(box.subscribed),
				...(totalCount !== undefined && { total_count: Number(totalCount) }),
				...(unseenCount !== undefined && { unseen_count: Number(unseenCount) }),
				...(uidValidity != null && {
					// The pg driver sends a bigint as its decimal string anyway.
					uid_validity:
						typeof uidValidity === "bigint" ? String(uidValidity) : uidValidity,
				}),
				...(uidNext != null && { uid_next: uidNext }),
				...(modseq && { highest_modseq: String(modseq) }),
			};
		});

		// 1. Reset folders whose UIDVALIDITY changed, before the new value is stored
		const stored = new Map(
			(await this.getMailboxes(connectionId)).map((box) => [box.path, box]),
		);
		for (const entity of entities) {
			const previous = entity.path ? stored.get(entity.path) : undefined;
			if (
				previous &&
				!sameValidity(previous.uid_validity, entity.uid_validity)
			) {
				await this.resetEpoch(previous);
			}
		}

		// 2. Upsert all current mailboxes
		await this.mailboxRepo.upsert(entities, ["connection_id", "path"]);

		// 3. Prune mailboxes that no longer exist on IMAP server
		const currentPaths = rawMailboxes.map((b) => b.path).filter(Boolean);
		if (currentPaths.length > 0) {
			await this.mailboxRepo
				.createQueryBuilder()
				.delete()
				.where("connection_id = :connId", { connId: connectionId })
				.andWhere("path NOT IN (:...paths)", { paths: currentPaths })
				.execute();
		}

		return this.getMailboxes(connectionId);
	}

	/**
	 * Updates counts for a specific mailbox in the database.
	 *
	 * When `uid_validity` differs from the stored value the folder's stored
	 * messages are dropped first (see resetEpoch). MessageSyncService passes
	 * `{ epochHandled: true }` because it has already reset and re-pulled.
	 */
	async updateMailboxCounts(
		connectionId: number,
		path: string,
		counts: {
			total_count?: number;
			unseen_count?: number;
			uid_next?: number;
			uid_validity?: number;
			synced_uid_next?: number;
			highest_modseq?: string;
		},
		options: { epochHandled?: boolean } = {},
	): Promise<void> {
		if (counts.uid_validity !== undefined && !options.epochHandled) {
			const previous = await this.getMailboxByPath(connectionId, path);
			if (
				previous &&
				!sameValidity(previous.uid_validity, counts.uid_validity)
			) {
				await this.resetEpoch(previous);
			}
		}

		const updateData: Partial<MailboxEntity> = {};
		if (counts.total_count !== undefined) {
			updateData.total_count = counts.total_count;
		}
		if (counts.unseen_count !== undefined) {
			updateData.unseen_count = counts.unseen_count;
		}
		if (counts.uid_next !== undefined) {
			updateData.uid_next = counts.uid_next;
		}
		if (counts.uid_validity !== undefined) {
			updateData.uid_validity = counts.uid_validity;
		}
		if (counts.synced_uid_next !== undefined) {
			updateData.synced_uid_next = counts.synced_uid_next;
		}
		if (counts.highest_modseq !== undefined) {
			updateData.highest_modseq = counts.highest_modseq;
		}

		if (Object.keys(updateData).length > 0) {
			await this.mailboxRepo.update(
				{ connection_id: connectionId, path },
				updateData,
			);
		}
	}

	/**
	 * Persist mailbox storage quota into PostgreSQL.
	 */
	async saveQuota(
		connectionId: number,
		mailbox: string | undefined,
		quotaData: RawQuota,
	): Promise<MailboxQuotaEntity> {
		const path = mailbox ?? "INBOX";
		const quota = this.normalizeQuota(quotaData);
		if (!quota) {
			throw new Error("Quota is not available from the IMAP server");
		}

		const messagesUsed =
			quota.messagesUsed ??
			(await this.getMailboxes(connectionId)).reduce(
				(sum, box) => sum + Number(box.total_count),
				0,
			);
		const storagePercentage =
			quota.storageLimit > 0
				? Math.min(
						Number(((quota.storageUsed / quota.storageLimit) * 100).toFixed(2)),
						999.99,
					)
				: 0;

		const entityData: Partial<MailboxQuotaEntity> = {
			connection_id: connectionId,
			mailbox: path,
			storage_used: quota.storageUsed,
			storage_limit: quota.storageLimit,
			storage_percentage: storagePercentage,
			messages_used: messagesUsed,
			messages_limit: quota.messagesLimit,
		};

		await this.quotaRepo.upsert([entityData], ["connection_id", "mailbox"]);

		const saved = await this.quotaRepo.findOne({
			where: { connection_id: connectionId, mailbox: path },
		});
		if (!saved) {
			throw new Error(`Quota for ${path} could not be stored`);
		}
		return saved;
	}

	private normalizeQuota(raw: RawQuota | null | undefined) {
		const storage = raw?.storage;
		const messages = raw?.message ?? raw?.messages;
		if (!storage && !messages) {
			return null;
		}
		return {
			storageUsed: Number(storage?.usage ?? storage?.used ?? 0),
			storageLimit: Number(storage?.limit ?? 0),
			messagesUsed: messages
				? Number(messages.usage ?? messages.used ?? 0)
				: null,
			messagesLimit: Number(messages?.limit ?? 0),
		};
	}

	/**
	 * Retrieve stored quota for a connection from the database.
	 */
	async getQuota(
		connectionId: number,
		mailbox = "INBOX",
	): Promise<MailboxQuotaEntity | null> {
		return this.quotaRepo.findOne({
			where: { connection_id: connectionId, mailbox },
		});
	}

	/**
	 * Format MailboxEntity array into standard frontend envelope.
	 */
	formatMailboxesForClient(
		entities: MailboxEntity[],
		accountId: string,
	): ReturnType<typeof toClientMailbox>[] {
		return entities.map((box, index) => toClientMailbox(box, accountId, index));
	}

	/**
	 * Format MailboxQuotaEntity into standard client quota schema.
	 */
	formatQuotaForClient(quota: MailboxQuotaEntity): ClientQuota {
		return {
			storage: {
				used: Number(quota.storage_used),
				limit: Number(quota.storage_limit),
				percentage: Number(quota.storage_percentage),
			},
			messages: {
				used: Number(quota.messages_used),
				limit: Number(quota.messages_limit),
			},
			mailbox: quota.mailbox,
			updatedAt: quota.updated_at.toISOString(),
		};
	}
}

export const mailboxStorageService = new MailboxStorageService();
