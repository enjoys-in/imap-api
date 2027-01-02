import { isIP } from "node:net";

/**
 * Link previews (Open Graph) for links written in compose. Pure helpers: which
 * URLs and addresses may be fetched, and reading the preview from a page's HTML.
 */

export interface LinkPreview {
	url: string;
	title: string | null;
	description: string | null;
	image: string | null;
	siteName: string | null;
}

/** An http(s) URL on a public host name or address, or null. */
export function readPreviewUrl(value: unknown): URL | null {
	if (typeof value !== "string" || value.length > 2048) return null;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username || url.password) return null;
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (!host || host === "localhost" || host.endsWith(".localhost")) return null;
	if (host.endsWith(".local") || host.endsWith(".internal")) return null;
	if (isIP(host) && !isPublicAddress(host)) return null;
	if (url.port && !["80", "443", "8080", "8443"].includes(url.port))
		return null;
	return url;
}

function ipv4Parts(address: string): number[] | null {
	const parts = address.split(".").map(Number);
	return parts.length === 4 &&
		parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 255)
		? parts
		: null;
}

/**
 * Whether an address is on the public internet: not loopback, private,
 * link-local, carrier-grade NAT, multicast, reserved or documentation space.
 */
export function isPublicAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) {
		const p = ipv4Parts(address);
		if (!p) return false;
		const [a, b] = p;
		if (a === 0 || a === 10 || a === 127) return false;
		if (a === 100 && b >= 64 && b <= 127) return false;
		if (a === 169 && b === 254) return false;
		if (a === 172 && b >= 16 && b <= 31) return false;
		if (a === 192 && b === 168) return false;
		if (a === 192 && b === 0) return false;
		if (a === 198 && (b === 18 || b === 19)) return false;
		if (a === 198 && b === 51 && p[2] === 100) return false;
		if (a === 203 && b === 0 && p[2] === 113) return false;
		if (a >= 224) return false;
		return true;
	}
	if (family === 6) {
		const lower = address.toLowerCase();
		const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
		if (mapped) return isPublicAddress(mapped[1]);
		if (lower === "::" || lower === "::1") return false;
		if (/^f[cd]/.test(lower)) return false; // unique local
		if (/^fe[89ab]/.test(lower)) return false; // link-local
		if (lower.startsWith("ff")) return false; // multicast
		if (lower.startsWith("2001:db8")) return false; // documentation
		if (lower.startsWith("64:ff9b")) return false; // NAT64
		return true;
	}
	return false;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

function decodeEntities(text: string): string {
	return text.replace(
		/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
		(whole, code: string) => {
			if (code[0] === "#") {
				const n =
					code[1] === "x" || code[1] === "X"
						? Number.parseInt(code.slice(2), 16)
						: Number.parseInt(code.slice(1), 10);
				return Number.isFinite(n) && n > 0 && n < 0x110000
					? String.fromCodePoint(n)
					: whole;
			}
			return ENTITIES[code.toLowerCase()] ?? whole;
		},
	);
}

const clean = (value: string | undefined, max: number): string | null => {
	if (!value) return null;
	const text = decodeEntities(value).replace(/\s+/g, " ").trim();
	return text ? text.slice(0, max) : null;
};

function attributesOf(tag: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const re = /([a-zA-Z:_-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
	let match: RegExpExecArray | null = re.exec(tag);
	while (match) {
		attrs[match[1].toLowerCase()] = match[3] ?? match[4] ?? match[5] ?? "";
		match = re.exec(tag);
	}
	return attrs;
}

/** The Open Graph / Twitter card / <title> preview of a page, from its HTML head. */
export function parsePreview(html: string, pageUrl: URL): LinkPreview {
	const head = html.slice(0, 200_000);
	const meta = new Map<string, string>();
	for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
		const attrs = attributesOf(tag);
		const key = (attrs.property || attrs.name || "").toLowerCase();
		if (key && attrs.content !== undefined && !meta.has(key))
			meta.set(key, attrs.content);
	}
	const titleTag = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];

	const rawImage =
		meta.get("og:image") ||
		meta.get("og:image:url") ||
		meta.get("twitter:image");
	let image: string | null = null;
	if (rawImage) {
		try {
			const resolved = new URL(decodeEntities(rawImage.trim()), pageUrl);
			if (resolved.protocol === "https:" || resolved.protocol === "http:")
				image = resolved.href;
		} catch {
			image = null;
		}
	}

	return {
		url: pageUrl.href,
		title: clean(
			meta.get("og:title") || meta.get("twitter:title") || titleTag,
			200,
		),
		description: clean(
			meta.get("og:description") ||
				meta.get("twitter:description") ||
				meta.get("description"),
			300,
		),
		image,
		siteName: clean(meta.get("og:site_name"), 80),
	};
}
