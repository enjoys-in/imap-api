import type { SearchObject } from "imapflow";

export interface ParsedSearchQuery {
	imapQuery: SearchObject;
	hasAttachment?: boolean;
	fileName?: string;
	rawTerms: string[];
}

const UNFINISHED_OPERATOR =
	/\b(?:from|domain|to|cc|bcc|subject|body|has|is|file|attachment|since|before|on):"?(?=\s|$)/gi;

/**
 * Parses user search query string into IMAP SearchObject and metadata filters.
 * Supports syntax:
 *   - from:alice or from:"Alice Smith" or from:alice@example.com
 *   - to:bob or to:bob@example.com
 *   - subject:meeting or subject:"quarterly report"
 *   - body:"invoice details"
 *   - has:attachment or has:file
 *   - file:pdf or file:contract.docx
 *   - domain:example.com (sender domain)
 *   - is:unread or is:read or is:seen
 *   - is:flagged or is:starred
 *   - since:2026-01-01, before:2026-12-31 or on:2026-06-01 (invalid dates are ignored)
 *   - free text keywords (e.g. "urgent proposal review") matched via IMAP TEXT
 */
export function parseSearchQueryString(rawQuery: string): ParsedSearchQuery {
	const query = rawQuery.trim();
	if (!query) {
		return { imapQuery: { all: true }, rawTerms: [] };
	}

	const imapQuery: SearchObject = {};
	let hasAttachment: boolean | undefined = undefined;
	let fileName: string | undefined = undefined;

	// Pattern to match key:value or key:"quoted value"
	const operatorRegex =
		/\b(from|domain|to|cc|bcc|subject|body|has|is|file|attachment|since|before|on):(?:"([^"]+)"|([^\s"]\S*))/gi;

	const terms: string[] = [];
	let remaining = query;

	for (
		let match = operatorRegex.exec(query);
		match !== null;
		match = operatorRegex.exec(query)
	) {
		const key = match[1].toLowerCase();
		const val = match[2] !== undefined ? match[2] : match[3];

		switch (key) {
			case "from":
				imapQuery.from = val;
				break;
			case "domain":
				imapQuery.from = val.replace(/^@/, "");
				break;
			case "to":
				imapQuery.to = val;
				break;
			case "cc":
				imapQuery.cc = val;
				break;
			case "bcc":
				imapQuery.bcc = val;
				break;
			case "subject":
				imapQuery.subject = val;
				break;
			case "body":
				imapQuery.body = val;
				break;
			case "has":
				if (
					val.toLowerCase() === "attachment" ||
					val.toLowerCase() === "file"
				) {
					hasAttachment = true;
				}
				break;
			case "file":
			case "attachment":
				hasAttachment = true;
				fileName = val.toLowerCase();
				break;
			case "is":
				if (val.toLowerCase() === "unread") {
					imapQuery.seen = false;
				} else if (
					val.toLowerCase() === "read" ||
					val.toLowerCase() === "seen"
				) {
					imapQuery.seen = true;
				} else if (
					val.toLowerCase() === "flagged" ||
					val.toLowerCase() === "starred"
				) {
					imapQuery.flagged = true;
				}
				break;
			case "since":
			case "before":
			case "on": {
				// new Date("garbage") does not throw; it yields an Invalid Date that
				// makes imapflow throw or the server answer BAD. Ignore such terms.
				const date = new Date(val);
				if (!Number.isNaN(date.getTime())) {
					imapQuery[key as "since" | "before" | "on"] = date;
				}
				break;
			}
		}

		// Remove the matched operator from remaining text
		remaining = remaining.replace(match[0], " ");
	}

	const freeTerms = remaining
		.replace(UNFINISHED_OPERATOR, " ")
		.split(/\s+/)
		.map((t) => t.trim())
		.filter((t) => t.length > 0);

	if (freeTerms.length > 0) {
		const textQuery = freeTerms.join(" ");
		// If subject was not explicitly specified, search IMAP TEXT (searches subject, headers, and body)
		if (!imapQuery.subject && !imapQuery.body) {
			imapQuery.text = textQuery;
		} else if (!imapQuery.text) {
			imapQuery.text = textQuery;
		}
		terms.push(...freeTerms);
	}

	if (Object.keys(imapQuery).length === 0) {
		if (hasAttachment || !query.replace(UNFINISHED_OPERATOR, " ").trim()) {
			imapQuery.all = true;
		} else {
			imapQuery.text = query;
		}
	}

	return {
		imapQuery,
		hasAttachment,
		fileName,
		rawTerms: terms,
	};
}
