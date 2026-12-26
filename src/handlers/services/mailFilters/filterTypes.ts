/**
 * Shapes of the mail filter settings the web app edits (Settings > Mail >
 * Rules / Junk, the sender screener and muted conversations). They match
 * imap-web src/lib/mailFilters/ruleTypes.ts and the filter stores, so the
 * same JSON is stored here and applied to new INBOX mail on the server.
 */

export type RuleField =
	| "from"
	| "domain"
	| "to"
	| "subject"
	| "any"
	| "attachment"
	| "attachmentName"
	| "every";
export type RuleOperator =
	| "contains"
	| "notContains"
	| "equals"
	| "endsWith"
	| "matches";
export type RuleActionType =
	| "move"
	| "archive"
	| "delete"
	| "junk"
	| "markRead"
	| "flag"
	| "forward"
	| "reply";

export const RULE_FIELDS: readonly RuleField[] = [
	"from",
	"domain",
	"to",
	"subject",
	"any",
	"attachment",
	"attachmentName",
	"every",
];
export const RULE_OPERATORS: readonly RuleOperator[] = [
	"contains",
	"notContains",
	"equals",
	"endsWith",
	"matches",
];
export const RULE_ACTIONS: readonly RuleActionType[] = [
	"move",
	"archive",
	"delete",
	"junk",
	"markRead",
	"flag",
	"forward",
	"reply",
];

/** Actions that take the message out of the Inbox. */
export const REMOVING_ACTIONS: ReadonlySet<RuleActionType> = new Set([
	"move",
	"archive",
	"delete",
	"junk",
]);

export const OUTBOUND_ACTIONS: ReadonlySet<RuleActionType> = new Set([
	"forward",
	"reply",
]);

export interface RuleCondition {
	field: RuleField;
	operator: RuleOperator;
	value: string;
}

export interface RuleAction {
	type: RuleActionType;
	/** Web folder id (`fld-<mailbox id>`) or a path, for "move". */
	folderId?: string;
	forwardTo?: string[];
	replyText?: string;
}

export interface MailRule {
	id: string;
	name: string;
	enabled: boolean;
	/** `acc-<connection id>`; undefined = every account. */
	accountId?: string;
	allAccounts?: boolean;
	match: "all" | "any";
	conditions: RuleCondition[];
	actions: RuleAction[];
	stopProcessing: boolean;
	onlyWhenAutoReply?: boolean;
	createdAt: string;
}

export interface JunkSettings {
	blockedSenders: string[];
	safeSenders: string[];
	trustContacts: boolean;
	safeSendersOnly: boolean;
	blockedAction: "junk" | "delete";
	/** Lower-cased People addresses, sent by the web app for trustContacts. */
	trustedAddresses: string[];
}

export interface ScreenedMessage {
	id: string;
	folderId: string;
	accountId: string;
	subject: string;
	date: string;
}

export interface ScreenedSender {
	address: string;
	name: string;
	firstSeenAt: string;
	messages: ScreenedMessage[];
}

export interface ScreenerSettings {
	enabled: boolean;
	queue: ScreenedSender[];
	/** Senders already decided on; never screened again. */
	decided: string[];
}

export interface MutedThread {
	id: string;
	subject: string;
	/** `id:<message-id>` and `tid:thr-…` keys. */
	keys: string[];
	mutedAt: string;
}

export interface FilterSettings {
	rules: MailRule[];
	junk: JunkSettings;
	screener: ScreenerSettings;
	muted: MutedThread[];
}

export const JUNK_DEFAULTS: JunkSettings = {
	blockedSenders: [],
	safeSenders: [],
	trustContacts: true,
	safeSendersOnly: false,
	blockedAction: "junk",
	trustedAddresses: [],
};

export const SCREENER_DEFAULTS: ScreenerSettings = {
	enabled: false,
	queue: [],
	decided: [],
};

/** The message facts filters look at. */
export interface FilterMessage {
	uid: number;
	fromAddress: string;
	fromName: string;
	to: string;
	cc: string;
	subject: string;
	preview: string;
	date: string;
	messageId: string | null;
	inReplyTo: string | null;
	references: string[];
	threadId: string | null;
	attachmentNames: string[];
}
