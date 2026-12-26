import { MessageEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import type { AttachmentInfo } from "@/utils/interfaces/imap.interface";
import { In } from "typeorm";

export interface StoredMessageInput {
	uid: number;
	message_id: string | null;
	in_reply_to: string | null;
	references: string[];
	subject: string | null;
	from_address: string | null;
	to_address: string | null;
	date: Date | null;
	size: number | null;
	content_type: string | null;
	flags: string[];
	attachments: AttachmentInfo[];
}

const UPSERT_CHUNK = 500;

export const ATTACHMENT_MATCHES_SQL = `
	SELECT m.uid AS uid, EXISTS (
		SELECT 1 FROM jsonb_array_elements(m.attachments) AS a
		WHERE COALESCE(a->>'isInline', 'false') <> 'true'
			AND ($3::text IS NULL OR a->>'fileName' ILIKE $3::text)
	) AS matched
	FROM messages m
	WHERE m.mailbox_id = $1 AND m.uid = ANY($2::bigint[])`;

export class MessageStorageService {
	private get repo() {
		return InjectRepository(MessageEntity);
	}

	async bounds(mailboxId: number) {
		const row = await this.repo
			.createQueryBuilder("m")
			.select("MIN(m.uid)", "min")
			.addSelect("MAX(m.uid)", "max")
			.addSelect("COUNT(*)", "count")
			.where("m.mailbox_id = :mailboxId", { mailboxId })
			.getRawOne();
		return {
			min: Number(row?.min ?? 0),
			max: Number(row?.max ?? 0),
			count: Number(row?.count ?? 0),
		};
	}

	async getPage(
		mailboxId: number,
		offset: number,
		limit: number,
	): Promise<MessageEntity[]> {
		return this.repo.find({
			where: { mailbox_id: mailboxId },
			order: { uid: "DESC" },
			skip: offset,
			take: limit,
		});
	}

	async upsertMany(mailboxId: number, messages: StoredMessageInput[]) {
		for (let i = 0; i < messages.length; i += UPSERT_CHUNK) {
			await this.repo.upsert(
				messages
					.slice(i, i + UPSERT_CHUNK)
					.map((message) => ({ ...message, mailbox_id: mailboxId })),
				["mailbox_id", "uid"],
			);
		}
	}

	/** Every stored UID of a mailbox, ascending. */
	async uids(mailboxId: number): Promise<number[]> {
		const rows: { uid: string | number }[] = await this.repo
			.createQueryBuilder("m")
			.select("m.uid", "uid")
			.where("m.mailbox_id = :mailboxId", { mailboxId })
			.orderBy("m.uid", "ASC")
			.getRawMany();
		return rows.map((row) => Number(row.uid));
	}

	async attachmentMatches(
		mailboxId: number,
		uids: number[],
		fileName?: string,
	): Promise<{ stored: Set<number>; matching: Set<number> }> {
		const stored = new Set<number>();
		const matching = new Set<number>();
		if (uids.length === 0) return { stored, matching };
		const pattern = fileName
			? `%${fileName.replace(/[%_\\]/g, "\\$&")}%`
			: null;
		const rows: { uid: string | number; matched: boolean }[] =
			await this.repo.query(ATTACHMENT_MATCHES_SQL, [mailboxId, uids, pattern]);
		for (const row of rows) {
			stored.add(Number(row.uid));
			if (row.matched) matching.add(Number(row.uid));
		}
		return { stored, matching };
	}

	async deleteUids(mailboxId: number, uids: number[]) {
		if (uids.length === 0) {
			return;
		}
		await this.repo.delete({ mailbox_id: mailboxId, uid: In(uids) });
	}

	async deleteAll(mailboxId: number) {
		await this.repo.delete({ mailbox_id: mailboxId });
	}

	async updateFlags(
		mailboxId: number,
		entries: { uid: number; flags: string[] }[],
	) {
		for (const { uid, flags } of entries) {
			await this.repo.update({ mailbox_id: mailboxId, uid }, { flags });
		}
	}

	toEmail(message: MessageEntity) {
		return {
			message_id: message.message_id,
			in_reply_to: message.in_reply_to ?? null,
			references: message.references ?? [],
			uid: message.uid,
			type: message.content_type,
			size: message.size,
			subject: message.subject,
			from: message.from_address,
			to: message.to_address,
			date: message.date,
			flags: message.flags,
			attachments: message.attachments,
		};
	}
}

export const messageStorageService = new MessageStorageService();
