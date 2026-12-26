import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Logging } from "@/logs";
import { type Request, type Response, Router } from "express";
import { mcpAuth, mcpRateLimit } from "./auth";
import { createMcpServer } from "./server";

const router = Router();

/**
 * MCP over Streamable HTTP, stateless: every POST builds its own server for
 * the caller in `req.user`, so there is no session to hijack or to leak.
 * Authentication is an MCP access token or the REST API's login JWT, both sent as
 * `Authorization: Bearer …`; see auth.ts.
 */
router.post("/", mcpAuth, mcpRateLimit, async (req: Request, res: Response) => {
	const server = createMcpServer(req.user ?? {});
	const transport = new StreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});
	res.on("close", () => {
		void transport.close();
		void server.close();
	});

	try {
		await server.connect(transport);
		await transport.handleRequest(req, res, req.body);
	} catch (error) {
		// Details go to the log, not to the client.
		Logging.dev(
			`[mcp] Request failed: ${error instanceof Error ? error.stack || error.message : String(error)}`,
			"error",
		);
		if (!res.headersSent) {
			res.status(500).json({
				jsonrpc: "2.0",
				error: {
					code: -32603,
					message: "Internal error",
				},
				id: null,
			});
		}
	}
});

// Stateless server: no standalone SSE stream and no session to terminate.
const notSupported = (_req: Request, res: Response) => {
	res
		.status(405)
		.set("Allow", "POST")
		.json({
			jsonrpc: "2.0",
			error: { code: -32000, message: "Method not allowed. Use POST." },
			id: null,
		});
};
router.get("/", notSupported);
router.delete("/", notSupported);

export default router;
