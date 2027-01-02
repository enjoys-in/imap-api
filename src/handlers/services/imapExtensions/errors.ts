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
