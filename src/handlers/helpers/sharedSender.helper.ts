import { folderLeaf, isSharedNamespaceFlag } from "./folder.helper";

/**
 * Sending as a mailbox shared with the signed-in user (AirSend's shared
 * mailboxes, listed under "Shared/<address>/..."). The SMTP login is
 * "<shared address>*<member login>" with the member's own password; AirSend's
 * SMTP server lets it through only with the Send As role on the share.
 */

export const SHARED_LOGIN_SEPARATOR = "*";

const EMAIL = /^[^\s@*<>]+@[^\s@*<>]+$/;

const SENT_NAMES = ["sent", "sent items", "sent messages", "sent mail"];

type ListedBox = {
	path: string;
	delimiter?: string | null;
	specialUse?: string;
};

/** The shared address a send request asks for, or null for the user's own. */
export function readSharedFrom(
	value: unknown,
	userEmail: string,
): string | null {
	if (typeof value !== "string") return null;
	const address = value.trim().toLowerCase();
	if (!address || address === userEmail.trim().toLowerCase()) return null;
	if (!EMAIL.test(address)) throw new Error("The From address is not valid");
	return address;
}

/**
 * The shared mailbox `address` among the user's folders: its top folder
 * ("Shared/<address>") and its Sent folder, if it has one. Null when no
 * mailbox of that address is shared with the user.
 */
export function findSharedMailbox<T extends ListedBox>(
	boxes: T[],
	address: string,
): { root: string; sent?: T } | null {
	const shared = boxes.filter((box) => isSharedNamespaceFlag(box.specialUse));
	const wanted = address.toLowerCase();
	const root = shared.find(
		(box) => folderLeaf(box.path, box.delimiter).toLowerCase() === wanted,
	);
	if (!root) return null;
	const prefix = `${root.path}${root.delimiter || "/"}`;
	const sent = shared.find(
		(box) =>
			box.path.startsWith(prefix) &&
			!box.path.slice(prefix.length).includes(root.delimiter || "/") &&
			SENT_NAMES.includes(folderLeaf(box.path, box.delimiter).toLowerCase()),
	);
	return { root: root.path, sent };
}

/** The SMTP login that sends as a shared mailbox. */
export function sharedSmtpLogin(address: string, memberLogin: string): string {
	return `${address}${SHARED_LOGIN_SEPARATOR}${memberLogin.trim().toLowerCase()}`;
}
