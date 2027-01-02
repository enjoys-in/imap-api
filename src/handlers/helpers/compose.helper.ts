import MailComposer from "nodemailer/lib/mail-composer";
import type Mail from "nodemailer/lib/mailer";

/**
 * Turns the send-email / draft request body into one MIME message, so a sent
 * message, its copy in Sent and a saved draft are all built the same way.
 */

export interface ComposeInput {
	to?: unknown;
	cc?: unknown;
	bcc?: unknown;
	subject?: unknown;
	bodyText?: unknown;
	bodyHtml?: unknown;
	attachments?: unknown;
	replyToMessageId?: unknown;
	references?: unknown;
}

export interface ComposeSender {
	name?: string | null;
	address: string;
}

export interface ComposedMessage {
	raw: Buffer;
	messageId: string;
	/** Envelope recipients: every To, Cc and Bcc address. */
	recipients: string[];
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => {
		const entities: Record<string, string> = {
			"&": "&amp;",
			"<": "&lt;",
			">": "&gt;",
			'"': "&quot;",
			"'": "&#39;",
		};
		return entities[char] ?? char;
	});
}

function textToHtml(text: string): string {
	return `<p>${escapeHtml(text).replace(/\r?\n/g, "<br>")}</p>`;
}

function asList(value: unknown): string | undefined {
	if (!value) return undefined;
	return Array.isArray(value) ? value.map(String).join(", ") : String(value);
}

function addressList(value: unknown): string[] {
	if (!value) return [];
	const items = Array.isArray(value) ? value : String(value).split(",");
	return items.map((address) => String(address).trim()).filter(Boolean);
}

/** References for a reply: the parent's chain plus the parent itself (RFC 5322 3.6.4). */
function replyReferences(
	parentId: string,
	parentReferences: unknown,
): string[] {
	const chain =
		typeof parentReferences === "string"
			? parentReferences.split(/\s+/).filter(Boolean)
			: Array.isArray(parentReferences)
				? parentReferences.map(String)
				: [];
	return [...chain.filter((id) => id !== parentId), parentId];
}

/** An attachment as the client sends it; every field is checked before use. */
interface AttachmentInput {
	content?: unknown;
	encoding?: unknown;
	filename?: unknown;
	contentType?: unknown;
	cid?: unknown;
}

function attachmentsFrom(value: unknown): Mail.Attachment[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	// Only inline content is accepted. A `path` or `href` would make
	// nodemailer read a file on this server or fetch a URL from it.
	return value.map((att: AttachmentInput | null | undefined, index: number) => {
		if (typeof att?.content !== "string" || att.content.length === 0) {
			throw new Error(
				`Attachment ${index + 1} must carry its data in "content" (base64)`,
			);
		}
		const encoding =
			att.encoding === "utf8" || att.encoding === "utf-8" ? "utf8" : "base64";
		return {
			filename: typeof att.filename === "string" ? att.filename : undefined,
			content: Buffer.from(att.content, encoding),
			contentType:
				typeof att.contentType === "string" ? att.contentType : undefined,
			cid: typeof att.cid === "string" ? att.cid : undefined,
		};
	});
}

/**
 * Build the message. `draft` relaxes the rules a sent message must meet:
 * a draft may have no recipients and no body yet.
 */
export async function composeMessage(
	sender: ComposeSender,
	input: ComposeInput,
	options: { draft?: boolean } = {},
): Promise<ComposedMessage> {
	const bodyText = input.bodyText ? String(input.bodyText) : "";
	const bodyHtml = input.bodyHtml ? String(input.bodyHtml) : "";
	if (!options.draft && (!input.to || (!bodyHtml && !bodyText))) {
		throw new Error("Recipient ('to') and email body are required");
	}

	const mailOptions: Mail.Options = {
		from: { name: sender.name || "", address: sender.address },
		to: asList(input.to),
		cc: asList(input.cc),
		bcc: asList(input.bcc),
		subject: input.subject
			? String(input.subject)
			: options.draft
				? ""
				: "(No Subject)",
		text: bodyText || undefined,
		html: bodyHtml || (bodyText ? textToHtml(bodyText) : undefined),
		attachments: attachmentsFrom(input.attachments),
	};

	if (typeof input.replyToMessageId === "string" && input.replyToMessageId) {
		mailOptions.inReplyTo = input.replyToMessageId;
		mailOptions.references = replyReferences(
			input.replyToMessageId,
			input.references,
		);
	}

	const composed = new MailComposer(mailOptions).compile();
	// A draft keeps its Bcc line so it survives being reopened; sent mail must not.
	if (options.draft) {
		(composed as unknown as { keepBcc: boolean }).keepBcc = true;
	}
	const messageId = composed.messageId();
	const raw = await composed.build();

	return {
		raw,
		messageId,
		recipients: [
			...addressList(input.to),
			...addressList(input.cc),
			...addressList(input.bcc),
		],
	};
}
