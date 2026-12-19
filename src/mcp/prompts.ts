import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const userMessage = (text: string) => ({
	messages: [
		{ role: "user" as const, content: { type: "text" as const, text } },
	],
});

/**
 * Ready-made starting points a client can offer as slash commands or menu items.
 * They only describe the task; the tools do the work.
 */
export function registerMcpPrompts(server: McpServer): void {
	server.registerPrompt(
		"summarize_unread",
		{
			title: "Summarize unread mail",
			description: "Reads the unread messages and gives a short digest.",
		},
		() =>
			userMessage(
				"Use list_unseen_emails to find my unread mail. Read the ones that look important with get_email_body. Give me a short digest: who wrote, what they want, and anything that needs a reply or has a deadline. Do not mark anything read, move it or delete it.",
			),
	);

	server.registerPrompt(
		"triage_inbox",
		{
			title: "Triage the inbox",
			description:
				"Sorts recent messages into what needs action and what can wait.",
			argsSchema: {
				folder: z
					.string()
					.optional()
					.describe("Folder to triage. Defaults to INBOX."),
				count: z
					.string()
					.optional()
					.describe("How many recent messages to look at. Defaults to 30."),
			},
		},
		({ folder, count }) =>
			userMessage(
				`Use list_emails on ${folder || "INBOX"} (limit ${Number(count) || 30}) and sort the messages into three groups: needs a reply or action, worth reading, and can be ignored (newsletters, notifications). For each message in the first group give the uid, sender, subject and why. Only suggest changes; do not move, flag or delete anything unless I ask.`,
			),
	);

	server.registerPrompt(
		"find_emails",
		{
			title: "Find emails",
			description: "Searches the mailbox for messages matching a description.",
			argsSchema: {
				description: z
					.string()
					.describe("What you are looking for, in plain words."),
				folder: z
					.string()
					.optional()
					.describe("Folder to search. Defaults to INBOX."),
			},
		},
		({ description, folder }) =>
			userMessage(
				`Find emails in ${folder || "INBOX"} matching: ${description}\n\nTurn that into one or more search_emails queries (from:, to:, subject:, has:attachment, is:unread, since:, before: help). If the first search finds nothing, loosen it and try again, then tell me what you found with uid, sender, subject and date.`,
			),
	);

	server.registerPrompt(
		"draft_reply",
		{
			title: "Draft a reply",
			description:
				"Writes a reply to one message and shows it before anything is sent.",
			argsSchema: {
				uid: z.string().describe("UID of the message to answer."),
				folder: z
					.string()
					.optional()
					.describe("Folder the message is in. Defaults to INBOX."),
				instructions: z
					.string()
					.optional()
					.describe("What the reply should say or how it should sound."),
			},
		},
		({ uid, folder, instructions }) =>
			userMessage(
				`Read message ${uid} in ${folder || "INBOX"} with get_email_body, then draft a reply to it.${instructions ? ` The reply should: ${instructions}.` : ""}\n\nShow me the draft with the recipients and subject. Do NOT call send_email until I tell you to send it. When I do, pass the original Message-ID as replyToMessageId.`,
			),
	);
}
