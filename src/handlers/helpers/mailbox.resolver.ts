import type { MailboxEntity } from "@/factory/entities";
import {
	getFolderSpecial,
	specialFromExactName,
	specialFromFlag,
} from "./folder.helper";

export type SpecialMailbox =
	| "Inbox"
	| "Sent"
	| "Trash"
	| "Junk"
	| "Drafts"
	| "Archive";

export type MailboxRow = Pick<
	MailboxEntity,
	"id" | "path" | "name" | "special_use"
> & { delimiter?: string | null };

export interface ResolvedMailbox {
	path: string;
	id: string | null;
}

const SPECIAL_ALIASES: Record<string, SpecialMailbox> = {
	inbox: "Inbox",
	"fld-inbox": "Inbox",
	sent: "Sent",
	"sent items": "Sent",
	"fld-sent": "Sent",
	trash: "Trash",
	deleted: "Trash",
	"deleted items": "Trash",
	"fld-trash": "Trash",
	"fld-deleted": "Trash",
	junk: "Junk",
	"junk email": "Junk",
	spam: "Junk",
	"fld-junk": "Junk",
	"fld-spam": "Junk",
	drafts: "Drafts",
	"fld-drafts": "Drafts",
	archive: "Archive",
	"fld-archive": "Archive",
};

const DEFAULT_PATHS: Record<SpecialMailbox, string> = {
	Inbox: "INBOX",
	Sent: "Sent",
	Trash: "Trash",
	Junk: "Junk",
	Drafts: "Drafts",
	Archive: "Archive",
};

const toResolved = (row: MailboxRow): ResolvedMailbox => ({
	path: row.path,
	id: `fld-${row.id}`,
});

/**
 * First string value of a query/body/param field, trimmed. It is NOT
 * URL-decoded: Express has already decoded query strings, route params and
 * JSON bodies, and decoding again turns a folder literally named "Rates%41"
 * into "RatesA". Clients that double-encode are still served: pickMailbox
 * retries a decoded form when the raw name matches no stored folder.
 */
export function readText(value: unknown): string {
	const first: unknown = Array.isArray(value) ? value[0] : value;
	if (typeof first !== "string") return "";
	return first.trim();
}

function decodedVariant(value: string): string | null {
	if (!/%[0-9a-f]{2}/i.test(value)) return null;
	try {
		const decoded = decodeURIComponent(value).trim();
		return decoded && decoded !== value ? decoded : null;
	} catch {
		return null;
	}
}

function findByPath(
	wanted: string,
	mailboxes: readonly MailboxRow[],
): MailboxRow | undefined {
	const lower = wanted.toLowerCase();
	return (
		mailboxes.find((row) => row.path === wanted) ??
		// Only INBOX is case-insensitive in IMAP; other names must match exactly
		// unless no exact match exists.
		mailboxes.find((row) => row.path.toLowerCase() === lower)
	);
}

function findBySpecial(
	special: SpecialMailbox,
	mailboxes: readonly MailboxRow[],
): MailboxRow | undefined {
	return (
		// 1. A server-declared SPECIAL-USE flag is authoritative.
		mailboxes.find((row) => specialFromFlag(row.special_use) === special) ??
		// 2. Then an exact, whole folder name ("Sent Items", "Trash").
		mailboxes.find(
			(row) =>
				!row.special_use &&
				specialFromExactName(row.name || row.path, row.delimiter) === special,
		) ??
		// 3. Last, whole-word guessing on the leaf name.
		mailboxes.find(
			(row) =>
				!row.special_use &&
				getFolderSpecial(row.name || row.path, null, row.delimiter) === special,
		)
	);
}

export function pickMailbox(
	requested: string,
	mailboxes: readonly MailboxRow[],
): ResolvedMailbox {
	const wanted = requested.trim() || "INBOX";
	const lower = wanted.toLowerCase();
	const special = SPECIAL_ALIASES[lower];
	const idMatch = /^fld-(\d+)$/.exec(lower);

	const byId = idMatch
		? mailboxes.find((row) => row.id === Number(idMatch[1]))
		: undefined;
	const decoded = decodedVariant(wanted);
	const byPath =
		findByPath(wanted, mailboxes) ??
		(decoded ? findByPath(decoded, mailboxes) : undefined);
	const bySpecial = special ? findBySpecial(special, mailboxes) : undefined;

	const row = byId ?? byPath ?? bySpecial;
	if (row) return toResolved(row);
	return { path: special ? DEFAULT_PATHS[special] : wanted, id: null };
}
