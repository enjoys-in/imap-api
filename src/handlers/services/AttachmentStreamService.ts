import type { Readable } from "node:stream";
import type { Request, Response } from "express";
import type { ImapFlow, MessageStructureObject } from "imapflow";
import { contentDispositionAttachment } from "../helpers/attachment.helper";
import {
	applyRangeHeaders,
	parseRange,
	waitForDrain,
} from "../helpers/httpRange.helper";

/**
 * Streams one decoded MIME part (an attachment) to an HTTP response, with
 * single-range support so `<video>`/`<audio>` can seek.
 *
 * Cost of a range: IMAP can only address the *encoded* bytes of a part, and
 * almost every attachment is base64, so a decoded offset cannot be mapped to
 * a server offset. A range is therefore served by decoding the part from its
 * start and discarding the first `start` bytes; the download stops right
 * after `end`. Seeking near the end of a large file reads nearly the whole
 * part from the server once per seek.
 *
 * Total size: for 7bit/8bit/binary parts that are not text the decoded size
 * equals the BODYSTRUCTURE size, so it is known up front. For base64 and
 * quoted-printable it is learned the first time the part is streamed to the
 * end, and kept in a small per-process cache; until then `bytes=N-` ranges
 * are answered with the whole part (200), which the RFC permits.
 */

const SIZE_CACHE_LIMIT = 1000;
const decodedSizes = new Map<string, number>();

function rememberSize(key: string, size: number) {
	decodedSizes.delete(key);
	decodedSizes.set(key, size);
	if (decodedSizes.size > SIZE_CACHE_LIMIT) {
		const oldest = decodedSizes.keys().next().value;
		if (oldest !== undefined) decodedSizes.delete(oldest);
	}
}

const IDENTITY_ENCODINGS = new Set(["", "7bit", "8bit", "binary"]);

function findPart(
	node: MessageStructureObject | undefined,
	part: string,
): MessageStructureObject | undefined {
	if (!node) return undefined;
	if (node.part === part) return node;
	if (part === "1" && !node.childNodes && !node.part) return node;
	for (const child of node.childNodes ?? []) {
		const found = findPart(child, part);
		if (found) return found;
	}
	return undefined;
}

/** Headers set before streaming; dropped again if the request fails first. */
const STREAM_HEADERS = [
	"Content-Type",
	"Content-Disposition",
	"Content-Length",
	"Content-Range",
	"Content-Security-Policy",
	"Accept-Ranges",
];

export interface AttachmentTarget {
	client: ImapFlow;
	/** Mailbox path. */
	path: string;
	uid: string;
	part: string;
	/** Identifies the account, so cached sizes never cross mailboxes. */
	account: string;
}

export async function streamAttachment(
	req: Request,
	res: Response,
	{ client, path, uid, part, account }: AttachmentTarget,
): Promise<void> {
	const lock = await client.getMailboxLock(path, {});
	let content: Readable | undefined;
	const stop = () => content?.destroy();
	res.on("close", stop);
	try {
		const uidValidity = client.mailbox ? client.mailbox.uidValidity : "";
		const message = await client.fetchOne(
			uid,
			{ uid: true, bodyStructure: true },
			{ uid: true },
		);
		if (!message) throw new Error(`Message ${uid} was not found in ${path}`);
		const node = findPart(message.bodyStructure, part);
		if (!node) throw new Error(`Attachment part ${part} was not found`);

		const cacheKey = `${account}|${path}|${uidValidity}|${uid}|${part}`;
		const encoding = (node.encoding ?? "").toLowerCase();
		const isText = (node.type ?? "").toLowerCase().startsWith("text/");
		const size =
			IDENTITY_ENCODINGS.has(encoding) && !isText && node.size !== undefined
				? node.size
				: decodedSizes.get(cacheKey);

		const decision = parseRange(req.headers.range, size);
		const wanted = decision.kind === "partial" ? decision.range : undefined;
		const download = await client.download(uid, part, {
			uid: true,
			...(wanted ? { maxBytes: wanted.end + 1 } : {}),
		});
		content = download.content;
		if (!content) throw new Error(`Attachment part ${part} was not found`);
		if (res.destroyed) return;

		const meta = download.meta;
		res.setHeader(
			"Content-Type",
			meta.contentType || "application/octet-stream",
		);
		res.setHeader(
			"Content-Disposition",
			contentDispositionAttachment(meta.filename || `attachment-${part}`),
		);
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
		res.setHeader("Cache-Control", "private, no-store");
		const range = applyRangeHeaders(res, decision, size);
		if (!range) return;

		let position = 0;
		for await (const piece of content as AsyncIterable<Buffer>) {
			const from = Math.max(0, range.start - position);
			const to = Math.min(piece.length, range.end - position + 1);
			position += piece.length;
			if (to > from) {
				const slice =
					from === 0 && to === piece.length ? piece : piece.subarray(from, to);
				if (!res.write(slice)) await waitForDrain(res);
			}
			if (position > range.end) break;
		}
		if (res.destroyed) return;

		const complete = !wanted && position <= range.end;
		if (complete) rememberSize(cacheKey, position);
		const expected = Number.isFinite(range.end)
			? Math.min(range.end + 1, size ?? range.end + 1)
			: position;
		if (position < expected) {
			// Fewer decoded bytes than promised: cut the connection so the
			// client sees a truncated, not a complete, file.
			res.destroy();
			return;
		}
		res.end();
	} catch (error) {
		if (!res.headersSent) {
			for (const name of STREAM_HEADERS) res.removeHeader(name);
		}
		throw error;
	} finally {
		res.off("close", stop);
		content?.destroy();
		lock.release();
	}
}
