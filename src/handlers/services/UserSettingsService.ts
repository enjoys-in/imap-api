import { UserSettingsEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";
import type { Request, Response } from "express";
import { requireIdentity } from "../helpers/mailbox.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";

/**
 * Web app settings kept per account so they follow the user across devices.
 * Each section has a fixed shape: unknown keys are dropped and values are
 * type-checked, so the table cannot become a free-form dump.
 */

type FieldType = "string" | "boolean" | "number";
type Shape = Record<string, { type: FieldType; max?: number; oneOf?: string[] }>;

const SHAPES: Record<"general" | "mail", Shape> = {
	general: {
		theme: { type: "string", oneOf: ["dark", "light", "system"] },
		language: { type: "string", max: 35 },
		dateFormat: { type: "string", max: 64 },
		notificationsEnabled: { type: "boolean" },
		soundEnabled: { type: "boolean" },
	},
	mail: {
		defaultSenderEmail: { type: "string", max: 320 },
		signatureHtml: { type: "string", max: 20_000 },
		composeFormat: { type: "string", oneOf: ["html", "text"] },
		readingPanePosition: { type: "string", oneOf: ["right", "bottom", "off"] },
		markAsReadDelaySeconds: { type: "number", max: 3600 },
	},
};

const DEFAULTS: Record<"general" | "mail", Record<string, unknown>> = {
	general: {
		theme: "dark",
		language: "en-US",
		dateFormat: "MMM d, yyyy h:mm a",
		notificationsEnabled: true,
		soundEnabled: true,
	},
	mail: {
		defaultSenderEmail: "",
		signatureHtml: "<p>--<br/>Sent via AirSend Web</p>",
		composeFormat: "html",
		readingPanePosition: "right",
		markAsReadDelaySeconds: 3,
	},
};

const MAX_RULES = 200;

interface MailRule {
	id: string;
	name: string;
	enabled: boolean;
	condition: string;
	action: string;
}

function cleanSection(shape: Shape, input: unknown): Record<string, unknown> {
	const clean: Record<string, unknown> = {};
	if (!input || typeof input !== "object") return clean;
	for (const [key, rule] of Object.entries(shape)) {
		const value = (input as Record<string, unknown>)[key];
		if (value === undefined) continue;
		if (rule.type === "boolean" && typeof value === "boolean") {
			clean[key] = value;
		} else if (
			rule.type === "number" &&
			typeof value === "number" &&
			Number.isFinite(value) &&
			value >= 0 &&
			value <= (rule.max ?? Number.MAX_SAFE_INTEGER)
		) {
			clean[key] = value;
		} else if (
			rule.type === "string" &&
			typeof value === "string" &&
			value.length <= (rule.max ?? 1000) &&
			(!rule.oneOf || rule.oneOf.includes(value))
		) {
			clean[key] = value;
		} else {
			throw new Error(`Invalid value for "${key}"`);
		}
	}
	return clean;
}

function cleanRules(input: unknown): MailRule[] {
	const list = Array.isArray(input)
		? input
		: Array.isArray((input as { rules?: unknown })?.rules)
			? (input as { rules: unknown[] }).rules
			: null;
	if (!list) throw new Error("rules must be a list");
	if (list.length > MAX_RULES) throw new Error(`At most ${MAX_RULES} rules`);
	return list.map((item, index) => {
		const rule = (item ?? {}) as Record<string, unknown>;
		const text = (key: string, max: number) => {
			const value = rule[key];
			if (typeof value !== "string" || value.length > max) {
				throw new Error(`Rule ${index + 1}: "${key}" must be text up to ${max} characters`);
			}
			return value;
		};
		return {
			id: text("id", 100),
			name: text("name", 200),
			enabled: rule.enabled !== false,
			condition: text("condition", 4000),
			action: text("action", 4000),
		};
	});
}

export class UserSettingsService {
	private get repo() {
		return InjectRepository(UserSettingsEntity);
	}

	private async read(connectionId: number, section: string): Promise<unknown> {
		const row = await this.repo.findOne({
			where: { connection_id: connectionId, section },
		});
		return row?.data;
	}

	private async write(
		connectionId: number,
		section: string,
		data: Record<string, unknown> | unknown[],
	) {
		await this.repo.upsert({ connection_id: connectionId, section, data: data as never }, [
			"connection_id",
			"section",
		]);
	}

	/** GET /settings/:section */
	async get(req: Request, res: Response) {
		try {
			const { connectionId } = requireIdentity(req);
			const section = String(req.params?.section ?? "");
			if (section === "rules") {
				const stored = await this.read(connectionId, "rules");
				return sendSuccess(res, Array.isArray(stored) ? stored : []);
			}
			if (section !== "general" && section !== "mail") {
				return sendError(res, "Unknown settings section", undefined, 404);
			}
			const stored = (await this.read(connectionId, section)) ?? {};
			return sendSuccess(res, { ...DEFAULTS[section], ...(stored as object) });
		} catch (error) {
			return sendError(res, error);
		}
	}

	/** PATCH /settings/:section merges; PUT replaces (rules always replace). */
	async update(req: Request, res: Response) {
		try {
			const { connectionId } = requireIdentity(req);
			const section = String(req.params?.section ?? "");
			if (section === "rules") {
				const rules = cleanRules(req.body);
				await this.write(connectionId, "rules", rules);
				return sendSuccess(res, rules, "Rules saved");
			}
			if (section !== "general" && section !== "mail") {
				return sendError(res, "Unknown settings section", undefined, 404);
			}
			const changes = cleanSection(SHAPES[section], req.body);
			const base =
				req.method === "PUT"
					? {}
					: (((await this.read(connectionId, section)) ?? {}) as object);
			const next = { ...base, ...changes };
			await this.write(connectionId, section, next);
			return sendSuccess(res, { ...DEFAULTS[section], ...next }, "Settings saved");
		} catch (error) {
			return sendError(res, error);
		}
	}
}

export const userSettingsService = new UserSettingsService();
