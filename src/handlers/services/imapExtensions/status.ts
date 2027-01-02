import type { ImapFlow } from "imapflow";
import { type RawUntagged, atom, mailboxArg, runRaw, tokenText } from "./raw";

/**
 * STATUS with the SIZE item (RFC 8438, capability STATUS=SIZE): the same
 * counters imapflow's status() reads, plus the folder's total size in bytes,
 * in one command.
 */

export type StatusItem =
	| "messages"
	| "recent"
	| "unseen"
	| "uidNext"
	| "uidValidity"
	| "highestModseq";

/** The fields imapflow's status() returns, plus `size`. */
export interface SizedStatus {
	path: string;
	messages?: number;
	recent?: number;
	unseen?: number;
	uidNext?: number;
	uidValidity?: bigint;
	highestModseq?: bigint;
	/** Total size of the folder's messages in bytes. */
	size?: number;
}

const ITEM_NAMES: Record<StatusItem, string> = {
	messages: "MESSAGES",
	recent: "RECENT",
	unseen: "UNSEEN",
	uidNext: "UIDNEXT",
	uidValidity: "UIDVALIDITY",
	highestModseq: "HIGHESTMODSEQ",
};

/** `* STATUS <mailbox> (<item> <value> ...)` → values into `into`. */
export function parseSizedStatus(untagged: RawUntagged, into: SizedStatus) {
	const list = untagged.attributes?.[1];
	if (!Array.isArray(list)) return;
	for (let i = 0; i + 1 < list.length; i += 2) {
		const key = tokenText(list[i])?.toUpperCase();
		const value = tokenText(list[i + 1]);
		if (!key || value === null || !/^\d+$/.test(value)) continue;
		switch (key) {
			case "MESSAGES":
				into.messages = Number(value);
				break;
			case "RECENT":
				into.recent = Number(value);
				break;
			case "UNSEEN":
				into.unseen = Number(value);
				break;
			case "UIDNEXT":
				into.uidNext = Number(value);
				break;
			case "UIDVALIDITY":
				into.uidValidity = BigInt(value);
				break;
			case "HIGHESTMODSEQ":
				into.highestModseq = BigInt(value);
				break;
			case "SIZE":
				into.size = Number(value);
				break;
		}
	}
}

/**
 * STATUS <mailbox> (<items> SIZE). Only call it when STATUS=SIZE is
 * advertised; HIGHESTMODSEQ is asked for only with CONDSTORE.
 */
export async function statusWithSize(
	client: ImapFlow,
	path: string,
	items: StatusItem[],
): Promise<SizedStatus> {
	const result: SizedStatus = { path };
	const wanted = items
		.filter(
			(item) =>
				item !== "highestModseq" || client.capabilities.has("CONDSTORE"),
		)
		.map((item) => atom(ITEM_NAMES[item]));
	await runRaw(
		client,
		"STATUS",
		[mailboxArg(client, path), [...wanted, atom("SIZE")]],
		{
			STATUS: (untagged) => parseSizedStatus(untagged, result),
		},
	);
	return result;
}
