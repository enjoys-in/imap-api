import type { Request, Response } from "express";
import type { ImapFlow } from "imapflow";
import {
	applyRangeHeaders,
	rangeFromRequest,
	waitForDrain,
} from "../helpers/httpRange.helper";
import { requireIdentity, resolveMailbox } from "../helpers/mailbox.helper";
import { sendError } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";

/** Bytes asked of the server per partial FETCH (BODY.PEEK[]<start.length>). */
export const SOURCE_CHUNK_BYTES = 512 * 1024;

/** Headers set before streaming, dropped again if a JSON error is sent instead. */
const STREAM_HEADERS = [
	"Content-Type",
	"Content-Disposition",
	"Content-Length",
	"Content-Range",
	"Content-Security-Policy",
];

const notFound = (uid: string, mailbox: string) =>
	Object.assign(new Error(`Message ${uid} was not found in ${mailbox}`), {
		status: 404,
	});

/**
 * Runs `run` while holding the mailbox lock, released as soon as it returns.
 * The lock is taken per chunk, not for the whole transfer, so a long download
 * does not stall every other request on the same IMAP connection. Returns the
 * folder's UIDVALIDITY too, so a caller can notice the folder being rebuilt
 * between chunks (UIDs would then point at other messages).
 */
async function withLock<T>(
	client: ImapFlow,
	path: string,
	run: () => Promise<T>,
): Promise<{ value: T; uidValidity: bigint | undefined }> {
	const lock = await client.getMailboxLock(path, {});
	try {
		const uidValidity = client.mailbox ? client.mailbox.uidValidity : undefined;
		return { value: await run(), uidValidity };
	} finally {
		lock.release();
	}
}

export class MessageSourceService {
	/**
	 * GET /message-source?folder=<path>&uid=<n>: the message exactly as stored
	 * on the server (RFC 822), streamed as `message/rfc822` bytes with no size
	 * cap. Nothing is decoded or re-encoded, so 8-bit and non-UTF-8 messages
	 * arrive intact and the body is a valid .eml file.
	 *
	 * - `Range: bytes=a-b` (single range) or `?limit=N` answers 206 with only
	 *   those bytes; each chunk is a partial FETCH, so no byte outside the
	 *   range is read from the server.
	 * - `?download=1` sends `Content-Disposition: attachment`.
	 * - A client disconnect stops the transfer after the chunk in flight.
	 */
	async getSource(req: Request, res: Response) {
		let aborted = false;
		const onClose = () => {
			if (!res.writableFinished) aborted = true;
		};
		res.on("close", onClose);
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
			const client = imapService.getConnection();
			const first = await withLock(client, mailbox.path, () =>
				client.fetchOne(uid, { uid: true, size: true }, { uid: true }),
			);
			if (!first.value) throw notFound(uid, mailbox.path);
			const size = first.value.size;

			const download = String(req.query?.download ?? "") === "1";
			res.setHeader("Content-Type", "message/rfc822");
			res.setHeader(
				"Content-Disposition",
				`${download ? "attachment" : "inline"}; filename="message-${uid}.eml"`,
			);
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
			res.setHeader("Cache-Control", "private, no-store");
			const range = applyRangeHeaders(res, rangeFromRequest(req, size), size);
			if (!range) return;

			const total = range.end - range.start + 1;
			let offset = range.start;
			while (offset <= range.end && !aborted) {
				const want = Math.min(SOURCE_CHUNK_BYTES, range.end - offset + 1);
				const step = await withLock(client, mailbox.path, () =>
					client.fetchOne(
						uid,
						{ uid: true, source: { start: offset, maxLength: want } },
						{ uid: true },
					),
				);
				if (step.uidValidity !== first.uidValidity) {
					throw new Error(`The folder ${mailbox.path} was reset on the server`);
				}
				const chunk = step.value ? step.value.source : undefined;
				if (!chunk || chunk.length === 0) break;
				offset += chunk.length;
				if (!res.write(chunk)) await waitForDrain(res);
				// Size unknown (no RFC822.SIZE): a short chunk is the end.
				if (!Number.isFinite(total) && chunk.length < want) break;
			}
			if (aborted) return;
			if (Number.isFinite(total) && offset - range.start < total) {
				// The server sent fewer bytes than RFC822.SIZE promised: cut the
				// connection so the client sees a truncated, not a complete, file.
				res.destroy();
				return;
			}
			res.end();
		} catch (error) {
			if (res.headersSent) {
				res.destroy();
				return;
			}
			if (aborted) return;
			for (const name of STREAM_HEADERS) res.removeHeader(name);
			const status = (error as { status?: number }).status;
			return sendError(res, error, undefined, status);
		} finally {
			res.off("close", onClose);
		}
	}
}

export const messageSourceService = new MessageSourceService();
