import { imapEmailService } from "@/handlers/services/ImapEmailService";
import { imapMailboxService } from "@/handlers/services/ImapMailboxService";
import type { IUser } from "@/utils/interfaces/user.interface";
import {
	type McpServer,
	ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { invokeForResult } from "./invoke";

const JSON_TYPE = "application/json";
const RECENT_LIMIT = 25;

const asJson = (uri: URL, value: unknown) => ({
	contents: [
		{
			uri: uri.href,
			mimeType: JSON_TYPE,
			text: JSON.stringify(value, null, 2),
		},
	],
});

/** A template variable can arrive as a string or a list; folders are URL-encoded in the URI. */
const variable = (value: string | string[]): string =>
	decodeURIComponent(Array.isArray(value) ? (value[0] ?? "") : value);

/**
 * Read-only views a client can attach to a conversation without a tool call:
 * the folder list, and individual messages by address.
 */
export function registerMcpResources(server: McpServer, user: IUser): void {
	server.registerResource(
		"mailboxes",
		"mail://mailboxes",
		{
			title: "Mailbox folders",
			description: "Every folder in the account with unread and total counts.",
			mimeType: JSON_TYPE,
		},
		async (uri) =>
			asJson(
				uri,
				await invokeForResult(
					(req, res) => imapMailboxService.loadMailboxes(req, res),
					user,
				),
			),
	);

	server.registerResource(
		"email",
		new ResourceTemplate("mail://folders/{folder}/messages/{uid}", {
			list: async () => {
				// Listing is a convenience. If the mail server is down, offer no messages
				// rather than failing the whole resource list (and the folder resource with it).
				const page = (await invokeForResult(
					(req, res) => imapEmailService.loadEmails(req, res),
					user,
					{ query: { folder: "INBOX", limit: RECENT_LIMIT } },
				).catch(() => ({}))) as { emails?: Array<Record<string, unknown>> };
				return {
					resources: (page.emails ?? []).map((email) => ({
						uri: `mail://folders/INBOX/messages/${email.uid}`,
						name: `INBOX ${email.uid}`,
						title: String(email.subject ?? "(No Subject)"),
						description: `From ${email.fromName ?? email.fromAddress ?? "unknown"}`,
						mimeType: JSON_TYPE,
					})),
				};
			},
		}),
		{
			title: "Email message",
			description:
				"One message with its text, html and attachment list. The folder is URL-encoded, e.g. mail://folders/INBOX/messages/1234.",
			mimeType: JSON_TYPE,
		},
		async (uri, { folder, uid }) =>
			asJson(
				uri,
				await invokeForResult(
					(req, res) => imapEmailService.loadEmailBody(req, res),
					user,
					{
						query: { folder: variable(folder) },
						params: { uid: variable(uid) },
					},
				),
			),
	);
}
