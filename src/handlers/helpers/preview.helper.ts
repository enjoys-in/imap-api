import type { ImapService } from "../services/ImapService";

/**
 * Adds the server's `preview` text (RFC 8970 PREVIEW) to a page of listed
 * messages, with one fetch for the whole page. Messages are returned as they
 * are when the server lacks PREVIEW, refuses it or has no preview for one.
 * Previews are not stored: only pages read from the live server carry them.
 */
export async function attachPreviews<M extends { uid: number | string }>(
	imap: ImapService,
	path: string,
	emails: M[],
): Promise<(M & { preview?: string })[]> {
	if (emails.length === 0 || !imap.hasPreview()) return emails;
	const uids = emails
		.map((email) => Number(email.uid))
		.filter((uid) => Number.isInteger(uid) && uid > 0);
	const previews = await imap.fetchPreviews(path, uids);
	if (previews.size === 0) return emails;
	return emails.map((email) => {
		const preview = previews.get(Number(email.uid));
		return preview === undefined ? email : { ...email, preview };
	});
}
