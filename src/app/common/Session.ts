import { Logging } from "@/logs";
import helpers from "@/utils/helpers";
import session from "express-session";
import { __CONFIG__ } from "../config";
/**
 * Not registered by the app: nothing reads req.session, and the default
 * MemoryStore kept one entry per cookieless request for 7 days. If you add it
 * back, give it a real store and set SESSION_SECRET.
 */
export class SessionHandler {
	static forRoot() {
		if (!__CONFIG__.SECRETS.SESSION_SECRET) {
			throw new Error("SESSION_SECRET must be set to use sessions");
		}
		Logging.dev("Initializing App Session");
		return session(SessionHandler.prototype._sessionOptions());
	}
	private _sessionOptions(): session.SessionOptions {
		return {
			genid: (req: any) => {
				return helpers.uuid_v4(); // use UUIDs for session IDs
			},
			saveUninitialized: false,
			secret: __CONFIG__.SECRETS.SESSION_SECRET,
			proxy: true,
			resave: false,
			cookie: {
				httpOnly: true,
				secure: false,
				maxAge: 1000 * 60 * 60 * 24 * 7,
			},
		};
	}
}
