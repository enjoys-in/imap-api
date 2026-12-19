import { __CONFIG__ } from "@/app/config";
import type { Request } from "express";

export const OAUTH = {
	/** The one permission this server hands out: everything the MCP tools can do. */
	scope: "mail",
	scopeDescription:
		"read, search, organise, send and delete email in your AirSend mailbox",
	codeTtlMs: 5 * 60_000,
	accessTtlSeconds: 60 * 60,
	refreshTtlMs: 30 * 24 * 60 * 60_000,
} as const;

/**
 * The public origin clients should use, with no trailing slash. It becomes the
 * OAuth issuer and anchors every URL in the discovery documents.
 *
 * Set MCP_PUBLIC_URL to override. Outside DEV it comes from the app config and
 * not from the Host header, so a forged Host cannot poison the metadata.
 */
export function publicBaseUrl(req: Request): string {
	const configured = process.env.MCP_PUBLIC_URL?.trim();
	if (configured) return configured.replace(/\/+$/, "");
	if (__CONFIG__.APP.APP_ENV.toUpperCase() !== "DEV") {
		return __CONFIG__.APP.APP_URL.replace(/\/+$/, "");
	}
	return `${req.protocol}://${req.get("host")}`;
}

/** Where a client learns how to sign in; sent in the WWW-Authenticate challenge. */
export const resourceMetadataUrl = (req: Request): string =>
	`${publicBaseUrl(req)}/.well-known/oauth-protected-resource/mcp`;
