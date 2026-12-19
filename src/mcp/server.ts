import type { IUser } from "@/utils/interfaces/user.interface";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RateLimiterMemory, type RateLimiterRes } from "rate-limiter-flexible";
import { MCP_SERVER_INFO, MCP_SERVER_INSTRUCTIONS } from "./info";
import { invokeHandler } from "./invoke";
import { registerMcpPrompts } from "./prompts";
import { registerMcpResources } from "./resources";
import { mcpTools } from "./tools";

/** One counter per rate-limited tool, shared by every request in this process. */
const toolLimiters = new Map(
	mcpTools.flatMap((tool) =>
		tool.limit
			? [
					[
						tool.name,
						new RateLimiterMemory({
							keyPrefix: `mcp-tool:${tool.name}`,
							points: tool.limit.points,
							duration: tool.limit.durationSeconds,
						}),
					] as const,
				]
			: [],
	),
);

function errorResult(message: string) {
	return {
		isError: true,
		content: [{ type: "text" as const, text: render({ error: message }) }],
	};
}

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
				const limiter = toolLimiters.get(tool.name);
				if (limiter) {
					try {
						await limiter.consume(user.uid ?? user.email ?? "unknown");
					} catch (rejected) {
						const minutes = Math.ceil(
							((rejected as RateLimiterRes).msBeforeNext ?? 60_000) / 60_000,
						);
						return errorResult(
							`Limit reached for ${tool.name}: at most ${tool.limit?.points} per ${(tool.limit?.durationSeconds ?? 0) / 3600} hour. Try again in about ${minutes} minute(s).`,
						);
					}
				}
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
	registerMcpResources(server, user);
	registerMcpPrompts(server);
	return server;
}
