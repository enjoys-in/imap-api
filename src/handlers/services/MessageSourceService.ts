import type { Request, Response } from "express";
import { requireIdentity, resolveMailbox } from "../helpers/mailbox.helper";
import { sendError } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";

/** Larger messages are refused rather than buffered. */
export const MAX_SOURCE_BYTES = 25 * 1024 * 1024;

export class MessageSourceService {
	/**
	 * GET /message-source?folder=<path>&uid=<n>: the message exactly as stored
	 * on the server (RFC 822), sent as `message/rfc822` bytes. Nothing is
	 * decoded or re-encoded, so 8-bit and non-UTF-8 messages arrive intact and
	 * the body is a valid .eml file.
	 */
	async getSource(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const mailbox = await resolveMailbox(
				connectionId,
				req.query?.folder ?? req.query?.folderId,
			);
			const uid = String(req.params?.uid ?? req.query?.uid ?? "").replace(
				/^msg-/,
				"",
			);
			if (!/^\d+$/.test(uid)) throw new Error("A numeric uid is required");

			const imapService = await getAuthenticatedImapService(
				email,
				connectionId,
			);
			const source = await imapService.fetchMessageSource(
				mailbox.path,
				uid,
				MAX_SOURCE_BYTES,
			);
			res.status(200);
			res.setHeader("Content-Type", "message/rfc822");
			res.setHeader("Content-Length", String(source.length));
			res.setHeader(
				"Content-Disposition",
				`inline; filename="message-${uid}.eml"`,
			);
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
			res.setHeader("Cache-Control", "private, no-store");
			res.end(source);
		} catch (error) {
			const status = (error as { status?: number }).status;
			return sendError(res, error, undefined, status);
		}
	}
}

export const messageSourceService = new MessageSourceService();
