import type { IUser } from "@/utils/interfaces/user.interface";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MCP_SERVER_INFO, MCP_SERVER_INSTRUCTIONS } from "./info";
import { invokeHandler } from "./invoke";
import { mcpTools } from "./tools";

/** Tool results above this size are cut so one huge email cannot flood the model. */
const MAX_RESULT_CHARS = 100_000;

function render(value: unknown): string {
	const text = JSON.stringify(
		value,
		(_key, item) => (typeof item === "bigint" ? item.toString() : item),
		2,
	);
	if (text.length <= MAX_RESULT_CHARS) return text;
	return `${text.slice(0, MAX_RESULT_CHARS)}\n…[truncated ${text.length - MAX_RESULT_CHARS} characters]`;
}

/**
 * Builds an MCP server whose tools act as `user`. A new one is built for each
 * request, so a tool can never run as someone else.
 */
export function createMcpServer(user: IUser): McpServer {
	const server = new McpServer(
		{ ...MCP_SERVER_INFO },
		{ instructions: MCP_SERVER_INSTRUCTIONS },
	);

	for (const tool of mcpTools) {
		server.registerTool(
			tool.name,
			{
				title: tool.title,
				description: tool.description,
				inputSchema: tool.input,
				annotations: {
					readOnlyHint: tool.readOnly ?? false,
					destructiveHint: tool.readOnly ? false : (tool.destructive ?? false),
					openWorldHint: tool.openWorld ?? false,
				},
			},
			async (args: Record<string, unknown>) => {
				const output = await invokeHandler(
					tool.handler,
					user,
					tool.request(args),
				);
				return {
					isError: !output.success,
					content: [
						{
							type: "text" as const,
							text: render(
								output.success
									? { message: output.message, result: output.result }
									: { error: output.message },
							),
						},
					],
				};
			},
		);
	}
	return server;
}
