import type { ImapFlow } from "imapflow";
import {
	type RawUntagged,
	atom,
	globalUntaggedHandler,
	runRaw,
	tokenNumber,
	tokenText,
} from "./raw";

/**
 * PREVIEW (RFC 8970): the server's short plain-text preview of each message,
 * for a whole page in one `UID FETCH <uids> (UID PREVIEW)`.
 */

/** `* n FETCH (UID u PREVIEW "text")` → [uid, preview], or null without PREVIEW. */
export function parsePreview(
	untagged: RawUntagged,
): [number, string | null] | null {
	const list = untagged.attributes?.[1];
	if (!Array.isArray(list)) return null;
	let uid: number | null = null;
	let preview: string | null = null;
	let hasPreview = false;
	for (let i = 0; i + 1 < list.length; i += 2) {
		const key = tokenText(list[i])?.toUpperCase();
		if (key === "UID") uid = tokenNumber(list[i + 1]);
		if (key === "PREVIEW") {
			hasPreview = true;
			preview = tokenText(list[i + 1]);
		}
	}
	return uid !== null && hasPreview ? [uid, preview] : null;
}

/**
 * Previews of the given UIDs in the selected folder; call it while holding
 * that folder's lock. A message without a preview (NIL) is left out.
 */
export async function fetchPreviews(
	client: ImapFlow,
	uids: number[],
): Promise<Map<number, string>> {
	const previews = new Map<number, string>();
	if (uids.length === 0) return previews;
	// Unsolicited FETCH (flag changes by other clients) can arrive during the
	// command; hand those to imapflow's own handler as usual.
	const passOn = globalUntaggedHandler(client, "FETCH");
	await runRaw(
		client,
		"UID FETCH",
		[
			{ type: "SEQUENCE", value: uids.join(",") },
			[atom("UID"), atom("PREVIEW")],
		],
		{
			FETCH: async (untagged) => {
				const found = parsePreview(untagged);
				if (!found) {
					await passOn?.(untagged);
					return;
				}
				const [uid, preview] = found;
				if (preview) previews.set(uid, preview);
			},
		},
	);
	return previews;
}
