import type { ImapFlow } from "imapflow";
import { ImapExtensionError } from "./errors";
import { atom, mailboxArg, responseCode, runRaw, serverText } from "./raw";

/**
 * CREATE-SPECIAL-USE (RFC 6154 §3): create a folder that already carries a
 * special-use attribute, `CREATE "name" (USE (\Archive))`.
 */

export const CREATABLE_SPECIAL_USES = [
	"\\Archive",
	"\\Drafts",
	"\\Junk",
	"\\Sent",
	"\\Trash",
	"\\Flagged",
	"\\All",
] as const;

export type CreatableSpecialUse = (typeof CREATABLE_SPECIAL_USES)[number];

/** The canonical spelling of a special use ("archive", "\\ARCHIVE" → "\\Archive"), or null. */
export function readSpecialUse(value: unknown): CreatableSpecialUse | null {
	if (typeof value !== "string") return null;
	const wanted = `\\${value.trim().replace(/^\\/, "").toLowerCase()}`;
	return (
		CREATABLE_SPECIAL_USES.find((use) => use.toLowerCase() === wanted) ?? null
	);
}

export interface CreatedFolder {
	path: string;
	created: boolean;
}

/**
 * CREATE with USE, then SUBSCRIBE as imapflow's mailboxCreate does. An
 * existing folder answers created: false, like imapflow.
 */
export async function createWithSpecialUse(
	client: ImapFlow,
	path: string,
	specialUse: CreatableSpecialUse,
): Promise<CreatedFolder> {
	try {
		await runRaw(client, "CREATE", [
			mailboxArg(client, path),
			[atom("USE"), [atom(specialUse)]],
		]);
	} catch (error) {
		const [code] = responseCode(error);
		if (code === "ALREADYEXISTS") return { path, created: false };
		if (code === "USEATTR") {
			throw new ImapExtensionError(
				`The server cannot give this folder the ${specialUse} role: ${serverText(error)}`,
				409,
			);
		}
		throw error;
	}
	await client.mailboxSubscribe(path);
	return { path, created: true };
}

/** A created folder, with whether the requested special use was applied. */
export interface CreateFolderResult {
	path: string;
	created: boolean;
	mailboxId?: string;
	specialUse?: CreatableSpecialUse;
	/**
	 * With a requested special use: true when the folder was created with it.
	 * False when the server lacks CREATE-SPECIAL-USE (the folder is created
	 * plain) or the folder already existed (left unchanged).
	 */
	specialUseApplied?: boolean;
}

/**
 * Create a folder, with a special use when one is asked for. Without
 * CREATE-SPECIAL-USE the folder is still created, without the role, and the
 * answer says so (specialUseApplied: false).
 */
export async function createFolder(
	client: ImapFlow,
	path: string,
	specialUse: CreatableSpecialUse | null,
	supported: boolean,
): Promise<CreateFolderResult> {
	if (specialUse && supported) {
		const created = await createWithSpecialUse(client, path, specialUse);
		return { ...created, specialUse, specialUseApplied: created.created };
	}
	const created = await client.mailboxCreate(path);
	return specialUse
		? { ...created, specialUse, specialUseApplied: false }
		: created;
}
