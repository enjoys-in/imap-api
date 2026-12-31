export type FolderSpecial =
	| "Inbox"
	| "Sent"
	| "Trash"
	| "Junk"
	| "Drafts"
	| "Archive"
	| "Custom";

/**
 * RFC 6154 SPECIAL-USE flags. `\All` (a virtual "all mail" view, often
 * read-only) and `\Flagged` are deliberately not mapped: treating `\All` as
 * Archive sends "archive" moves into a folder that rejects them.
 */
const SPECIAL_USE_FLAGS: Record<string, FolderSpecial> = {
	"\\inbox": "Inbox",
	"\\sent": "Sent",
	"\\trash": "Trash",
	"\\junk": "Junk",
	"\\drafts": "Drafts",
	"\\archive": "Archive",
};

/** Whole folder names that unambiguously name a role. */
const EXACT_NAMES: Record<string, FolderSpecial> = {
	inbox: "Inbox",
	sent: "Sent",
	"sent items": "Sent",
	"sent mail": "Sent",
	"sent messages": "Sent",
	trash: "Trash",
	"deleted items": "Trash",
	"deleted messages": "Trash",
	bin: "Trash",
	junk: "Junk",
	"junk email": "Junk",
	"junk e-mail": "Junk",
	spam: "Junk",
	"bulk mail": "Junk",
	drafts: "Drafts",
	draft: "Drafts",
	archive: "Archive",
	archives: "Archive",
};

/** Single words that, as a whole word of the folder name, suggest a role. */
const ROLE_WORDS: [FolderSpecial, readonly string[]][] = [
	["Sent", ["sent"]],
	["Trash", ["trash", "deleted"]],
	["Junk", ["junk", "spam"]],
	["Drafts", ["draft", "drafts"]],
	["Archive", ["archive", "archives"]],
];

/**
 * Our own mark, kept in `specialUse` / `special_use`, for a folder in another
 * user's or a shared namespace (RFC 2342), such as AirSend's
 * "Shared/<address>/Sent". Such a folder keeps the owner's \Sent or \Trash
 * flag, but it is never this account's Sent, Trash or Drafts: it maps to no
 * role, by flag or by name. Not a server flag.
 */
export const SHARED_NAMESPACE_FLAG = "\\Shared";

export function isSharedNamespaceFlag(specialUse?: string | null): boolean {
	return specialUse === SHARED_NAMESPACE_FLAG;
}

/** Whether a path is in one of the namespaces (prefix "Shared/"; "Shared" is its root). */
export function inNamespace(
	path: string,
	prefixes: readonly string[],
): boolean {
	return prefixes.some((prefix) => {
		if (!prefix) return false;
		if (path.startsWith(prefix)) return true;
		const root = prefix.replace(/[^A-Za-z0-9]$/, "");
		return root !== prefix && path === root;
	});
}

type MarkableFolder = {
	path?: string;
	specialUse?: string;
	folders?: MarkableFolder[];
};

/**
 * Sets SHARED_NAMESPACE_FLAG on every folder (of a LIST or a tree) inside one
 * of the other-users / shared namespace prefixes. Changes the folders in place.
 */
export function markSharedNamespace<T extends MarkableFolder>(
	folders: T[],
	prefixes: readonly string[],
): T[] {
	if (!prefixes.some(Boolean)) return folders;
	for (const folder of folders) {
		if (folder.path && inNamespace(folder.path, prefixes)) {
			folder.specialUse = SHARED_NAMESPACE_FLAG;
		}
		if (folder.folders?.length) markSharedNamespace(folder.folders, prefixes);
	}
	return folders;
}

/** Role from a SPECIAL-USE flag, or null when the flag names no role. */
export function specialFromFlag(
	specialUse?: string | null,
): FolderSpecial | null {
	if (!specialUse) return null;
	return SPECIAL_USE_FLAGS[specialUse.trim().toLowerCase()] ?? null;
}

/**
 * The last hierarchy segment of a folder name. `name` is normally already the
 * leaf, but rows created from a path store the full path ("INBOX.Sent").
 */
