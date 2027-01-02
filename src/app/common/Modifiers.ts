import { Logging } from "@/logs";
import { AppEvents } from "@/utils/services/Events";
import type { Application, NextFunction, Request, Response } from "express";
import { AppLifecycleManager } from "../modules/appLifecycle";

export class Modifiers {
	private _instance!: Modifiers;
	private readonly title = "Air API - ENJOYS";
	private readonly _events = [
		"route-matched",
		"mount",
		"connect",
		"connection",
		"close",
		"error",
		"listening",
		"lookup",
		"ready",
		"timeout",
	];
	constructor(private readonly app: Application) {
		Logging.dev("Modifiers Initiated");
		this.set();
		this.mount;
	}
	/**
	 * Set the value of this.app.locals.title to "Air API - ENJOYS"
	 *
	 */
	private set() {
		this.app.locals.title = this.title;
		this.app.disable("x-powered-by");
		this.app.set("trust proxy", Modifiers.trustProxySetting());
		this.app.set("title", this.title);
		this.app.use(this.customHeaders);
		this.app.get("/health", (req, res) => {
			res
				.status(200)
				.json({ status: "Ok Report Hai Ji", message: "Server is running" });
		});
		this.modifiedCustomFunction();
	}

	/**
	 * TRUST_PROXY: how many proxy hops to trust for req.ip (default 1). Use 0 or
	 * "false" when nothing sits in front of the app, otherwise clients can fake
	 * X-Forwarded-For and dodge per-IP limits. Also accepts express's string
	 * forms ("loopback", subnets, "true").
	 */
	private static trustProxySetting(): number | boolean | string {
		const raw = (process.env.TRUST_PROXY ?? "").trim();
		if (raw === "") return 1;
		if (raw === "false") return false;
		if (raw === "true") return true;
		if (/^\d+$/.test(raw)) return Number(raw);
		return raw;
	}

	private customHeaders(req: Request, res: Response, next: NextFunction) {
		res.setHeader("X-Powered-By", "AIRAPI-ENJOYS");
		next();
	}
	/**
	 * Mounts the application.
	 */
	private mount() {
		this.app.on("mount", (parent) => console.log("Application Mounted"));
		for (const event of this._events) {
			this.app.on(event, () => console.log(event));
		}
	}
	private modifiedCustomFunction() {
		this.app.enableHooks = () => AppLifecycleManager.setAppLifecycleManager();
		this.app.event = (event: string, callback: () => void) =>
			AppEvents.emit(event, callback);
	}
	static useRoot(app: Application) {
		if (!Modifiers.prototype._instance) {
			Modifiers.prototype._instance = new Modifiers(app);
			return;
		}
		return Modifiers.prototype._instance;
	}
}
