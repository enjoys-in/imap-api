const BUILT_IN_TABS = [
	"primary",
	"social",
	"promotions",
	"newsletters",
	"notifications",
	"receipts",
];
const MAX_TABS = 30;
const MAX_RULES = 5000;
const MAX_LABEL = 24;
const MAX_PATTERN = 320;
const CUSTOM_TAB_ID = /^custom-[\w-]{1,64}$/;
const SENDER_PATTERN =
	/^[^\s@*,;<>]*@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,}$/u;

export interface InboxTabSettings {
	customTabs: { id: string; label: string }[];
	senderRules: Record<string, string>;
	showTags: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanTabs(value: unknown): InboxTabSettings["customTabs"] {
	if (!Array.isArray(value) || value.length > MAX_TABS) {
		throw new Error(`"customTabs" must be a list of up to ${MAX_TABS} tabs`);
	}
	const ids = new Set<string>();
	return value.map((tab: unknown) => {
		const id = isRecord(tab) ? tab.id : undefined;
		const label =
			isRecord(tab) && typeof tab.label === "string" ? tab.label.trim() : "";
		if (typeof id !== "string" || !CUSTOM_TAB_ID.test(id) || ids.has(id)) {
			throw new Error("Each custom tab needs a unique id");
		}
		if (!label || label.length > MAX_LABEL) {
			throw new Error(`A tab name must be 1 to ${MAX_LABEL} characters`);
		}
		ids.add(id);
		return { id, label };
	});
}

export function cleanInboxTabSettings(input: unknown): InboxTabSettings {
	if (!isRecord(input)) throw new Error("Inbox tab settings must be an object");
	const customTabs = cleanTabs(input.customTabs);
	const known = new Set([...BUILT_IN_TABS, ...customTabs.map((tab) => tab.id)]);

	if (!isRecord(input.senderRules)) {
		throw new Error('"senderRules" must be an object');
	}
	const entries = Object.entries(input.senderRules);
	if (entries.length > MAX_RULES) {
		throw new Error(`At most ${MAX_RULES} sender rules are allowed`);
	}
	const senderRules: Record<string, string> = {};
	for (const [key, tab] of entries) {
		const pattern = key.trim().toLowerCase();
		if (pattern.length > MAX_PATTERN || !SENDER_PATTERN.test(pattern)) {
			throw new Error(`"${key.slice(0, 80)}" is not a valid sender or domain`);
		}
		if (typeof tab !== "string" || !known.has(tab)) {
			throw new Error(`The rule for "${pattern}" points to an unknown tab`);
		}
		senderRules[pattern] = tab;
	}

	if (typeof input.showTags !== "boolean") {
		throw new Error('"showTags" must be true or false');
	}
	return { customTabs, senderRules, showTags: input.showTags };
}
