import type { ImapFlow } from "imapflow";
import { refusalError } from "./errors";
import { type RawUntagged, mailboxArg, runRaw, tokenText } from "./raw";

/**
 * ACL (RFC 4314), read-only: MYRIGHTS and GETACL. SETACL / DELETEACL are
 * deliberately not offered (on AirSend's server SETACL writes a table that
 * nothing reads, so it would only mislead).
 */

/** What a rights string lets the user do, for clients to use directly. */
export interface FolderRights {
	/** The rights string as the server sent it, e.g. "lrswipkxtea". */
	raw: string;
	/** l: the folder is visible in LIST. */
	canLookup: boolean;
	/** r: SELECT, FETCH, SEARCH, COPY from the folder. */
	canRead: boolean;
	/** s: keep \Seen across sessions. */
	canSetSeen: boolean;
	/** w: set flags and keywords other than \Seen and \Deleted. */
	canWrite: boolean;
	/** i: APPEND / COPY / MOVE messages into the folder. */
	canInsert: boolean;
	/** p: send mail to the folder's submission address. */
	canPost: boolean;
	/** k (or legacy c): create child folders. */
	canCreateChild: boolean;
	/** x (or legacy d): delete or rename the folder itself. */
	canDeleteFolder: boolean;
	/** t and e (or legacy d): delete messages and expunge them. */
	canDelete: boolean;
	/** a: administer the folder (read and change its ACL). */
	canAdmin: boolean;
}

export interface AclEntry {
	identifier: string;
	rights: FolderRights;
}

export function describeRights(raw: string): FolderRights {
	const rights = raw.toLowerCase();
	const has = (letter: string) => rights.includes(letter);
	// RFC 4314 §2.1.1: the obsolete "c" stands for k, "d" for x, t and e.
	const legacyDelete = has("d");
	return {
		raw,
		canLookup: has("l"),
		canRead: has("r"),
		canSetSeen: has("s"),
		canWrite: has("w"),
		canInsert: has("i"),
		canPost: has("p"),
		canCreateChild: has("k") || has("c"),
		canDeleteFolder: has("x") || legacyDelete,
		canDelete: (has("t") && has("e")) || legacyDelete,
		canAdmin: has("a"),
	};
}

/** `* MYRIGHTS <mailbox> <rights>` → rights string. */
export function parseMyRights(untagged: RawUntagged): string | null {
	return tokenText(untagged.attributes?.[1]);
}

/** `* ACL <mailbox> (<identifier> <rights>)*` → entries. */
export function parseAcl(untagged: RawUntagged): AclEntry[] {
	const attributes = untagged.attributes ?? [];
	const entries: AclEntry[] = [];
	for (let i = 1; i + 1 < attributes.length; i += 2) {
		const identifier = tokenText(attributes[i]);
		const rights = tokenText(attributes[i + 1]);
		if (identifier !== null && rights !== null) {
			entries.push({ identifier, rights: describeRights(rights) });
		}
	}
	return entries;
}

/** MYRIGHTS for one folder; null when the server answered without rights. */
export async function myRights(
	client: ImapFlow,
	path: string,
): Promise<FolderRights | null> {
	let rights: string | null = null;
	try {
		await runRaw(client, "MYRIGHTS", [mailboxArg(client, path)], {
			MYRIGHTS: (untagged) => {
				rights = parseMyRights(untagged) ?? rights;
			},
		});
	} catch (error) {
		throw refusalError(error, "reading your rights");
	}
	return rights === null ? null : describeRights(rights);
}

/** GETACL for one folder. Needs the "a" right. */
export async function getAcl(
	client: ImapFlow,
	path: string,
): Promise<AclEntry[]> {
	const entries: AclEntry[] = [];
	try {
		await runRaw(client, "GETACL", [mailboxArg(client, path)], {
			ACL: (untagged) => {
				entries.push(...parseAcl(untagged));
			},
		});
	} catch (error) {
		throw refusalError(error, "reading who has access");
	}
	return entries;
}

/**
 * MYRIGHTS for several folders, one command each. A folder the server will
 * not answer for (gone, or not visible) is left out rather than failing all.
 */
export async function rightsOf(
	client: ImapFlow,
	paths: string[],
): Promise<Map<string, FolderRights>> {
	const found = new Map<string, FolderRights>();
	for (const path of paths) {
		try {
			const rights = await myRights(client, path);
			if (rights) found.set(path, rights);
		} catch {
			// Leave this folder without rights; the others still get theirs.
		}
	}
	return found;
}
