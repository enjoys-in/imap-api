import { isEmailAddress, normalizeSenderEntry } from "./filterMatchers";
import {
	JUNK_DEFAULTS,
	type JunkSettings,
	type MailRule,
	type MutedThread,
	RULE_ACTIONS,
	RULE_FIELDS,
	RULE_OPERATORS,
	type RuleAction,
	type RuleCondition,
	type ScreenedMessage,
	type ScreenedSender,
	type ScreenerSettings,
} from "./filterTypes";

/**
 * Validation for the filter sections of user_settings. Like the general and
 * mail sections, unknown keys are dropped and values are type-checked, so a
 * client cannot store a free-form document.
 */

const MAX_RULES = 200;
const MAX_CONDITIONS = 20;
const MAX_ACTIONS = 10;
const MAX_SENDER_LIST = 5000;
const MAX_TRUSTED = 10_000;
const MAX_QUEUE = 500;
const MAX_HELD = 20;
const MAX_DECIDED = 10_000;
const MAX_MUTED = 1000;
const MAX_KEYS = 200;
const MAX_FORWARD_TARGETS = 10;
const MAX_REPLY_TEXT = 10_000;

type Raw = Record<string, unknown>;

const record = (value: unknown): Raw =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Raw)
		: {};

function text(
	raw: Raw,
	key: string,
	max: number,
	label: string,
	fallback?: string,
) {
	const value = raw[key] ?? fallback;
	if (typeof value !== "string" || value.length > max) {
		throw new Error(`${label}: "${key}" must be text up to ${max} characters`);
	}
	return value;
}

function list(value: unknown, max: number, label: string): unknown[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`${label} must be a list`);
	if (value.length > max) throw new Error(`${label}: at most ${max} entries`);
	return value;
}

function oneOf<T extends string>(
	value: unknown,
	allowed: readonly T[],
	label: string,
): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(`${label} must be one of ${allowed.join(", ")}`);
	}
	return value as T;
}

function cleanCondition(item: unknown, label: string): RuleCondition {
	const raw = record(item);
	return {
		field: oneOf(raw.field, RULE_FIELDS, `${label} field`),
		operator: oneOf(raw.operator, RULE_OPERATORS, `${label} operator`),
		value: text(raw, "value", 500, label),
	};
}

function cleanForwardTo(value: unknown, label: string): string[] {
	const targets = list(value, MAX_FORWARD_TARGETS, `${label} addresses`).map(
		(entry) => {
			const address =
				typeof entry === "string" ? entry.trim().toLowerCase() : "";
			if (address.length > 320 || !isEmailAddress(address)) {
				throw new Error(`${label}: "${String(entry)}" is not an email address`);
			}
			return address;
		},
	);
	if (targets.length === 0) {
		throw new Error(`${label}: add an address to forward to`);
	}
	return [...new Set(targets)];
}

function cleanAction(item: unknown, label: string): RuleAction {
	const raw = record(item);
	const type = oneOf(raw.type, RULE_ACTIONS, `${label} type`);
	if (type === "forward") {
		return { type, forwardTo: cleanForwardTo(raw.forwardTo, label) };
	}
	if (type === "reply") {
		const replyText = text(raw, "replyText", MAX_REPLY_TEXT, label);
		if (!replyText.trim()) throw new Error(`${label}: write the reply text`);
		return { type, replyText };
	}
	if (type !== "move") return { type };
	return { type, folderId: text(raw, "folderId", 1000, label) };
}

export function cleanRules(input: unknown): MailRule[] {
	const items = Array.isArray(input) ? input : record(input).rules;
	return list(items, MAX_RULES, "rules").map((item, index) => {
		const raw = record(item);
		const label = `Rule ${index + 1}`;
		const accountId = raw.accountId;
		return {
			id: text(raw, "id", 100, label),
			name: text(raw, "name", 200, label),
			enabled: raw.enabled !== false,
			...(raw.allAccounts === true ? { allAccounts: true } : {}),
			...(raw.allAccounts !== true && typeof accountId === "string" && accountId
				? { accountId: text(raw, "accountId", 100, label) }
				: {}),
			match: raw.match === "any" ? "any" : "all",
			conditions: list(
				raw.conditions,
				MAX_CONDITIONS,
				`${label} conditions`,
			).map((c) => cleanCondition(c, `${label} condition`)),
			actions: list(raw.actions, MAX_ACTIONS, `${label} actions`).map((a) =>
				cleanAction(a, `${label} action`),
			),
			stopProcessing: raw.stopProcessing === true,
			...(raw.onlyWhenAutoReply === true ? { onlyWhenAutoReply: true } : {}),
			createdAt: text(raw, "createdAt", 40, label, new Date().toISOString()),
		};
	});
}

