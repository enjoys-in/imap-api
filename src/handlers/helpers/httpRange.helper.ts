import type { Request, Response } from "express";

/** An inclusive byte range, as in `Range: bytes=start-end`. */
export interface ByteRange {
	start: number;
	end: number;
}

/**
 * The outcome of reading a `Range` header against a body of `size` bytes
 * (`undefined` when the size is not known yet):
 * - `full`: no usable range; send the whole body with 200.
 * - `partial`: send `range` with 206.
 * - `unsatisfiable`: the range starts past the end; answer 416.
 */
export type RangeDecision =
	| { kind: "full" }
	| { kind: "partial"; range: ByteRange }
	| { kind: "unsatisfiable" };

const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/i;

/**
 * Parses a single-range `Range` header (RFC 9110 §14.1.2). Multiple ranges,
 * other units and malformed values are ignored (the full body is sent),
 * which the RFC allows. Without a known size only ranges with an explicit end
 * can be answered; `bytes=N-` and suffix ranges then fall back to `full`.
 */
export function parseRange(
	header: string | undefined,
	size: number | undefined,
): RangeDecision {
	if (!header) return { kind: "full" };
	const match = SINGLE_RANGE.exec(header.trim());
	if (!match) return { kind: "full" };
	const [, first, last] = match;
	if (first === "" && last === "") return { kind: "full" };

	if (first === "") {
		// Suffix range: the last N bytes.
		const suffix = Number(last);
		if (size === undefined) return { kind: "full" };
		if (suffix === 0 || size === 0) return { kind: "unsatisfiable" };
		return {
			kind: "partial",
			range: { start: Math.max(0, size - suffix), end: size - 1 },
		};
	}

	const start = Number(first);
	let end = last === "" ? undefined : Number(last);
	if (end !== undefined && end < start) return { kind: "full" };
	if (size !== undefined) {
		if (start >= size) return { kind: "unsatisfiable" };
		end = Math.min(end ?? size - 1, size - 1);
	}
	// `bytes=N-` with an unknown size: no end to put in Content-Range.
	if (end === undefined) return { kind: "full" };
	return { kind: "partial", range: { start, end } };
}

/**
 * `?limit=N` is a query-string alias for `Range: bytes=0-(N-1)`, for callers
 * that cannot set headers (links, `<iframe src>`). A Range header wins.
 */
export function rangeFromRequest(
	req: Request,
	size: number | undefined,
): RangeDecision {
	const header = req.headers.range;
	if (header) return parseRange(header, size);
	const limit = Number(req.query?.limit);
	if (Number.isInteger(limit) && limit > 0) {
		return parseRange(`bytes=0-${limit - 1}`, size);
	}
	return { kind: "full" };
}

/**
 * Writes the status line and length headers for a decision. Returns the range
 * to send (the whole body for 200), or `null` once a 416 has been sent.
 */
export function applyRangeHeaders(
	res: Response,
	decision: RangeDecision,
	size: number | undefined,
): ByteRange | null {
	res.setHeader("Accept-Ranges", "bytes");
	// The web app is on another origin: let it read the total from Content-Range.
	res.setHeader(
		"Access-Control-Expose-Headers",
		"Content-Range, Content-Length, Content-Disposition, Accept-Ranges",
	);
	if (decision.kind === "unsatisfiable") {
		res.status(416);
		if (size !== undefined) res.setHeader("Content-Range", `bytes */${size}`);
		res.end();
		return null;
	}
	if (decision.kind === "partial") {
		const { start, end } = decision.range;
		res.status(206);
		res.setHeader(
			"Content-Range",
			`bytes ${start}-${end}/${size === undefined ? "*" : size}`,
		);
		res.setHeader("Content-Length", String(end - start + 1));
		return decision.range;
	}
	res.status(200);
	if (size !== undefined) {
		res.setHeader("Content-Length", String(size));
		return { start: 0, end: size - 1 };
	}
	return { start: 0, end: Number.POSITIVE_INFINITY };
}

/**
 * Resolves once `res` can take more data (after `drain`), or rejects when
 * the client has gone away. Use after `res.write()` returned false.
 */
export function waitForDrain(res: Response): Promise<void> {
	return new Promise((resolve, reject) => {
		const done = (error?: Error) => {
			res.off("drain", onDrain);
			res.off("close", onClose);
			if (error) reject(error);
			else resolve();
		};
		const onDrain = () => done();
		const onClose = () => done(new Error("The client closed the connection"));
		res.on("drain", onDrain);
		res.on("close", onClose);
	});
}
