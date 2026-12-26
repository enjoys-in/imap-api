import {
	MCP_TOKEN_PREFIX,
	mcpTokenService,
} from "@/handlers/services/McpTokenService";
import imapBaseService from "@/handlers/services/imapBaseService";
import { JwtAuth } from "@/middlewares/auth.Middleware";
import { AppRoles } from "@/utils/interfaces/user.interface";
import type { NextFunction, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { MCP_CONFIG } from "./config";
import { resourceMetadataUrl } from "./oauth/config";

const REALM = "airsend-mail";

function reject(res: Response, status: number, message: string): void {
	res.status(status).json({ message, result: null, success: false });
}

/**
 * Signs the caller in for /mcp. Accepts an MCP personal access token
 * (`Authorization: Bearer asm_…`), which is what Cursor, VS Code and Claude
 * Code should use, or the same login JWT the REST API takes, always in the
 * Authorization header.
 */
export async function mcpAuth(
	req: Request,
	res: Response,
	next: NextFunction,
): Promise<void> {
	// Lets clients see how to sign in (RFC 9728) on any 401 this request ends in.
	res.setHeader(
		"WWW-Authenticate",
		`Bearer realm="${REALM}", resource_metadata="${resourceMetadataUrl(req)}"`,
	);

	// Only the Authorization header is accepted here: not the cookie (a browser
	// would send it cross-site) and not ?token= (it would end up in logs).
	const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
	if (!bearer) {
		return reject(res, 401, "Authorization header is missing");
	}
	if (!bearer.startsWith(MCP_TOKEN_PREFIX)) {
		try {
			const user = JwtAuth.userFromToken(bearer);
			req.user = user;
			req.clientSecret = user.uid || "";
			return next();
		} catch {
			return reject(res, 401, "Invalid or expired token");
		}
	}

	try {
		const token = await mcpTokenService.authenticate(bearer);
		const account = token
			? await imapBaseService.getUserById(token.connection_id)
			: null;
		if (!token || !account) {
			return reject(res, 401, "Invalid or expired token");
		}
		req.user = {
			uid: String(account.id),
			email: account.imap_username,
			role: AppRoles.USER,
		};
		next();
	} catch {
		reject(res, 500, "Could not verify the token");
	}
}

/** Caps how fast one user can call /mcp. Runs after mcpAuth so it can key on the user. */
export const mcpRateLimit = rateLimit({
	windowMs: 60_000,
	limit: MCP_CONFIG.requestsPerMinute,
	standardHeaders: "draft-7",
	legacyHeaders: false,
	keyGenerator: (req) => `mcp:${req.user?.uid ?? req.ip ?? "unknown"}`,
	handler: (_req, res) => {
		res.status(429).json({
			jsonrpc: "2.0",
			error: {
				code: -32000,
				message: "Rate limit exceeded. Wait a moment and try again.",
			},
			id: null,
		});
	},
});
