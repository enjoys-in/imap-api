import type {
	AddressObject,
	Attachment,
	EmailAddress,
	ParsedMail,
} from "mailparser";

const INLINE_IMAGE_MAX_BYTES = 256 * 1024;
const INLINE_TOTAL_MAX_BYTES = 1024 * 1024;

export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

const escapeRegExp = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const plainTextToHtml = (text: string) =>
	`<pre style="font-family: inherit; white-space: pre-wrap;">${escapeHtml(text)}</pre>`;

type InlineSource = Pick<
	Attachment,
	"cid" | "contentId" | "contentType" | "content"
>;

function inlineCidImages(
	html: string,
	mailAttachments: InlineSource[] | undefined,
) {
	let total = 0;
	let output = html;
	for (const attachment of mailAttachments ?? []) {
		const cid = String(attachment.cid || attachment.contentId || "").replace(
			/^<|>$/g,
			"",
		);
		const content = attachment.content;
		if (
			!cid ||
			!/^image\//i.test(attachment.contentType || "") ||
			!Buffer.isBuffer(content) ||
			content.length > INLINE_IMAGE_MAX_BYTES ||
			total + content.length > INLINE_TOTAL_MAX_BYTES
		) {
			continue;
		}
		total += content.length;
		const dataUri = `data:${attachment.contentType};base64,${content.toString("base64")}`;
		for (const variant of new Set([cid, encodeURIComponent(cid)])) {
			output = output.replace(
				// The lookahead stops cid:image1 from matching inside cid:image10.
				new RegExp(`cid:${escapeRegExp(variant)}(?=["'\\s)>;]|$)`, "gi"),
				() => dataUri,
			);
		}
	}
	return output;
}

export interface MessageHeaders {
	from: string;
	to: string;
	cc: string;
	replyTo: string;
}

const NEEDS_QUOTES = /[",;:<>@()[\]\\]/;

function formatMailbox({ name, address }: EmailAddress): string {
	if (!address) return "";
	const label = name?.trim();
	if (!label || label === address) return address;
	const shown = NEEDS_QUOTES.test(label)
		? `"${label.replace(/["\\]/g, "\\$&")}"`
		: label;
	return `${shown} <${address}>`;
}

function formatAddresses(
	value: AddressObject | AddressObject[] | undefined,
): string {
	const objects = Array.isArray(value) ? value : value ? [value] : [];
	return objects
		.flatMap((object) => object.value ?? [])
		.flatMap((entry) => entry.group ?? [entry])
		.map(formatMailbox)
		.filter(Boolean)
		.join(", ");
}

export function messageHeaders(
	parsed: Pick<ParsedMail, "from" | "to" | "cc" | "replyTo">,
): MessageHeaders {
	return {
		from: formatAddresses(parsed.from),
		to: formatAddresses(parsed.to),
		cc: formatAddresses(parsed.cc),
		replyTo: formatAddresses(parsed.replyTo),
	};
}

/**
 * Normalizes parsed MIME message bodies (from mailparser / simpleParser)
 * or raw fallback strings into clean bodyHtml, bodyText, and attachments list.
 */
export function normalizeEmailBody<A = unknown>(
	parsed: ParsedMail | string | null | undefined,
	attachments: A[] = [],
): {
	bodyHtml: string;
	bodyText: string;
	attachments: A[];
	headers?: MessageHeaders;
	raw?: string;
} {
	let bodyHtml = "";
	let bodyText = "";
	let headers: MessageHeaders | undefined;

	if (typeof parsed === "object" && parsed !== null) {
		headers = messageHeaders(parsed);
		bodyText = parsed.text || "";
		bodyHtml = parsed.html
			? inlineCidImages(parsed.html, parsed.attachments)
			: parsed.textAsHtml || (bodyText ? plainTextToHtml(bodyText) : "");
	} else if (typeof parsed === "string") {
		bodyText = parsed;
		bodyHtml = plainTextToHtml(parsed);
	}

	return {
		bodyHtml,
		bodyText,
		attachments,
		headers,
		raw: typeof parsed === "string" ? parsed : undefined,
	};
}
