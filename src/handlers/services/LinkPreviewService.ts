import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import type { Request, Response } from "express";
import {
	type LinkPreview,
	isPublicAddress,
	parsePreview,
	readPreviewUrl,
} from "../helpers/linkPreview.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 500;

/**
 * Resolves like dns.lookup but refuses any name that points at a private,
 * loopback or other non-public address. Used as the socket's own lookup, so
 * the checked address is the one connected to (no DNS rebinding between a
 * check and the request).
 */
const publicLookup: LookupFunction = (hostname, options, callback) => {
	lookup(hostname, { ...options, all: true }, (error, addresses) => {
		if (error) return callback(error, "", 0);
		const list = addresses as unknown as { address: string; family: number }[];
		const allowed = list.filter((entry) => isPublicAddress(entry.address));
		if (allowed.length === 0 || allowed.length !== list.length) {
			return callback(
				Object.assign(new Error(`${hostname} is not a public address`), {
					code: "EPRIVATE",
				}),
				"",
				0,
			);
		}
		if ((options as { all?: boolean }).all) {
			return (callback as unknown as (e: null, a: typeof allowed) => void)(
				null,
				allowed,
			);
		}
		return callback(null, allowed[0].address, allowed[0].family);
	});
};

interface Fetched {
	url: URL;
	html: string;
}

/** One GET; follows up to MAX_REDIRECTS, each hop checked again. */
function fetchPage(url: URL, redirects = 0): Promise<Fetched> {
	return new Promise((resolve, reject) => {
		const client = url.protocol === "https:" ? https : http;
		const req = client.get(
			url,
			{
				lookup: publicLookup,
				timeout: TIMEOUT_MS,
				headers: {
					"User-Agent": "AirSendLinkPreview/1.0 (+https://airsend.in)",
					Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
					"Accept-Language": "en",
				},
			},
			(res) => {
				const status = res.statusCode ?? 0;
				if (status >= 300 && status < 400 && res.headers.location) {
					res.resume();
					if (redirects >= MAX_REDIRECTS)
						return reject(new Error("Too many redirects"));
					let next: URL | null = null;
					try {
						next = readPreviewUrl(new URL(res.headers.location, url).href);
					} catch {
						next = null;
					}
					if (!next)
						return reject(
							new Error("Redirect to a URL that can't be previewed"),
						);
					return fetchPage(next, redirects + 1).then(resolve, reject);
				}
				if (status < 200 || status >= 300) {
					res.resume();
					return reject(new Error(`The page answered ${status}`));
				}
				const type = String(res.headers["content-type"] || "");
				if (!/text\/html|application\/xhtml/i.test(type)) {
					res.resume();
					return reject(new Error("Not a web page"));
				}
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					chunks.push(chunk);
					// The head is all that's needed; stop reading big pages.
					if (size >= MAX_BYTES) res.destroy();
				});
				const finish = () =>
					resolve({ url, html: Buffer.concat(chunks).toString("utf8") });
				res.on("end", finish);
				res.on("close", finish);
				res.on("error", reject);
			},
		);
		req.on("timeout", () => req.destroy(new Error("The page took too long")));
		req.on("error", reject);
	});
}

const cache = new Map<string, { at: number; preview: LinkPreview | null }>();

function remember(key: string, preview: LinkPreview | null): void {
	if (cache.size >= CACHE_MAX) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, { at: Date.now(), preview });
}

export class LinkPreviewService {
	/**
	 * GET /link-preview?url=…: the Open Graph card of a public web page, for the
	 * hover card on links in compose. Null `result` when the page has none or
	 * can't be read. Only public http(s) hosts; results cached for an hour.
	 */
	async preview(req: Request, res: Response) {
		try {
			if (!req.user?.email) throw new Error("Login required");
			const url = readPreviewUrl(req.query?.url);
			if (!url) throw new Error("This link can't be previewed");
			const key = url.href;
			const hit = cache.get(key);
			if (hit && Date.now() - hit.at < CACHE_TTL_MS)
				return sendSuccess(res, hit.preview);

			let preview: LinkPreview | null = null;
			try {
				const page = await fetchPage(url);
				const parsed = parsePreview(page.html, page.url);
				preview =
					parsed.title || parsed.description || parsed.image ? parsed : null;
			} catch {
				preview = null;
			}
			remember(key, preview);
			return sendSuccess(res, preview);
		} catch (error) {
			return sendError(res, error, "Could not preview the link");
		}
	}
}

export const linkPreviewService = new LinkPreviewService();
