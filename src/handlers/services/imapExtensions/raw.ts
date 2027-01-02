import type { ImapFlow } from "imapflow";

/**
 * Raw IMAP commands for extensions imapflow has no command for (ACL,
 * METADATA, STATUS=SIZE, CREATE ... USE, PREVIEW, ESORT). They go through
 * imapflow's own request queue (exec), so they are serialised with every
 * other command on the connection.
 */

/** A command argument in imapflow's compiler format. null is sent as NIL. */
export type RawAttribute =
	| { type: "ATOM" | "STRING" | "SEQUENCE"; value: string }
	| { type: "LITERAL"; value: Buffer }
	| null
	| RawAttribute[];

/** A parsed token as imapflow's parser hands it over. */
export interface ParsedToken {
	type?: string;
	value?: unknown;
	section?: unknown[];
}

/** An untagged response: `* <command> <attributes...>`. */
export interface RawUntagged {
	command?: string;
	attributes?: unknown[];
}

type RawHandler = (untagged: RawUntagged) => Promise<void> | void;

/** The tagged completion of a command. */
export interface RawTagged {
	command?: string;
	attributes?: unknown[];
}

/** The undocumented parts of imapflow's connection these commands use. */
interface RawFlow {
	exec(
		command: string,
		attributes: RawAttribute[],
		options?: { untagged?: Record<string, RawHandler> },
	): Promise<{ response?: RawTagged; next?: () => void } | undefined>;
	preCheck?: false | (() => Promise<void>);
	autoidle?: () => void;
	idleStartTimer?: ReturnType<typeof setTimeout>;
	socket?: { destroyed?: boolean } | null;
	untaggedHandlers: Record<string, RawHandler | null | undefined>;
}

// imapflow's path helpers (modified UTF-7 unless UTF8=ACCEPT is enabled,
// INBOX case, personal namespace prefix). Not typed.
const imapflowTools = require("imapflow/lib/tools.js") as {
	encodePath(connection: ImapFlow, path: string): string;
	normalizePath(connection: ImapFlow, path: string): string;
};

const flowOf = (client: ImapFlow) => client as unknown as RawFlow;

/**
 * Run one command and return its tagged OK. Leaves IDLE first, as imapflow's
 * own commands do, and lets IDLE resume afterwards. A NO or BAD rejects with
 * imapflow's error (responseText, responseStatus, response).
 */
export async function runRaw(
	client: ImapFlow,
	command: string,
	attributes: RawAttribute[],
	untagged: Record<string, RawHandler> = {},
): Promise<RawTagged | undefined> {
	const flow = flowOf(client);
	// The same steps as imapflow's own run(): no command on a closed socket,
	// and no IDLE starting while this command is in flight.
	if (!flow.socket || flow.socket.destroyed) {
		throw Object.assign(new Error("Connection not available"), {
			code: "NoConnection",
		});
	}
	clearTimeout(flow.idleStartTimer);
	if (typeof flow.preCheck === "function") {
		await flow.preCheck();
	}
	try {
		const result = await flow.exec(command, attributes, { untagged });
		result?.next?.();
		return result?.response;
	} finally {
		flow.autoidle?.();
	}
}

/** The connection-wide handler for an untagged response type, if any. */
export function globalUntaggedHandler(
	client: ImapFlow,
	command: string,
): RawHandler | undefined {
	return flowOf(client).untaggedHandlers[command] ?? undefined;
}

/**
 * A mailbox name argument, encoded exactly as imapflow encodes its own
 * (normalised, modified UTF-7 where needed) and always quoted. An empty name
 * (server-level METADATA) is sent as "".
 */
export function mailboxArg(client: ImapFlow, path: string): RawAttribute {
	if (path === "") return { type: "STRING", value: "" };
	const normalized = imapflowTools.normalizePath(client, path);
	return {
		type: "STRING",
		value: imapflowTools.encodePath(client, normalized),
	};
}

export const atom = (value: string): RawAttribute => ({ type: "ATOM", value });

/** Text of an atom, string or literal token; null for NIL or a list. */
export function tokenText(node: unknown): string | null {
	if (!node || typeof node !== "object" || Array.isArray(node)) return null;
	const { value } = node as ParsedToken;
	if (typeof value === "string") return value;
	if (Buffer.isBuffer(value)) return value.toString("utf8");
	return null;
}

/** A number token, or null when the token is not a whole number. */
export function tokenNumber(node: unknown): number | null {
	const text = tokenText(node);
	return text !== null && /^\d+$/.test(text) ? Number(text) : null;
}

/**
 * The response code of a tagged response or of a command error, as upper
 * case words: `NO [METADATA MAXSIZE 1024]` gives ["METADATA", "MAXSIZE", "1024"].
 */
export function responseCode(source: unknown): string[] {
	const response =
		(source as { response?: unknown } | null)?.response ?? source;
	const first = (response as RawTagged | null)?.attributes?.[0] as
		| ParsedToken
		| undefined;
	if (!Array.isArray(first?.section)) return [];
	return first.section
		.map((entry) => tokenText(entry))
		.filter((entry): entry is string => entry !== null)
		.map((entry) => entry.toUpperCase());
}

/** The server's text of a failed command, when there is one. */
export function serverText(error: unknown): string {
	const { responseText, message } = (error ?? {}) as {
		responseText?: string;
		message?: string;
	};
	return responseText || message || String(error);
}
