import { Logging } from "@/logs";
import type { Request, Response } from "express";
import { imapCache } from "../cache/ImapCacheService";
import { composeMessage } from "../helpers/compose.helper";
import { findSentFolder } from "../helpers/folder.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import { createSmtpTransport } from "../helpers/smtp.helper";
import { imapDraftService } from "./ImapDraftService";
import imapBaseService from "./imapBaseService";

/** Providers that file a copy in Sent themselves when mail goes out over SMTP. */
const AUTO_SAVES_SENT =
	/(^|\.)(gmail\.com|googlemail\.com|outlook\.com|office365\.com|hotmail\.com|live\.com)$/i;

export class ImapSendService {
	/**
	 * Sends an outbound email message via SMTP and saves a copy to the Sent folder.
	 * With `draftUid`, the draft it was written from is removed once sent.
	 */
	async sendEmail(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const userMid = req.user?.uid || (req.user as any)?.mid;
			const isUser = await imapBaseService.getUserEmail(userEmail);
			if (!isUser) {
				throw new Error("Login required");
			}

			// Compose once, so the copy filed in Sent is byte-for-byte what was sent.
			const { raw, messageId, recipients } = await composeMessage(
				{ name: isUser.display_name, address: userEmail },
				req.body ?? {},
			);

			const transporter = await createSmtpTransport(isUser);
			const info = await transporter.sendMail({
				envelope: { from: userEmail, to: recipients },
				raw,
			});

			const connectionId = Number(userMid ?? isUser.id);
			let savedTo: string | null = null;
			if (!AUTO_SAVES_SENT.test(String(isUser.smtp_host || ""))) {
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
						Logging.dev(`No Sent folder found for ${userEmail}; copy not saved`);
					}
				} catch (appendErr) {
					Logging.dev(`Could not append sent message: ${appendErr}`);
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
				},
				"Email sent successfully",
			);
		} catch (error) {
			return sendError(res, error, "Failed to send email");
		}
	}
}

export const imapSendService = new ImapSendService();
