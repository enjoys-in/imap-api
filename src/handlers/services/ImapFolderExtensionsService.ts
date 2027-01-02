import type { Request, Response } from "express";
import { ImapFactory } from "../factory/ImapFactory";
import { isSharedNamespaceFlag } from "../helpers/folder.helper";
import {
	readFolderParam,
	requireFolderParam,
	requireIdentity,
	resolveMailbox,
} from "../helpers/mailbox.helper";
import { sendExtensionError, sendSuccess } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import {
	CapabilityNotSupportedError,
	ImapCapability,
} from "./CapabilityManager";
import type { ImapService } from "./ImapService";
import type { FolderRights } from "./imapExtensions/acl";
import { ImapExtensionError } from "./imapExtensions/errors";
import {
	METADATA_MAX_ENTRIES,
	METADATA_MAX_VALUE_BYTES,
	type MetadataDepth,
	type MetadataReadOptions,
	assertEntryName,
	assertWritable,
} from "./imapExtensions/metadata";

/** Entries read when a request names none (RFC 5464's standard comments). */
const DEFAULT_ENTRIES = ["/private/comment", "/shared/comment"];
/** Most shared folders a listing asks MYRIGHTS for. */
const MAX_RIGHTS_LOOKUPS = 200;

/** A folder of a flat listing or of a tree. */
interface RightsTarget {
	path?: string | null;
	specialUse?: string | null;
	folders?: RightsTarget[];
	rights?: FolderRights;
}

function sharedPaths(folders: RightsTarget[], into: string[] = []): string[] {
	for (const folder of folders) {
		if (folder.path && isSharedNamespaceFlag(folder.specialUse)) {
			into.push(folder.path);
		}
		if (folder.folders?.length) sharedPaths(folder.folders, into);
	}
	return into;
}

function applyRights(
	folders: RightsTarget[],
	rights: Map<string, FolderRights>,
): void {
	for (const folder of folders) {
		const found = folder.path ? rights.get(folder.path) : undefined;
		if (found) folder.rights = found;
		if (folder.folders?.length) applyRights(folder.folders, rights);
	}
}

/**
 * Adds `rights` (MYRIGHTS, RFC 4314) to the folders of the other-users and
 * shared namespaces in a listing, changing the folders in place. Personal
 * folders are left alone: the owner holds every right on them, and one
 * command per folder on every listing would be wasted. Does nothing without
 * a session, without ACL or without shared folders.
 */
export async function withSharedRights<T extends RightsTarget>(
	imap: ImapService | undefined,
	folders: T[],
): Promise<T[]> {
	if (!imap?.isConnected()) return folders;
	const paths = sharedPaths(folders).slice(0, MAX_RIGHTS_LOOKUPS);
	if (paths.length === 0) return folders;
	applyRights(folders, await imap.foldersRights(paths));
	return folders;
}

/** The connected session of a user, without connecting one. */
export function liveSession(connectionId: number): ImapService | undefined {
	const imap = ImapFactory.getInstance(connectionId);
	return imap?.isConnected() ? imap : undefined;
}

function readEntryNames(value: unknown): string[] {
	const raw = Array.isArray(value) ? value : [value];
	const names = raw
		.flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
		.map((entry) => entry.trim())
		.filter(Boolean);
	const unique = [...new Set(names)];
	if (unique.length > METADATA_MAX_ENTRIES) {
		throw new ImapExtensionError(
			`At most ${METADATA_MAX_ENTRIES} entries can be read at once`,
			400,
		);
	}
	for (const name of unique) assertEntryName(name);
	return unique.length > 0 ? unique : DEFAULT_ENTRIES;
}

function readReadOptions(query: Request["query"]): MetadataReadOptions {
	const options: MetadataReadOptions = {};
	const depth = query?.depth;
	if (depth !== undefined) {
		const value = String(depth).toLowerCase();
		if (!["0", "1", "infinity"].includes(value)) {
			throw new ImapExtensionError("depth must be 0, 1 or infinity", 400);
		}
		options.depth = value as MetadataDepth;
	}
	const maxSize = query?.maxSize;
	if (maxSize !== undefined) {
		const value = Number(maxSize);
		if (!Number.isInteger(value) || value < 0) {
			throw new ImapExtensionError(
				"maxSize must be a whole number of bytes",
				400,
			);
		}
		options.maxSize = value;
	}
	return options;
}

function readWrittenEntries(body: unknown): Record<string, string | null> {
	const entries = (body as { entries?: unknown } | null)?.entries;
	if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
		throw new ImapExtensionError(
			`entries must be an object of entry name → value (string up to ${METADATA_MAX_VALUE_BYTES} bytes, or null to remove)`,
			400,
		);
	}
	const written = entries as Record<string, string | null>;
	assertWritable(written);
	return written;
}

type MetadataScope = "folder" | "server";

export class ImapFolderExtensionsService {
	/** The connected session and the folder path ("" for the server). */
	private async target(req: Request, scope: MetadataScope) {
		const { email, connectionId } = requireIdentity(req);
		if (scope === "server") {
			return {
				imap: await getAuthenticatedImapService(email, connectionId),
				path: "",
			};
		}
		requireFolderParam(req);
		const [imap, mailbox] = await Promise.all([
			getAuthenticatedImapService(email, connectionId),
			resolveMailbox(connectionId, readFolderParam(req)),
		]);
		return { imap, path: mailbox.path };
	}

	/**
	 * The user's rights on one folder (MYRIGHTS) and, when they hold the
	 * administer right, every identifier's rights on it (GETACL).
	 */
	async folderRights(req: Request, res: Response) {
		try {
			const { imap, path } = await this.target(req, "folder");
			const features = imap.capabilities.getFeatures();
			if (!features.acl) {
				throw new CapabilityNotSupportedError(
					ImapCapability.ACL,
					"folder rights",
				);
			}
			const rights = await imap.folderRights(path);
			const acl = rights?.canAdmin ? await imap.folderAcl(path) : null;
			return sendSuccess(res, {
				folder: path,
				rights,
				acl,
				serverRights: features.aclRights,
			});
		} catch (error) {
			return sendExtensionError(res, error);
		}
	}

	async getMetadata(req: Request, res: Response, scope: MetadataScope) {
		try {
			const names = readEntryNames(req.query?.entries);
			const options = readReadOptions(req.query);
			const { imap, path } = await this.target(req, scope);
			const found = await imap.getFolderMetadata(path, names, options);
			return sendSuccess(res, { folder: path, ...found });
		} catch (error) {
			return sendExtensionError(res, error);
		}
	}

	async setMetadata(req: Request, res: Response, scope: MetadataScope) {
		try {
			const entries = readWrittenEntries(req.body);
			const { imap, path } = await this.target(req, scope);
			await imap.setFolderMetadata(path, entries);
			return sendSuccess(res, { folder: path, entries });
		} catch (error) {
			return sendExtensionError(res, error);
		}
	}
}

export const imapFolderExtensionsService = new ImapFolderExtensionsService();
