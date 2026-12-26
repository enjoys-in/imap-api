import { MailboxEntity, MessageEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import type { FetchQueryObject } from "imapflow";
import { type ImapService, toEmailSummary } from "../ImapService";
import type { FilterMessage } from "./filterTypes";

/** Where the filter engine gets message facts and sender history. */

const MESSAGE_ID = /<[^<>\s]+>/g;
const MAX_KNOWN_LOOKUPS = 50;

function parseReferences(headers: Buffer | undefined): string[] {
	if (!headers) return [];
	const text = headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
	const line = text
		.split(/\r?\n/)
		.find((entry) => /^references\s*:/i.test(entry));
	return line
		? (line.slice(line.indexOf(":") + 1).match(MESSAGE_ID) ?? [])
		: [];
}

const joinAddresses = (list: { address?: string }[] | undefined) =>
	(list ?? [])
		.map((entry) => entry.address ?? "")
		.filter(Boolean)
		.join(", ");

/** Envelope, threading headers and (when offered) the native thread id of each UID. */
export async function fetchFilterMessages(
	imap: ImapService,
	path: string,
	uids: number[],
): Promise<FilterMessage[]> {
	if (uids.length === 0) return [];
	const query: FetchQueryObject = {
		uid: true,
		envelope: true,
		internalDate: true,
		bodyStructure: true,
		headers: ["references"],
		...(imap.hasNativeThreadIds() ? { threadId: true } : {}),
	};
	return imap.withMailbox(path, async () => {
		const found: FilterMessage[] = [];
		for await (const message of imap
			.getConnection()
			.fetch(uids.join(","), query, { uid: true })) {
			const envelope = message.envelope;
			const from = envelope?.from?.[0];
			const address = (from?.address ?? "").trim();
			const date = envelope?.date ?? message.internalDate;
			found.push({
				uid: message.uid,
				fromAddress: address,
				fromName: from?.name?.trim() || address.split("@")[0] || "",
				to: joinAddresses(envelope?.to),
				cc: joinAddresses(envelope?.cc),
				subject: envelope?.subject ?? "",
				preview: "",
				date: date ? new Date(date).toISOString() : "",
				messageId: envelope?.messageId ?? null,
				inReplyTo: envelope?.inReplyTo?.match(MESSAGE_ID)?.[0] ?? null,
				references: parseReferences(message.headers),
				threadId: message.threadId ? String(message.threadId) : null,
				attachmentNames: toEmailSummary(message)
					.attachments.filter((attachment) => !attachment.isInline)
					.map((attachment) => attachment.fileName),
			});
		}
		return found.sort((a, b) => a.uid - b.uid);
	});
}

const likeEscape = (value: string) => value.replace(/[%_\\]/g, "\\$&");

/**
 * Senders the account has history with: mail stored from them (other than
 * the batch being filtered) or mail sent to them. Address columns hold
 * addresses joined with ", ", so `' ' || col || ','` brackets each one.
 */
export async function knownSenders(
	connectionId: number,
	inboxId: number | null,
	batchUids: number[],
	addresses: string[],
): Promise<Set<string>> {
	const known = new Set<string>();
	for (const address of addresses.slice(0, MAX_KNOWN_LOOKUPS)) {
		const pattern = `% ${likeEscape(address.toLowerCase())},%`;
		const query = InjectRepository(MessageEntity)
			.createQueryBuilder("message")
			.innerJoin(MailboxEntity, "mailbox", "mailbox.id = message.mailbox_id")
			.where("mailbox.connection_id = :connectionId", { connectionId })
			.andWhere(
				`((
					(' ' || LOWER(COALESCE(message.from_address, '')) || ',') LIKE :pattern
					AND NOT (message.mailbox_id = :inboxId AND message.uid IN (:...batch))
				) OR (
					(mailbox.special_use = :sent OR LOWER(mailbox.name) IN (:...sentNames))
					AND (' ' || LOWER(COALESCE(message.to_address, '')) || ',') LIKE :pattern
				))`,
				{
					pattern,
					inboxId: inboxId ?? -1,
					batch: batchUids.length ? batchUids : [-1],
					sent: "\\Sent",
					sentNames: ["sent", "sent items", "sent mail"],
				},
			);
		if ((await query.getCount()) > 0) known.add(address.toLowerCase());
	}
	return known;
}
