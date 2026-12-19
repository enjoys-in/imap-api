import cors from "cors";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { showAuthorize, submitAuthorize } from "./authorize";
import {
	authorizationServerMetadata,
	protectedResourceMetadata,
} from "./metadata";
import { register, token } from "./token";

const router = Router();

// Server-to-server endpoints with no cookies: any origin may read them.
const open = cors({ origin: "*", credentials: false });

router.get(
	[
		"/.well-known/oauth-protected-resource",
		"/.well-known/oauth-protected-resource/mcp",
	],
	open,
	protectedResourceMetadata,
);
router.get(
	"/.well-known/oauth-authorization-server",
	open,
	authorizationServerMetadata,
);

router.options(["/oauth/token", "/oauth/register"], open);
router.post(
	"/oauth/register",
	open,
	rateLimit({
		windowMs: 60 * 60_000,
		limit: 30,
		standardHeaders: "draft-7",
		legacyHeaders: false,
		handler: (_req, res) => {
			res.status(429).json({
				error: "temporarily_unavailable",
				error_description: "Too many registrations. Try again later.",
			});
		},
	}),
	register,
);
router.post("/oauth/token", open, token);

router.get("/oauth/authorize", showAuthorize);
router.post("/oauth/authorize", submitAuthorize);

export default router;
