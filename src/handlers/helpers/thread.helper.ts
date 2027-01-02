import { createHash } from "node:crypto";
import type { ThreadMessage } from "../services/ImapService";

/**
 * Conversation threading that works on any IMAP server.
 *
 * Three sources, best first:
 *  1. native thread ids (RFC 8474 THREADID, Gmail X-GM-THRID): `byThreadId`
 *  2. server-side UID THREAD REFERENCES (RFC 5256): `byUidGroups`
 *  3. our own threading from Message-ID / In-Reply-To / References, with a
 *     reply-subject fallback for mailers that drop those headers: `byHeaders`
 */

const REPLY_PREFIX =
	/^\s*(?:(?:re|aw|sv|vs|antw|ref|odp|r|fw|fwd|wg|tr|rv)(?:\[\d+\])?\s*:\s*)+/i;
const LIST_TAG = /^\s*\[[^\]]{1,40}\]\s*/;

/** Subject with reply/forward prefixes and a leading [list] tag removed. */
export function baseSubject(subject: string | undefined | null): string {
	let value = String(subject ?? "");
	for (let i = 0; i < 5; i++) {
		const next = value.replace(LIST_TAG, "").replace(REPLY_PREFIX, "");
		if (next === value) break;
		value = next;
	}
	return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function isReplySubject(subject: string | undefined | null): boolean {
	return REPLY_PREFIX.test(String(subject ?? "").replace(LIST_TAG, ""));
}

function messageKey(message: ThreadMessage): string {
	return `${message.path}\u0000${message.uid}`;
}

class UnionFind {
	private readonly parent = new Map<string, string>();

	find(key: string): string {
		let root = this.parent.get(key) ?? key;
		if (root !== key) {
			root = this.find(root);
			this.parent.set(key, root);
		}
		return root;
	}

	union(a: string, b: string): void {
		const rootA = this.find(a);
		const rootB = this.find(b);
		if (rootA !== rootB) this.parent.set(rootB, rootA);
	}
}

/** Group messages that share a native server thread id. */
export function byThreadId(messages: ThreadMessage[]): ThreadMessage[][] {
	const groups = new Map<string, ThreadMessage[]>();
	for (const message of messages) {
		const key = message.thread_id ?? `solo:${messageKey(message)}`;
		const group = groups.get(key) ?? [];
		group.push(message);
		groups.set(key, group);
	}
	return [...groups.values()];
}

/** Group messages of one folder by server-computed UID groups. */
export function byUidGroups(
	messages: ThreadMessage[],
	uidGroups: number[][],
): ThreadMessage[][] {
	const byUid = new Map(messages.map((message) => [message.uid, message]));
	const placed = new Set<number>();
	const groups: ThreadMessage[][] = [];
	for (const uids of uidGroups) {
		const group = uids
			.map((uid) => byUid.get(uid))
			.filter((message): message is ThreadMessage => Boolean(message));
		for (const message of group) placed.add(message.uid);
		if (group.length > 0) groups.push(group);
	}
	for (const message of messages) {
		if (!placed.has(message.uid)) groups.push([message]);
	}
	return groups;
}

/**
 * Thread by headers. Messages are linked when one's Message-ID appears in
 * another's In-Reply-To or References, including through ancestors that are
 * not in the set (two replies to a missing parent still join). A message
 * with no linking headers but a "Re:" subject joins the conversation with
 * the same base subject.
 */
export function byHeaders(messages: ThreadMessage[]): ThreadMessage[][] {
	const links = new UnionFind();
	const idNode = (id: string) => `id:${id.toLowerCase()}`;

	for (const message of messages) {
		const self = `msg:${messageKey(message)}`;
		const ids = [
			...(message.message_id ? [message.message_id] : []),
			...message.references,
			...(message.in_reply_to ? [message.in_reply_to] : []),
		];
		for (const id of ids) links.union(self, idNode(id));
	}

	// Subject fallback, only for replies that carry no threading headers.
	const subjectRoot = new Map<string, string>();
	const ordered = [...messages].sort((a, b) => dateOf(a) - dateOf(b));
	for (const message of ordered) {
		const subject = baseSubject(message.subject);
		if (!subject) continue;
		const self = `msg:${messageKey(message)}`;
		const linked =
			message.references.length > 0 || Boolean(message.in_reply_to);
		const existing = subjectRoot.get(subject);
		if (!linked && existing && isReplySubject(message.subject)) {
			links.union(existing, self);
		}
		if (!existing) subjectRoot.set(subject, self);
	}

	const groups = new Map<string, ThreadMessage[]>();
	for (const message of messages) {
		const root = links.find(`msg:${messageKey(message)}`);
		const group = groups.get(root) ?? [];
		group.push(message);
		groups.set(root, group);
	}
	return [...groups.values()];
}

function dateOf(message: ThreadMessage): number {
	const time = message.date ? new Date(message.date).getTime() : Number.NaN;
	return Number.isNaN(time) ? 0 : time;
}

function hasFlag(message: ThreadMessage, flag: string): boolean {
	const flags = message.flags
		? Array.from(message.flags as Iterable<string>)
		: [];
	return flags.includes(flag);
}

/** Stable id for a conversation: its native id, else its root Message-ID. */
export function threadIdFor(group: ThreadMessage[]): string {
	const native = group.find((message) => message.thread_id)?.thread_id;
	if (native) return `thr-${native}`;
	const oldest = [...group].sort((a, b) => dateOf(a) - dateOf(b))[0];
	const root =
		oldest?.references[0] ??
		oldest?.in_reply_to ??
		oldest?.message_id ??
		messageKey(oldest);
	return `thr-${createHash("sha1").update(root.toLowerCase()).digest("base64url").slice(0, 16)}`;
}

export interface ThreadSummary {
	threadId: string;
	subject: string;
	messageCount: number;
	unreadCount: number;
	isFlagged: boolean;
	hasAttachments: boolean;
	participants: string[];
	firstDate: string | null;
	lastDate: string | null;
	folders: string[];
	/** Every message of the conversation, oldest first. */
	messages: ThreadMessage[];
}

function isoDate(message: ThreadMessage | undefined): string | null {
	const time = message ? dateOf(message) : 0;
	return time ? new Date(time).toISOString() : null;
}

export function summarizeThread(group: ThreadMessage[]): ThreadSummary {
	const messages = [...group].sort(
		(a, b) => dateOf(a) - dateOf(b) || a.uid - b.uid,
	);
	const participants = new Set<string>();
	for (const message of messages) {
		for (const address of String(message.from ?? "").split(",")) {
			const clean = address.trim();
			if (clean) participants.add(clean);
		}
	}
	const first = messages[0];
	return {
		threadId: threadIdFor(messages),
		subject:
			first?.subject ||
			messages.find((m) => m.subject)?.subject ||
			"(No Subject)",
		messageCount: messages.length,
		unreadCount: messages.filter((message) => !hasFlag(message, "\\Seen"))
			.length,
		isFlagged: messages.some((message) => hasFlag(message, "\\Flagged")),
		hasAttachments: messages.some((message) =>
			(message.attachments ?? []).some((attachment) => !attachment.isInline),
		),
		participants: [...participants],
		firstDate: isoDate(first),
		lastDate: isoDate(messages[messages.length - 1]),
		folders: [...new Set(messages.map((message) => message.path))],
		messages,
	};
}
