import type { Request, Response } from "express";
import { composeMessage } from "../helpers/compose.helper";
import { cleanBigIntJson } from "../helpers/email.helper";
import { findDraftsFolder } from "../helpers/folder.helper";
import { requireIdentity, settleMutation } from "../helpers/mailbox.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import type { ImapService } from "./ImapService";
import imapBaseService from "./imapBaseService";

const DRAFT_FLAGS = ["\\Draft", "\\Seen"];

async function draftsPath(imap: ImapService): Promise<string> {
	const drafts = findDraftsFolder(await imap.listMailboxes());
	if (!drafts) {
		throw new Error("This account has no Drafts folder");
	}
	return drafts.path;
}

function draftUidParam(req: Request): number {
	const uid = Number(String(req.params?.uid ?? "").replace(/^msg-/, ""));
	if (!Number.isInteger(uid) || uid <= 0) {
		throw new Error("A numeric draft uid is required");
	}
	return uid;
}

/**
 * Drafts are plain messages in the SPECIAL-USE \Drafts folder, flagged
 * \Draft. IMAP cannot edit a stored message, so saving a new version appends
 * it and removes the previous one.
 */
export class ImapDraftService {
	/** POST /drafts: compose the body (same fields as send-email) and file it in Drafts. */
	async saveDraft(req: Request, res: Response) {
		try {
			return sendSuccess(res, await this.store(req, null), "Draft saved");
		} catch (error) {
			return sendError(res, error, "Failed to save draft");
		}
	}

	/** PUT /drafts/:uid: save a new version and remove the old one. */
	async updateDraft(req: Request, res: Response) {
		try {
			return sendSuccess(
				res,
				await this.store(req, draftUidParam(req)),
				"Draft saved",
			);
		} catch (error) {
			return sendError(res, error, "Failed to save draft");
		}
	}

	/** Permanently remove a draft from the Drafts folder (after sending it). */
	async removeDraft(
		email: string,
		connectionId: number,
		uid: number,
	): Promise<boolean> {
		const imap = await getAuthenticatedImapService(email, connectionId);
		const path = await draftsPath(imap);
		const exists = await imap.searchUids(path, { uid: String(uid) });
		if (!exists.includes(uid)) {
			return false;
		}
		await imap.deleteMessages([uid], path);
		await settleMutation(
			{ imap, email, connectionId },
			{ reason: "delete", source: { path, removed: [uid] } },
		);
		return true;
	}

	private async store(req: Request, replaces: number | null) {
		const { email, connectionId } = requireIdentity(req);
		const [imap, account] = await Promise.all([
			getAuthenticatedImapService(email, connectionId),
			imapBaseService.getUserEmail(email),
		]);
		const path = await draftsPath(imap);

		if (replaces !== null) {
			// Only a message that really is in Drafts may be replaced.
			const found = await imap.searchUids(path, { uid: String(replaces) });
			if (!found.includes(replaces)) {
				throw new Error(`Draft ${replaces} was not found in ${path}`);
			}
		}

		const { raw, messageId } = await composeMessage(
			{ name: account?.display_name, address: email },
			req.body ?? {},
			{ draft: true },
		);
		const appended = await imap.appendMessage(path, raw, DRAFT_FLAGS);
		if (!appended) {
			throw new Error(`The server refused to save the draft in ${path}`);
		}

		let replaced = false;
		if (replaces !== null) {
			await imap.deleteMessages([replaces], path);
			replaced = true;
		}

		const mutation = await settleMutation(
			{ imap, email, connectionId },
			{
				reason: "append",
				source: replaces !== null ? { path, removed: [replaces] } : undefined,
				target: { path, count: 1 },
				refreshQuota: true,
			},
		);

		return cleanBigIntJson({
			folder: path,
			// Servers with UIDPLUS (RFC 4315) report the new UID; others do not.
			uid: appended.uid ?? null,
			uidValidity: appended.uidValidity ?? null,
			messageId,
			replaced: replaced ? replaces : null,
			...mutation,
		});
	}
}

export const imapDraftService = new ImapDraftService();
