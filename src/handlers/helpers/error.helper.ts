/** The fields of an imapflow / Node network error that the summary reads. */
interface ImapErrorLike {
	errors?: unknown;
	message?: string;
	code?: string;
	name?: string;
	address?: string;
	port?: number;
	responseText?: string;
}

/** The error's message, or the value itself when it has none. */
export function errorText(error: unknown): string {
	const message = (error as { message?: unknown } | null | undefined)?.message;
	return String(message || error);
}

export function formatImapError(input: unknown): string {
	if (!input) return "Unknown error";
	if (typeof input === "string") return input;

	const err = input as ImapErrorLike;
	const parts: string[] = [];
	const nested: ImapErrorLike[] = Array.isArray(err.errors) ? err.errors : [];

	if (nested.length > 0) {
		const targetsByCode = new Map<string, string[]>();
		for (const e of nested) {
			const code = e?.code || e?.name || "ERROR";
			const target = e?.address
				? `${e.address}${e.port ? `:${e.port}` : ""}`
				: e?.message || "unknown";
			targetsByCode.set(code, [...(targetsByCode.get(code) ?? []), target]);
		}
		parts.push(
			[...targetsByCode]
				.map(([code, targets]) => `${code} ${targets.join(", ")}`)
				.join("; "),
		);
	} else if (err.message) {
		parts.push(err.message);
	}

	const summary = parts.join(" ");
	if (err.code && !summary.includes(String(err.code))) {
		parts.push(`code: ${err.code}`);
	}
	if (err.responseText && !summary.includes(String(err.responseText))) {
		parts.push(`server: ${err.responseText}`);
	}

	return parts.length > 0 ? parts.join(" | ") : err.name || String(err);
}