function senderList(value: unknown, label: string): string[] {
	const entries = list(value, MAX_SENDER_LIST, label).map((entry) => {
		const clean =
			typeof entry === "string" ? normalizeSenderEntry(entry) : null;
		if (!clean)
			throw new Error(
				`${label}: "${String(entry)}" is not an address or domain`,
			);
		return clean;
	});
	return [...new Set(entries)].sort();
}

export function cleanJunk(input: unknown): JunkSettings {
	const raw = record(input);
	const trusted = list(raw.trustedAddresses, MAX_TRUSTED, "trustedAddresses")
		.filter(
			(entry): entry is string =>
				typeof entry === "string" && entry.length <= 320,
		)
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.includes("@"));
	return {
		blockedSenders: senderList(raw.blockedSenders, "blockedSenders"),
		safeSenders: senderList(raw.safeSenders, "safeSenders"),
		trustContacts:
			typeof raw.trustContacts === "boolean"
				? raw.trustContacts
				: JUNK_DEFAULTS.trustContacts,
		safeSendersOnly: raw.safeSendersOnly === true,
		blockedAction: raw.blockedAction === "delete" ? "delete" : "junk",
		trustedAddresses: [...new Set(trusted)],
	};
}

function cleanHeld(item: unknown, label: string): ScreenedMessage {
	const raw = record(item);
	return {
		id: text(raw, "id", 200, label),
		folderId: text(raw, "folderId", 1000, label, ""),
		accountId: text(raw, "accountId", 100, label, ""),
		subject: text(raw, "subject", 2000, label, ""),
		date: text(raw, "date", 40, label, ""),
	};
}

function cleanSender(item: unknown, index: number): ScreenedSender {
	const raw = record(item);
	const label = `Screened sender ${index + 1}`;
	const address = text(raw, "address", 320, label).trim().toLowerCase();
	return {
		address,
		name: text(raw, "name", 320, label, address),
		firstSeenAt: text(raw, "firstSeenAt", 40, label, new Date().toISOString()),
		messages: list(raw.messages, MAX_HELD, `${label} messages`).map((m) =>
			cleanHeld(m, `${label} message`),
		),
	};
}

export function cleanScreener(input: unknown): ScreenerSettings {
	const raw = record(input);
	const decided = list(raw.decided, MAX_DECIDED, "decided")
		.filter(
			(entry): entry is string =>
				typeof entry === "string" && entry.length <= 320,
		)
		.map((entry) => entry.trim().toLowerCase());
	return {
		enabled: raw.enabled === true,
		queue: list(raw.queue, MAX_QUEUE, "queue").map(cleanSender),
		decided: [...new Set(decided)],
	};
}

export function cleanMuted(input: unknown): MutedThread[] {
	const items = Array.isArray(input) ? input : record(input).threads;
	return list(items, MAX_MUTED, "muted threads").map((item, index) => {
		const raw = record(item);
		const label = `Muted thread ${index + 1}`;
		return {
			id: text(raw, "id", 100, label),
			subject: text(raw, "subject", 2000, label, ""),
			keys: list(raw.keys, MAX_KEYS, `${label} keys`)
				.filter(
					(key): key is string => typeof key === "string" && key.length <= 1000,
				)
				// tid: keys hold case-sensitive base64url ids; id: keys arrive lower-cased.
				.map((key) => key.trim()),
			mutedAt: text(raw, "mutedAt", 40, label, new Date().toISOString()),
		};
	});
}

export const SCREENER_LIMITS = { MAX_QUEUE, MAX_HELD, MAX_DECIDED };
