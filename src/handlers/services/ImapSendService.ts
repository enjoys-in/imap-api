import { Logging } from "@/logs";
import type { Request, Response } from "express";
import { imapCache } from "../cache/ImapCacheService";
import { composeMessage } from "../helpers/compose.helper";
import { findSentFolder } from "../helpers/folder.helper";
import { resolveMailbox } from "../helpers/mailbox.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import {
	findSharedMailbox,
	readSharedFrom,
	sharedSmtpLogin,
} from "../helpers/sharedSender.helper";
import { createSmtpTransport } from "../helpers/smtp.helper";
import { imapDraftService } from "./ImapDraftService";
import imapBaseService from "./imapBaseService";

/** Providers that file a copy in Sent themselves when mail goes out over SMTP. */
const AUTO_SAVES_SENT =
	/(^|\.)(gmail\.com|googlemail\.com|outlook\.com|office365\.com|hotmail\.com|live\.com)$/i;

interface ReplyTarget {
	folder: unknown;
	uid: number;
	kind: "reply" | "forward";
}

/** `replyTo: { folder, uid, kind? }`: the message being answered or forwarded. */
function readReplyTarget(value: unknown): ReplyTarget | null {
	if (!value || typeof value !== "object") return null;
	const raw = value as { folder?: unknown; uid?: unknown; kind?: unknown };
	const uid = Number(String(raw.uid ?? "").replace(/^msg-/, ""));
	if (!Number.isInteger(uid) || uid <= 0) return null;
	return {
		folder: raw.folder,
		uid,
		kind: raw.kind === "forward" ? "forward" : "reply",
	};
}

export class ImapSendService {
	/**
	 * Sends an outbound email message via SMTP and saves a copy to the Sent folder.
	 * With `draftUid`, the draft it was written from is removed once sent.
	 * With `from`, the address of a mailbox shared with the user, it goes out
	 * as that mailbox (SMTP login "<shared>*<user>", which needs Send As on
	 * the share) and its copy is filed in that mailbox's Sent.
	 */
	async sendEmail(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const userMid =
				req.user?.uid || (req.user as { mid?: string } | undefined)?.mid;
			const isUser = await imapBaseService.getUserEmail(userEmail);
			if (!isUser) {
				throw new Error("Login required");
			}

			const connectionId = Number(userMid ?? isUser.id);
			let input = req.body ?? {};

			// Sending as a shared mailbox: only one listed as shared with this user.
			const sharedFrom = readSharedFrom(req.body?.from, userEmail);
			let sharedSent: string | null = null;
			if (sharedFrom) {
				if (isUser.auth_type === "oauth2") {
					throw new Error(
						"Shared mailboxes can't be sent from with this account",
					);
				}
				const imap = await getAuthenticatedImapService(userEmail, connectionId);
				const shared = findSharedMailbox(
					await imap.listMailboxes(),
					sharedFrom,
				);
				if (!shared) {
					throw new Error(`${sharedFrom} is not shared with you`);
				}
				sharedSent = shared.sent?.path ?? null;
			}

			// With replyTo the server reads the original's Message-ID and
			// References itself, so replies thread correctly without the client
			// having to carry those headers.
			const target = readReplyTarget(req.body?.replyTo);
			let original: { path: string; uid: number } | null = null;
			if (target) {
				try {
					const mailbox = await resolveMailbox(connectionId, target.folder);
					const imap = await getAuthenticatedImapService(
						userEmail,
						connectionId,
					);
					const [parent] = await imap.fetchThreadMessagesByUid(mailbox.path, [
						target.uid,
					]);
					if (parent) {
						original = { path: mailbox.path, uid: target.uid };
						if (target.kind === "reply" && parent.message_id) {
							input = {
								...input,
								replyToMessageId: parent.message_id,
								references: parent.references,
							};
						}
					}
				} catch (error) {
					Logging.dev(`Could not read the original message: ${error}`);
				}
			}

			// Compose once, so the copy filed in Sent is byte-for-byte what was sent.
			const { raw, messageId, recipients } = await composeMessage(
				sharedFrom
					? { name: "", address: sharedFrom }
					: { name: isUser.display_name, address: userEmail },
				input,
			);

			const transporter = await createSmtpTransport(
				sharedFrom
					? {
							imap_username: isUser.imap_username,
							smtp_host: isUser.smtp_host,
							smtp_port: isUser.smtp_port,
							smtp_secure: isUser.smtp_secure,
							smtp_password: isUser.smtp_password,
							smtp_username: sharedSmtpLogin(
								sharedFrom,
								isUser.smtp_username || isUser.imap_username,
							),
						}
					: isUser,
			);
			const info = await transporter.sendMail({
				envelope: { from: sharedFrom ?? userEmail, to: recipients },
				raw,
			});

			let savedTo: string | null = null;
			if (sharedFrom) {
				// Best effort, as for the user's own Sent below.
				if (sharedSent) {
					try {
						const imapService = await getAuthenticatedImapService(
							userEmail,
							connectionId,
						);
						await imapService.appendMessage(sharedSent, raw, ["\\Seen"]);
						savedTo = sharedSent;
						await imapCache.invalidateMailboxes(userEmail);
					} catch (appendErr) {
						Logging.dev(`Could not append to ${sharedSent}: ${appendErr}`);
					}
				}
			} else if (!AUTO_SAVES_SENT.test(String(isUser.smtp_host || ""))) {
				try {
					const imapService = await getAuthenticatedImapService(
						userEmail,
						connectionId,
					);
					const sentBox = findSentFolder(await imapService.listMailboxes());
					if (sentBox) {
						await imapService.appendMessage(sentBox.path, raw, ["\\Seen"]);
						savedTo = sentBox.path;
						await imapCache.invalidateMailboxes(userEmail);
					} else {
						Logging.dev(
							`No Sent folder found for ${userEmail}; copy not saved`,
						);
					}
				} catch (appendErr) {
					Logging.dev(`Could not append sent message: ${appendErr}`);
				}
			}

			// Mark the original as answered or forwarded, as mail clients do.
			let originalFlagged = false;
			if (original && target) {
				try {
					const imap = await getAuthenticatedImapService(
						userEmail,
						connectionId,
					);
					await imap.setCustomFlags(
						[original.uid],
						[target.kind === "forward" ? "$Forwarded" : "\\Answered"],
						original.path,
					);
					originalFlagged = true;
				} catch (error) {
					Logging.dev(`Could not flag the original message: ${error}`);
				}
			}

			let draftRemoved = false;
			const draftUid = Number(req.body?.draftUid);
			if (Number.isInteger(draftUid) && draftUid > 0) {
				// Best effort: the mail is already sent, a leftover draft is not fatal.
				draftRemoved = await imapDraftService
					.removeDraft(userEmail, connectionId, draftUid)
					.catch((error) => {
						Logging.dev(`Could not remove draft ${draftUid}: ${error}`);
						return false;
					});
			}

			return sendSuccess(
				res,
				{
					messageId: info.messageId || messageId,
					response: info.response,
					savedTo,
					draftRemoved,
					originalFlagged,
				},
				"Email sent successfully",
			);
		} catch (error) {
			return sendError(res, error, "Failed to send email");
		}
	}
}

export const imapSendService = new ImapSendService();
