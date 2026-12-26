import { __CONFIG__ } from "@/app/config";
import { Logging } from "@/logs";
import type { Request, Response } from "express";
import { createTransport } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import type Mail from "nodemailer/lib/mailer";
import { imapCache } from "../cache/ImapCacheService";
import { findSentFolder } from "../helpers/folder.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import imapBaseService from "./imapBaseService";

/** Providers that file a copy in Sent themselves when mail goes out over SMTP. */
const AUTO_SAVES_SENT =
	/(^|\.)(gmail\.com|googlemail\.com|outlook\.com|office365\.com|hotmail\.com|live\.com)$/i;

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => {
		const entities: Record<string, string> = {
			"&": "&amp;",
			"<": "&lt;",
			">": "&gt;",
			'"': "&quot;",
			"'": "&#39;",
		};
		return entities[char] ?? char;
	});
}

function textToHtml(text: string): string {
	return `<p>${escapeHtml(text).replace(/\r?\n/g, "<br>")}</p>`;
}

function asList(value: unknown): string | undefined {
	if (!value) return undefined;
	return Array.isArray(value) ? value.join(", ") : String(value);
}

/** References for a reply: the parent's chain plus the parent itself (RFC 5322 3.6.4). */
function replyReferences(parentId: string, parentReferences: unknown): string[] {
	const chain =
		typeof parentReferences === "string"
			? parentReferences.split(/\s+/).filter(Boolean)
			: Array.isArray(parentReferences)
				? parentReferences.map(String)
				: [];
	return [...chain.filter((id) => id !== parentId), parentId];
}

export class ImapSendService {
	/**
	 * Sends an outbound email message via SMTP and saves a copy to the Sent folder.
	 */
	async sendEmail(req: Request, res: Response) {
		try {
			const userEmail = req.user?.email as string;
			const userMid = req.user?.uid || (req.user as any)?.mid;
			const isUser = await imapBaseService.getUserEmail(userEmail);
			if (!isUser) {
				throw new Error("Login required");
			}

			const {
				to,
				cc,
				bcc,
				subject,
				bodyHtml,
				bodyText,
				attachments,
				replyToMessageId,
				references,
			} = req.body;

			if (!to || (!bodyHtml && !bodyText)) {
				throw new Error("Recipient ('to') and email body are required");
			}

			const mailOptions: Mail.Options = {
				from: { name: isUser.display_name || "", address: userEmail },
				to: asList(to),
				cc: asList(cc),
				bcc: asList(bcc),
				subject: subject || "(No Subject)",
				text: bodyText || undefined,
				html: bodyHtml || (bodyText ? textToHtml(String(bodyText)) : undefined),
			};

			if (replyToMessageId) {
				mailOptions.inReplyTo = replyToMessageId;
				mailOptions.references = replyReferences(replyToMessageId, references);
			}

			if (Array.isArray(attachments) && attachments.length > 0) {
				// Only inline content is accepted. A `path` or `href` would make
				// nodemailer read a file on this server or fetch a URL from it.
				mailOptions.attachments = attachments.map((att: any, index: number) => {
					if (typeof att?.content !== "string" || att.content.length === 0) {
						throw new Error(
							`Attachment ${index + 1} must carry its data in "content" (base64)`,
						);
					}
					const encoding =
						att.encoding === "utf8" || att.encoding === "utf-8"
							? "utf8"
							: "base64";
					return {
						filename: typeof att.filename === "string" ? att.filename : undefined,
						content: Buffer.from(att.content, encoding),
						contentType:
							typeof att.contentType === "string" ? att.contentType : undefined,
						cid: typeof att.cid === "string" ? att.cid : undefined,
					};
				});
			}

			// Compose once, so the copy filed in Sent is byte-for-byte what was sent.
			const composed = new MailComposer(mailOptions).compile();
			const messageId = composed.messageId();
			const raw = await composed.build();

			const transporter = createTransport({
				host: isUser.smtp_host || __CONFIG__.SMTP_SETTINGS.SMTP_HOST,
				port: Number(
					isUser.smtp_port || __CONFIG__.SMTP_SETTINGS.SMTP_HOST_PORT,
				),
				secure: isUser.smtp_secure ?? false,
				auth: {
					user: isUser.smtp_username || isUser.imap_username,
					// The entity decrypts on load, so this is plaintext.
					pass: isUser.smtp_password,
				},
				connectionTimeout: 30_000,
			});

			const recipients = [
				...[to, cc, bcc].flatMap((value) =>
					value ? (Array.isArray(value) ? value : String(value).split(",")) : [],
				),
			]
				.map((address) => String(address).trim())
				.filter(Boolean);

			const info = await transporter.sendMail({
				envelope: { from: userEmail, to: recipients },
				raw,
			});

			let savedTo: string | null = null;
			if (!AUTO_SAVES_SENT.test(String(isUser.smtp_host || ""))) {
				try {
					const imapService = await getAuthenticatedImapService(
						userEmail,
						userMid ?? isUser.id,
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

			return sendSuccess(
				res,
				{ messageId: info.messageId || messageId, response: info.response, savedTo },
				"Email sent successfully",
			);
		} catch (error) {
			return sendError(res, error, "Failed to send email");
		}
	}
}

export const imapSendService = new ImapSendService();
