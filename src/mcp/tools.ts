import ImapController from "@/handlers/controllers/imap.controller";
import { imapAuthService } from "@/handlers/services/ImapAuthService";
import { imapDraftService } from "@/handlers/services/ImapDraftService";
import { imapEmailService } from "@/handlers/services/ImapEmailService";
import { imapMailboxService } from "@/handlers/services/ImapMailboxService";
import { imapSendService } from "@/handlers/services/ImapSendService";
import { imapThreadService } from "@/handlers/services/ImapThreadService";
import { z } from "zod";
import { MCP_CONFIG } from "./config";
import type { ExpressHandler, HandlerInput } from "./invoke";

/**
 * One MCP tool backed by an existing Express handler.
 * `request` maps the validated tool arguments onto the query/body/params
 * the handler already reads, so the handler itself stays untouched.
 */
export interface McpToolDefinition<
	Shape extends z.ZodRawShape = z.ZodRawShape,
> {
	name: string;
	title: string;
	description: string;
	input: Shape;
	handler: ExpressHandler;
	request: (args: z.infer<z.ZodObject<Shape>>) => HandlerInput;
	readOnly?: boolean;
	destructive?: boolean;
	/** True when the tool reaches outside the mailbox (e.g. sends mail). */
	openWorld?: boolean;
	/** Caps how often one user can call this tool, on top of the request limit. */
	limit?: { points: number; durationSeconds: number };
}

function defineTool<Shape extends z.ZodRawShape>(
	definition: McpToolDefinition<Shape>,
): McpToolDefinition {
	return definition as unknown as McpToolDefinition;
}

const folder = z
	.string()
	.describe(
		"Folder name, path or id, e.g. INBOX or Sent. Use list_mailboxes to see what exists.",
	);
const optionalFolder = folder
	.optional()
	.describe("Folder name, path or id. Defaults to INBOX.");
const uids = z
	.array(z.number().int().positive())
	.min(1)
	.max(500)
	.describe("Message UIDs inside the folder.");
const recipients = z.union([z.string(), z.array(z.string())]);

