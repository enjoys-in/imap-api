import { responseCode, serverText } from "./raw";

/**
 * A request the server refused (or that we refuse before sending) for a
 * reason the client can act on; `status` is the HTTP status to answer with.
 */
export class ImapExtensionError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "ImapExtensionError";
	}
}

/**
 * Turns a server refusal (NO or BAD) into an ImapExtensionError with a status
 * the client can act on: 404 for a missing folder, 403 for missing rights,
 * otherwise 400 with the server's own text. Failures that are not a server
 * answer (connection lost, timeouts) are passed on unchanged.
 */
export function refusalError(error: unknown, what: string): unknown {
	if (!(error as { responseStatus?: string } | null)?.responseStatus) {
		return error;
	}
	const [kind] = responseCode(error);
	const text = serverText(error);
	if (kind === "NONEXISTENT" || /no such mailbox/i.test(text)) {
		return new ImapExtensionError("The folder does not exist", 404);
	}
	if (kind === "NOPERM") {
		return new ImapExtensionError(
			`You do not have the rights for ${what} on this folder`,
			403,
		);
	}
	return new ImapExtensionError(`The server refused ${what}: ${text}`, 400);
}
