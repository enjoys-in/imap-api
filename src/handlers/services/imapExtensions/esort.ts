import type { RawAttribute, RawUntagged } from "./raw";
import { atom, tokenNumber, tokenText } from "./raw";

/**
 * ESORT (RFC 5267): `UID SORT RETURN (COUNT ALL) ...` answers with one
 * ESEARCH response carrying the count and every UID, in sort order, as a
 * compact sequence set instead of a long SORT list.
 */

/** The RETURN options ESORT adds in front of the sort program. */
export const ESORT_RETURN: RawAttribute[] = [
	atom("RETURN"),
	[atom("COUNT"), atom("ALL")],
];

export interface EsortResult {
	count: number | null;
	uids: number[];
}

/** Largest range expanded; a larger one means a malformed answer. */
const MAX_RANGE = 1_000_000;

/**
 * A sequence set in sort order. ESORT keeps the order of the set, so a
 * descending range ("9:7") stands for 9, 8, 7.
 */
export function expandOrderedSet(set: string): number[] {
	const uids: number[] = [];
	for (const part of set.split(",")) {
		const match = /^(\d+)(?::(\d+))?$/.exec(part.trim());
		if (!match) continue;
		const from = Number(match[1]);
		const to = match[2] === undefined ? from : Number(match[2]);
		if (Math.abs(to - from) > MAX_RANGE) continue;
		const step = to >= from ? 1 : -1;
		for (let uid = from; uid !== to + step; uid += step) uids.push(uid);
	}
	return uids;
}

/** `* ESEARCH (TAG "x") UID COUNT n ALL set` → count and UIDs. */
export function parseEsort(untagged: RawUntagged): EsortResult {
	const attributes = untagged.attributes ?? [];
	const result: EsortResult = { count: null, uids: [] };
	for (let i = 0; i < attributes.length; i++) {
		const key = tokenText(attributes[i])?.toUpperCase();
		if (key === "COUNT") {
			result.count = tokenNumber(attributes[i + 1]);
			i++;
		} else if (key === "ALL") {
			result.uids = expandOrderedSet(tokenText(attributes[i + 1]) ?? "");
			i++;
		}
	}
	return result;
}