export const mcpTools: McpToolDefinition[] = [
	defineTool({
		name: "get_profile",
		title: "Get profile",
		description: "Returns the signed-in mail account and its settings.",
		input: {},
		handler: (req, res) => imapAuthService.userProfile(req, res),
		request: () => ({}),
		readOnly: true,
	}),
	defineTool({
		name: "list_mailboxes",
		title: "List mailboxes",
		description:
			"Lists the account's folders with unread and total counts. Served from cache unless sync is true.",
		input: {
			sync: z
				.boolean()
				.optional()
				.describe("Re-read the folder list from the IMAP server."),
		},
		handler: (req, res) => imapMailboxService.loadMailboxes(req, res),
		request: ({ sync }) => ({ query: { sync } }),
		readOnly: true,
	}),
	defineTool({
		name: "get_quota",
		title: "Get storage quota",
		description: "Returns the mailbox storage quota and usage.",
		input: {
			folder: optionalFolder,
			sync: z
				.boolean()
				.optional()
				.describe("Ask the IMAP server instead of the cache."),
		},
		handler: (req, res) => imapMailboxService.getQuota(req, res),
		request: ({ folder, sync }) => ({ query: { folder, sync } }),
		readOnly: true,
	}),
	defineTool({
		name: "list_emails",
		title: "List emails",
		description:
			"Lists a page of message summaries in a folder, newest first unless sort/order say otherwise. Use get_email_body to read one.",
		input: {
			folder: optionalFolder,
			page: z.number().int().min(1).optional().describe("1-based page number."),
			limit: z
				.number()
				.int()
				.min(1)
				.max(200)
				.optional()
				.describe("Messages per page, default 50."),
			sort: z
				.enum(["date", "arrival", "from", "subject", "size", "to"])
				.optional()
				.describe("Sort key, default date."),
			order: z.enum(["asc", "desc"]).optional().describe("Default desc."),
		},
		handler: (req, res) => imapEmailService.loadEmails(req, res),
		request: ({ folder, page, limit, sort, order }) => ({
			query: { folder, page, limit, sort, order },
		}),
		readOnly: true,
	}),
	defineTool({
		name: "list_unseen_emails",
		title: "List unread emails",
		description: "Lists unread messages in the inbox.",
		input: {},
		handler: (req, res) => imapEmailService.loadUnseenEmails(req, res),
		request: () => ({}),
		readOnly: true,
	}),
	defineTool({
		name: "get_email_body",
		title: "Read an email",
		description:
			"Returns the body (text and html) and attachment list of one message.",
		input: {
			folder: optionalFolder,
			uid: z.number().int().positive().describe("Message UID."),
		},
		handler: (req, res) => imapEmailService.loadEmailBody(req, res),
		request: ({ folder, uid }) => ({ query: { folder }, params: { uid } }),
		readOnly: true,
	}),
	defineTool({
		name: "get_email_headers",
		title: "Get email headers",
		description:
			"Returns the raw headers of one message, optionally only some.",
		input: {
			folder: optionalFolder,
			uid: z.number().int().positive().describe("Message UID."),
			keys: z
				.array(z.string())
				.optional()
				.describe("Header names to return, e.g. ['message-id', 'received']."),
		},
		handler: (req, res) => imapEmailService.fetchHeaders(req, res),
		request: ({ folder, uid, keys }) => ({
			query: { folder, uid: String(uid), keys: keys?.join(",") },
		}),
		readOnly: true,
	}),
	defineTool({
		name: "search_emails",
		title: "Search emails",
		description:
			"Searches one folder. Supports operators: from:, to:, subject:, body:, has:attachment, file:, is:unread, is:flagged, since:, before: — or plain words.",
		input: {
			query: z
				.string()
				.min(1)
				.describe("Search text, e.g. 'from:alice is:unread invoice'."),
			folder: optionalFolder,
			limit: z
				.number()
				.int()
				.min(1)
				.max(200)
				.optional()
				.describe("Max results, default 50."),
		},
		handler: (req, res) => imapEmailService.searchEmails(req, res),
		request: ({ query, folder, limit }) => ({ body: { query, folder, limit } }),
		readOnly: true,
	}),
	defineTool({
		name: "list_threads",
		title: "List conversations",
		description:
			"Lists conversations (threads) in a folder, newest activity first, with message and unread counts and the latest message. Threads the newest messages of the folder (window).",
		input: {
			folder: optionalFolder,
			page: z.number().int().min(1).optional(),
			limit: z
				.number()
				.int()
				.min(1)
				.max(100)
				.optional()
				.describe("Threads per page, default 25."),
			unread: z
				.boolean()
				.optional()
				.describe("Only conversations with unread mail."),
			includeSent: z
				.boolean()
				.optional()
				.describe("Fold in your replies from the Sent folder."),
		},
		handler: (req, res) => imapThreadService.listThreads(req, res),
		request: ({ folder, page, limit, unread, includeSent }) => ({
			query: { folder, page, limit, unread, includeSent },
		}),
		readOnly: true,
	}),
	defineTool({
		name: "get_thread",
		title: "Get a conversation",
		description:
			"Returns every message of the conversation a message belongs to, oldest first, including your replies in Sent.",
		input: {
			uid: z
				.number()
				.int()
				.positive()
				.describe("UID of any message in the conversation."),
			folder: optionalFolder,
			includeSent: z
				.boolean()
				.optional()
				.describe("Search Sent too. Default true."),
		},
		handler: (req, res) => imapThreadService.getThread(req, res),
		request: ({ uid, folder, includeSent }) => ({
			params: { uid: String(uid) },
			query: { folder, includeSent },
		}),
		readOnly: true,
	}),
	defineTool({
		name: "send_email",
		title: "Send an email",
		description:
			"Sends an email from the signed-in account over SMTP. This really sends; confirm recipients and content first.",
		input: {
			to: recipients.describe("One address or a list."),
			cc: recipients.optional(),
			bcc: recipients.optional(),
			subject: z.string().optional(),
			bodyText: z.string().optional().describe("Plain-text body."),
			bodyHtml: z.string().optional().describe("HTML body."),
			replyToMessageId: z
				.string()
				.optional()
				.describe("Message-ID header of the message being answered."),
			references: z
				.string()
				.optional()
				.describe(
					"References header of the message being answered, so the reply stays in its thread.",
				),
			draftUid: z
				.number()
				.int()
				.positive()
				.optional()
				.describe(
					"UID of the draft this message was written from; removed after sending.",
				),
		},
		handler: (req, res) => imapSendService.sendEmail(req, res),
		request: (args) => ({ body: args }),
		openWorld: true,
		limit: { points: MCP_CONFIG.sendsPerHour, durationSeconds: 3600 },
	}),
	defineTool({
		name: "set_email_flags",
		title: "Mark emails",
		description: "Marks messages read, unread, flagged or unflagged.",
		input: {
			folder,
			uids,
			action: z.enum(["mark_as_read", "mark_as_unread", "flag", "unflag"]),
		},
		handler: (req, res) => imapEmailService.handleFlagsOnMessages(req, res),
		request: ({ folder, uids, action }) => ({
			query: { flag: action },
			body: { folder, uids },
		}),
	}),
	defineTool({
		name: "move_emails",
		title: "Move emails",
		description: "Moves messages to another folder.",
		input: {
			folder: folder.describe("Source folder."),
			uids,
			target: folder.describe("Destination folder."),
		},
		handler: (req, res) => imapEmailService.moveToFolder(req, res),
		request: ({ folder, uids, target }) => ({ body: { folder, uids, target } }),
	}),
	defineTool({
		name: "copy_emails",
		title: "Copy emails",
		description: "Copies messages to another folder, keeping the originals.",
		input: {
			folder: folder.describe("Source folder."),
			uids,
			target: folder.describe("Destination folder."),
		},
		handler: (req, res) => imapEmailService.copyToAnotherFolder(req, res),
		request: ({ folder, uids, target }) => ({ body: { folder, uids, target } }),
	}),
	defineTool({
		name: "delete_emails",
		title: "Delete emails permanently",
		description:
			"PERMANENTLY deletes messages from the server; they do not go to Trash and cannot be recovered. To keep them recoverable, use trash_emails instead.",
		input: { folder, uids },
		handler: (req, res) => imapEmailService.moveToTrash(req, res),
		request: ({ folder, uids }) => ({
			body: { folder, uids, permanent: true },
		}),
		destructive: true,
	}),
	defineTool({
		name: "trash_emails",
		title: "Move emails to Trash",
		description:
			"Moves messages to the Trash folder, where they can be recovered. Messages already in Trash, or on an account without a Trash folder, are deleted permanently; the result's `permanent` field says which happened.",
		input: { folder, uids },
		handler: (req, res) => imapEmailService.moveToTrash(req, res),
		request: ({ folder, uids }) => ({ body: { folder, uids } }),
	}),
	defineTool({
		name: "save_draft",
		title: "Save a draft",
		description:
			"Saves a message in the Drafts folder without sending it. Pass replaceUid to save a new version of an existing draft. Send it later with send_email and draftUid.",
		input: {
			to: recipients
				.optional()
				.describe("One address or a list; may be left empty in a draft."),
			cc: recipients.optional(),
			bcc: recipients.optional(),
			subject: z.string().optional(),
			bodyText: z.string().optional().describe("Plain-text body."),
			bodyHtml: z.string().optional().describe("HTML body."),
			replyToMessageId: z
				.string()
				.optional()
				.describe("Message-ID header of the message being answered."),
			references: z
				.string()
				.optional()
				.describe("References header of the message being answered."),
			replaceUid: z
				.number()
				.int()
				.positive()
				.optional()
				.describe("UID of an earlier version in Drafts to replace."),
		},
		handler: (req, res) =>
			req.params?.uid
				? imapDraftService.updateDraft(req, res)
				: imapDraftService.saveDraft(req, res),
		request: ({ replaceUid, ...body }) => ({
			body,
			...(replaceUid ? { params: { uid: String(replaceUid) } } : {}),
		}),
	}),
	defineTool({
		name: "get_automatic_replies",
		title: "Get automatic replies",
		description: "Returns the vacation / out-of-office responder settings.",
		input: {},
		handler: (req, res) => ImapController.getAutomaticReplies(req, res),
		request: () => ({}),
		readOnly: true,
	}),
	defineTool({
		name: "update_automatic_replies",
		title: "Update automatic replies",
		description:
			"Changes the vacation / out-of-office responder. Only the fields you pass are changed.",
		input: {
			isEnabled: z.boolean().optional(),
			onlyDuringPeriod: z.boolean().optional(),
			startTime: z
				.string()
				.nullable()
				.optional()
				.describe("ISO 8601 date-time."),
			endTime: z.string().nullable().optional().describe("ISO 8601 date-time."),
			timeZone: z.string().optional().describe("IANA zone, e.g. Asia/Kolkata."),
			onlyContacts: z.boolean().optional(),
			replyOutsideOrg: z.boolean().optional(),
			messageText: z.string().optional(),
			messageHtml: z.string().nullable().optional(),
			rateLimitDays: z.number().int().min(1).optional(),
		},
		handler: (req, res) => ImapController.updateAutomaticReplies(req, res),
		request: (args) => ({ body: args }),
	}),
];
