import { createHash } from "node:crypto";
import type {
	JunkSettings,
	MailRule,
	MutedThread,
	RuleAction,
	RuleCondition,
} from "./filterTypes";

/**
 * Pure matching logic, ported from imap-web src/lib/mailFilters
 * (ruleMatcher.ts, junkMatcher.ts) and useMutedThreadsStore.ts. Keep the
 * two in step: the web app falls back to its own copy when the server does
 * not filter.
 */

export interface RuleMessage {
	fromAddress: string;
	fromName: string;
	to: string;
	cc?: string;
	subject: string;
	preview?: string;
	accountId?: string;
}

function fieldText(message: RuleMessage, condition: RuleCondition): string {
	switch (condition.field) {
		case "from":
			return `${message.fromName ?? ""} <${message.fromAddress ?? ""}>`;
		case "to":
			return `${message.to ?? ""}, ${message.cc ?? ""}`;
		case "subject":
			return message.subject ?? "";
		default:
			return `${message.fromName ?? ""} ${message.fromAddress ?? ""} ${message.subject ?? ""} ${message.preview ?? ""}`;
	}
}

/** Address-like fields compare per address for "is exactly" and "ends with". */
function addresses(message: RuleMessage, condition: RuleCondition): string[] {
	if (condition.field === "from") return [message.fromAddress ?? ""];
	if (condition.field === "to") {
		return `${message.to ?? ""},${message.cc ?? ""}`
			.split(/[,;]/)
			.map((a) => (/<([^>]+)>/.exec(a)?.[1] ?? a).trim());
	}
	return [fieldText(message, condition)];
}

export function matchesCondition(
	message: RuleMessage,
	condition: RuleCondition,
): boolean {
	const needle = condition.value.trim().toLowerCase();
	if (!needle) return false;
	const text = fieldText(message, condition).toLowerCase();
	switch (condition.operator) {
		case "contains":
			return text.includes(needle);
		case "notContains":
			return !text.includes(needle);
		case "equals":
			return addresses(message, condition).some(
				(a) => a.trim().toLowerCase() === needle,
			);
		case "endsWith":
			return addresses(message, condition).some((a) =>
				a.trim().toLowerCase().endsWith(needle),
			);
		default:
			return false;
	}
}

export function matchesRule(rule: MailRule, message: RuleMessage): boolean {
	if (
		!rule.enabled ||
		rule.conditions.length === 0 ||
		rule.actions.length === 0
	)
		return false;
	if (
		rule.accountId &&
		message.accountId &&
		rule.accountId !== message.accountId
	)
		return false;
	return rule.match === "any"
		? rule.conditions.some((c) => matchesCondition(message, c))
		: rule.conditions.every((c) => matchesCondition(message, c));
}

/** The actions to run, honouring rule order and "stop processing". */
export function actionsFor(
	rules: readonly MailRule[],
	message: RuleMessage,
): { rule: MailRule; actions: RuleAction[] }[] {
	const out: { rule: MailRule; actions: RuleAction[] }[] = [];
	for (const rule of rules) {
		if (!matchesRule(rule, message)) continue;
		out.push({ rule, actions: rule.actions });
		if (rule.stopProcessing) break;
	}
	return out;
}

const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const DOMAIN = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/;

/** Lower-cased list entry, or null when it is neither an address nor a domain. */
export function normalizeSenderEntry(raw: string): string | null {
	const value = (/<([^>]+)>/.exec(raw)?.[1] ?? raw).trim().toLowerCase();
	if (ADDRESS.test(value)) return value;
	const domain = value.replace(/^@/, "");
	return DOMAIN.test(domain) ? `@${domain}` : null;
}

export function senderMatches(entry: string, address: string): boolean {
	const addr = address.trim().toLowerCase();
	if (!addr) return false;
	if (!entry.startsWith("@")) return addr === entry;
	const domain = entry.slice(1);
	const at = addr.lastIndexOf("@");
	const host = at >= 0 ? addr.slice(at + 1) : "";
	return host === domain || host.endsWith(`.${domain}`);
}

export const listMatches = (list: readonly string[], address: string) =>
	list.some((entry) => senderMatches(entry, address));

export type JunkVerdict = "safe" | "blocked" | "notSafeListed" | "none";

/** What the junk filter makes of a sender. Safe always wins over blocked. */
export function junkVerdict(address: string, junk: JunkSettings): JunkVerdict {
	const addr = address.trim().toLowerCase();
	const contact = junk.trustContacts && junk.trustedAddresses.includes(addr);
	if (listMatches(junk.safeSenders, addr) || contact) return "safe";
	if (listMatches(junk.blockedSenders, addr)) return "blocked";
	if (junk.safeSendersOnly) return "notSafeListed";
	return "none";
}

const ID_PATTERN = /<[^<>\s]+>/g;
const normalizeId = (id: string) =>
	id.trim().replace(/^<|>$/g, "").toLowerCase();

/** Hash thread id the server's thread helper gives a conversation rooted at `root`. */
export const rootThreadId = (root: string) =>
	`thr-${createHash("sha1").update(root.toLowerCase()).digest("base64url").slice(0, 16)}`;

/** Every key that links a message to a conversation (web conversationKeysOf). */
export function conversationKeys(message: {
	messageId: string | null;
	inReplyTo: string | null;
	references: string[];
	threadId: string | null;
}): string[] {
	const keys = new Set<string>();
	const add = (value: string | null | undefined) => {
		if (!value) return;
		const ids = value.match(ID_PATTERN) ?? (value.includes("@") ? [value] : []);
		for (const id of ids) keys.add(`id:${normalizeId(id)}`);
	};
	add(message.messageId);
	add(message.inReplyTo);
	add(message.references.join(" "));
	if (message.threadId) keys.add(`tid:thr-${message.threadId}`);
	const root =
		message.references[0] ?? message.inReplyTo ?? message.messageId ?? null;
	if (root) keys.add(`tid:${rootThreadId(root)}`);
	return [...keys];
}

export function isMuted(
	threads: readonly MutedThread[],
	keys: readonly string[],
): boolean {
	if (threads.length === 0 || keys.length === 0) return false;
	return threads.some((t) => t.keys.some((k) => keys.includes(k)));
}
