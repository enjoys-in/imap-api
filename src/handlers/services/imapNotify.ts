import type { FolderStatus } from "./ImapService";

/**
 * IMAP NOTIFY (RFC 5465): one connection hears about changes in every
 * mailbox, so the folder watcher does not have to poll each one.
 *
 * These helpers are pure: they build the NOTIFY SET command and read the
 * untagged responses the server sends afterwards. ImapService wires them to
 * the ImapFlow connection.
 */

/** One atom or parenthesised list, in ImapFlow's command attribute format. */
export type NotifyAttribute =
	| { type: "ATOM"; value: string }
	| NotifyAttribute[];

/**
 * Events for the selected mailbox. The server reports them as EXISTS, EXPUNGE
 * and FETCH, which ImapFlow already turns into exists/expunge/flags events.
 * MessageNew carries no fetch attributes: the sync that EXISTS triggers reads
 * the new messages itself.
 */
export const NOTIFY_SELECTED_EVENTS = [
	"MessageNew",
	"MessageExpunge",
	"FlagChange",
] as const;

/**
 * Events for every other personal mailbox, reported as STATUS, plus
 * MailboxName (created, deleted or renamed mailboxes, reported as LIST).
 * SubscriptionChange is left out: the folder list does not follow
 * subscriptions, so it would only cause needless sweeps.
 */
export const NOTIFY_PERSONAL_EVENTS = [
	"MessageNew",
	"MessageExpunge",
	"FlagChange",
	"MailboxName",
] as const;

const atom = (value: string): NotifyAttribute => ({ type: "ATOM", value });

/**
 * Attributes of `NOTIFY SET (selected (...)) (personal (...))`, or null when
 * the server does not offer NOTIFY.
 */
export function notifySetAttributes(
	supportsNotify: boolean,
): NotifyAttribute[] | null {
	if (!supportsNotify) {
		return null;
	}
	return [
		atom("SET"),
		[atom("selected"), NOTIFY_SELECTED_EVENTS.map(atom)],
		[atom("personal"), NOTIFY_PERSONAL_EVENTS.map(atom)],
	];
}

/** An untagged response as ImapFlow's parser hands it over. */
export interface UntaggedResponse {
	command?: string;
	attributes?: unknown[];
}

interface ParsedNode {
	type?: string;
	value?: unknown;
}

function nodeText(node: unknown): string | null {
	if (!node || typeof node !== "object" || Array.isArray(node)) {
		return null;
	}
	const { value } = node as ParsedNode;
	if (typeof value === "string") {
		return value;
	}
	if (Buffer.isBuffer(value)) {
		return value.toString();
	}
	return null;
}

export interface NotifiedStatus {
	path: string;
	/** Null when the server left out an item: read the folder's STATUS then. */
	status: FolderStatus["status"];
}

/**
 * Reads `* STATUS <mailbox> (MESSAGES n UIDNEXT n UIDVALIDITY n UNSEEN n
 * [HIGHESTMODSEQ n])`. `decode` turns the wire name into the folder path
 * (modified UTF-7, INBOX case, namespace prefix). Returns null when the
 * response names no mailbox.
 */
export function parseNotifyStatus(
	untagged: UntaggedResponse,
	decode: (raw: string) => string,
): NotifiedStatus | null {
	const [nameNode, list] = untagged.attributes ?? [];
	const raw = nodeText(nameNode);
	if (raw === null || raw === "") {
		return null;
	}
	const path = decode(raw);

	const items = new Map<string, string>();
	if (Array.isArray(list)) {
		for (let i = 0; i + 1 < list.length; i += 2) {
			const key = nodeText(list[i]);
			const value = nodeText(list[i + 1]);
			if (key && value !== null) {
				items.set(key.toUpperCase(), value);
			}
		}
	}

	const number = (key: string) => {
		const value = items.get(key);
		if (value === undefined || !/^\d+$/.test(value)) {
			return null;
		}
		return Number(value);
	};
	const messages = number("MESSAGES");
	const unseen = number("UNSEEN");
	const uidNext = number("UIDNEXT");
	const uidValidity = number("UIDVALIDITY");
	if (
		messages === null ||
		unseen === null ||
		uidNext === null ||
		uidValidity === null
	) {
		return { path, status: null };
	}
	const modseq = items.get("HIGHESTMODSEQ");
	return {
		path,
		status: {
			messages,
			unseen,
			uidNext,
			uidValidity,
			highestModseq: modseq && /^\d+$/.test(modseq) ? modseq : null,
		},
	};
}

export interface NotifiedList {
	path: string;
	/** The name before a rename (OLDNAME), when the server sent one. */
	oldPath: string | null;
	/** \NonExistent: the mailbox was deleted. */
	removed: boolean;
}

/**
 * Reads `* LIST (<flags>) <delimiter> <mailbox> [("OLDNAME" (<old>))]`, which
 * NOTIFY sends when a mailbox is created, deleted or renamed.
 */
export function parseNotifyList(
	untagged: UntaggedResponse,
	decode: (raw: string) => string,
): NotifiedList | null {
	const [flags, , nameNode, extended] = untagged.attributes ?? [];
	const raw = nodeText(nameNode);
	if (raw === null || raw === "") {
		return null;
	}
	const removed =
		Array.isArray(flags) &&
		flags.some((flag) => nodeText(flag)?.toLowerCase() === "\\nonexistent");

	let oldPath: string | null = null;
	if (Array.isArray(extended)) {
		for (let i = 0; i + 1 < extended.length; i += 2) {
			if (nodeText(extended[i])?.toUpperCase() !== "OLDNAME") {
				continue;
			}
			const value = extended[i + 1];
			const old = nodeText(Array.isArray(value) ? value[0] : value);
			if (old) {
				oldPath = decode(old);
			}
		}
	}
	return { path: decode(raw), oldPath, removed };
}

/**
 * True when an untagged STATUS arriving while our own STATUS command runs is
 * about another mailbox, so it is a NOTIFY push, not the command's answer.
 * ImapFlow's STATUS command would otherwise copy its numbers into the
 * answer for the folder it asked about.
 */
export function isStatusForOtherMailbox(
	requestAttributes: unknown[] | undefined,
	untagged: UntaggedResponse,
): boolean {
	const asked = nodeText(requestAttributes?.[0]);
	const got = nodeText(untagged.attributes?.[0]);
	if (asked === null || got === null) {
		return false;
	}
	const fold = (name: string) =>
		name.toUpperCase() === "INBOX" ? "INBOX" : name;
	return fold(asked) !== fold(got);
}

/** What the watching connection heard through NOTIFY. */
export type NotifyEvent =
	| { kind: "status"; path: string; status: FolderStatus["status"] }
	| { kind: "list"; path: string; oldPath: string | null; removed: boolean }
	/** NOTIFY SET succeeded (again, after a reconnect): pushes start now. */
	| { kind: "ready" }
	/** The server turned NOTIFY off (NOTIFICATIONOVERFLOW): pushes were lost. */
	| { kind: "overflow" };