export function folderLeaf(name: string, delimiter?: string | null): string {
	const trimmed = (name || "").trim();
	if (delimiter && trimmed.includes(delimiter)) {
		return trimmed.slice(trimmed.lastIndexOf(delimiter) + delimiter.length);
	}
	if (!delimiter) {
		const slash = trimmed.lastIndexOf("/");
		if (slash >= 0) return trimmed.slice(slash + 1);
		// Courier/Cyrus personal namespace: INBOX.Sent
		if (/^inbox\./i.test(trimmed)) return trimmed.slice(6);
	}
	return trimmed;
}

/** Role from an exact, whole folder name (no word guessing). */
export function specialFromExactName(
	name: string,
	delimiter?: string | null,
): FolderSpecial | null {
	if ((name || "").trim().toLowerCase() === "inbox") return "Inbox";
	const leaf = folderLeaf(name, delimiter).toLowerCase();
	const role = EXACT_NAMES[leaf];
	// Only the top-level INBOX is the inbox, never "Old/INBOX".
	return role && role !== "Inbox" ? role : null;
}

/**
 * Maps a mailbox to a standardized folder category. Order of trust:
 * SPECIAL-USE flag, exact folder name, then whole words of the leaf name
 * ("Sent Items" is Sent, "Consent" and "Presentations" are not).
 */
export function getFolderSpecial(
	name: string,
	specialUse?: string | null,
	delimiter?: string | null,
): FolderSpecial {
	const flagged = specialFromFlag(specialUse);
	if (flagged) return flagged;
	if (specialUse && specialUse.trim().toLowerCase() === "\\all") {
		return "Custom";
	}
	if (isSharedNamespaceFlag(specialUse)) return "Custom";

	const exact = specialFromExactName(name, delimiter);
	if (exact) return exact;

	const words = folderLeaf(name, delimiter)
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
	for (const [role, roleWords] of ROLE_WORDS) {
		if (roleWords.some((word) => words.includes(word))) {
			return role;
		}
	}
	return "Custom";
}

/**
 * Returns sort rank for folder ordering in UI.
 */
export function getFolderSortRank(special: string, index = 0): number {
	switch (special) {
		case "Inbox":
			return 1;
		case "Archive":
			return 2;
		case "Sent":
			return 3;
		case "Trash":
			return 4;
		case "Junk":
			return 5;
		default:
			return 10 + index;
	}
}

type ListedFolder = {
	path: string;
	delimiter?: string | null;
	specialUse?: string;
};

/**
 * A role folder from a LIST response: the RFC 6154 SPECIAL-USE flag first,
 * then a folder whose last path segment is one of the well-known names.
 */
function findRoleFolder<T extends ListedFolder>(
	boxes: T[],
	flag: string,
	leafNames: string[],
): T | undefined {
	const own = boxes.filter((box) => !isSharedNamespaceFlag(box.specialUse));
	const flagged = own.find((box) => box.specialUse === flag);
	if (flagged) return flagged;
	return own.find((box) =>
		leafNames.includes(folderLeaf(box.path, box.delimiter).toLowerCase()),
	);
}

/** The Sent folder (\\Sent, then Sent / Sent Items / Sent Messages / Sent Mail). */
export function findSentFolder<T extends ListedFolder>(
	boxes: T[],
): T | undefined {
	return findRoleFolder(boxes, "\\Sent", [
		"sent",
		"sent items",
		"sent messages",
		"sent mail",
	]);
}

/** The Trash folder (\\Trash, then Trash / Deleted Items / Deleted Messages / Bin). */
export function findTrashFolder<T extends ListedFolder>(
	boxes: T[],
): T | undefined {
	return findRoleFolder(boxes, "\\Trash", [
		"trash",
		"deleted items",
		"deleted messages",
		"bin",
	]);
}

/** The Drafts folder (\\Drafts, then Drafts / Draft). */
export function findDraftsFolder<T extends ListedFolder>(
	boxes: T[],
): T | undefined {
	return findRoleFolder(boxes, "\\Drafts", ["drafts", "draft"]);
}
