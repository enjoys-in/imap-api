import type { Request, Response } from "express";
import { OAUTH, publicBaseUrl } from "./config";

/** RFC 9728: tells a client which authorization server protects /mcp. */
export function protectedResourceMetadata(req: Request, res: Response): void {
	const base = publicBaseUrl(req);
	res.json({
		resource: `${base}/mcp`,
		authorization_servers: [base],
		scopes_supported: [OAUTH.scope],
		bearer_methods_supported: ["header"],
		resource_name: "AirSend Mail",
		resource_documentation: "https://airsend.in",
	});
}

/** RFC 8414: where to register, sign users in and get tokens. */
export function authorizationServerMetadata(req: Request, res: Response): void {
	const base = publicBaseUrl(req);
	res.json({
		issuer: base,
		authorization_endpoint: `${base}/oauth/authorize`,
		token_endpoint: `${base}/oauth/token`,
		registration_endpoint: `${base}/oauth/register`,
		response_types_supported: ["code"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: ["none"],
		scopes_supported: [OAUTH.scope],
		authorization_response_iss_parameter_supported: true,
		service_documentation: "https://airsend.in",
	});
}
