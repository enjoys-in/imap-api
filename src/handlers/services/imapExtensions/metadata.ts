import type { ImapFlow } from "imapflow";
import { ImapExtensionError } from "./errors";
import {
	type RawAttribute,
	type RawUntagged,
	atom,
	mailboxArg,
	responseCode,
	runRaw,
	serverText,
	tokenText,
} from "./raw";

/**
 * METADATA (RFC 5464): annotations on a folder, or on the server when the
 * mailbox name is "". Only /private/ (this user) and /shared/ (everyone with
 * access) entries can be read or written through the API.
 */

/** Largest value accepted for one entry, in bytes. */
export const METADATA_MAX_VALUE_BYTES = 64 * 1024;
/** Most entries one request may read or write. */
export const METADATA_MAX_ENTRIES = 50;
const MAX_ENTRY_LENGTH = 255;

// /private/... or /shared/..., then segments of plain ASCII name characters
// (no LIST wildcards, no quoting needed); no empty segment, no trailing slash.
const ENTRY_PATTERN = /^\/(private|shared)(\/[A-Za-z0-9._~:@+-]+)+$/i;

export type MetadataDepth = "0" | "1" | "infinity";

export interface MetadataReadOptions {
	depth?: MetadataDepth;
	/** Ask the server to leave out values longer than this many bytes. */
	maxSize?: number;
}

export interface MetadataResult {
	/** Entry name → value; null when the entry has no value. */
	entries: Record<string, string | null>;
	/** With maxSize: the size of the longest value that was left out. */
	longEntries?: number;
}

/** Throws a 400 unless `name` is a /private/ or /shared/ entry name. */
export function assertEntryName(name: string): void {
	if (name.length > MAX_ENTRY_LENGTH || !ENTRY_PATTERN.test(name)) {
		throw new ImapExtensionError(
			`"${name}" is not a valid annotation name: it must start with /private/ or /shared/`,
			400,
		);
	}
}

/** Checks the names and value sizes of a set request before it is sent. */
export function assertWritable(entries: Record<string, string | null>): void {
	const names = Object.keys(entries);
	if (names.length === 0) {
		throw new ImapExtensionError("entries must name at least one entry", 400);
	}
	if (names.length > METADATA_MAX_ENTRIES) {
		throw new ImapExtensionError(
			`At most ${METADATA_MAX_ENTRIES} entries can be set at once`,
			400,
		);
	}
	for (const name of names) {
		assertEntryName(name);
		const value = entries[name];
		if (value !== null && typeof value !== "string") {
			throw new ImapExtensionError(
				`The value of ${name} must be a string, or null to remove it`,
				400,
			);
		}
		if (value !== null && Buffer.byteLength(value) > METADATA_MAX_VALUE_BYTES) {
			throw new ImapExtensionError(
				`The value of ${name} is larger than ${METADATA_MAX_VALUE_BYTES} bytes`,
				413,
			);
		}
	}
}

/** `* METADATA <mailbox> (<entry> <value> ...)` → entry → value. */
export function parseMetadata(
	untagged: RawUntagged,
): Record<string, string | null> {
	const list = untagged.attributes?.[1];
	const entries: Record<string, string | null> = {};
	if (!Array.isArray(list)) return entries;
	for (let i = 0; i + 1 < list.length; i += 2) {
		const name = tokenText(list[i]);
		if (name !== null) entries[name] = tokenText(list[i + 1]);
	}
	return entries;
}

/**
 * A server METADATA refusal (NO / BAD) as a 4xx the client can act on. Other
 * failures (connection lost, timeouts) are passed on unchanged.
 */
export function metadataError(error: unknown): unknown {
	if (!(error as { responseStatus?: string } | null)?.responseStatus) {
		return error;
	}
	const [kind, detail, value] = responseCode(error);
	if (kind === "METADATA") {
		switch (detail) {
			case "TOOMANY":
				return new ImapExtensionError(
					"The server holds the most annotations it allows on this folder; remove some first",
					409,
				);
			case "MAXSIZE":
				return new ImapExtensionError(
					value
						? `The value is too large: the server accepts at most ${value} bytes`
						: "The value is too large for the server",
					413,
				);
			case "NOPRIVATE":
				return new ImapExtensionError(
					"The server does not store /private/ annotations",
					400,
				);
		}
	}
	if (kind === "NONEXISTENT") {
		return new ImapExtensionError("The folder does not exist", 404);
	}
	return new ImapExtensionError(
		`The server refused the annotation request: ${serverText(error)}`,
		400,
	);
}

export async function getMetadata(
	client: ImapFlow,
	path: string,
	names: string[],
	options: MetadataReadOptions = {},
): Promise<MetadataResult> {
	for (const name of names) assertEntryName(name);
	const modifiers: RawAttribute[] = [];
	if (options.maxSize !== undefined) {
		modifiers.push(atom("MAXSIZE"), atom(String(options.maxSize)));
	}
	if (options.depth && options.depth !== "0") {
		modifiers.push(atom("DEPTH"), atom(options.depth));
	}
	const entries: Record<string, string | null> = {};
	try {
		const tagged = await runRaw(
			client,
			"GETMETADATA",
			[
				...(modifiers.length > 0 ? [modifiers] : []),
				mailboxArg(client, path),
				names.map((name) => atom(name)),
			],
			{
				METADATA: (untagged) => {
					Object.assign(entries, parseMetadata(untagged));
				},
			},
		);
		const [kind, detail, size] = responseCode(tagged);
		return kind === "METADATA" && detail === "LONGENTRIES" && /^\d+$/.test(size)
			? { entries, longEntries: Number(size) }
			: { entries };
	} catch (error) {
		throw metadataError(error);
	}
}

/** Sets (string) or removes (null) entries. */
export async function setMetadata(
	client: ImapFlow,
	path: string,
	entries: Record<string, string | null>,
): Promise<void> {
	assertWritable(entries);
	const list: RawAttribute[] = [];
	for (const [name, value] of Object.entries(entries)) {
		list.push(
			atom(name),
			value === null ? null : { type: "LITERAL", value: Buffer.from(value) },
		);
	}
	try {
		await runRaw(client, "SETMETADATA", [mailboxArg(client, path), list]);
	} catch (error) {
		throw metadataError(error);
	}
}
