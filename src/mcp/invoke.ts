import type { IUser } from "@/utils/interfaces/user.interface";
import type { Request, Response } from "express";

/** An existing Express-style handler, e.g. `imapEmailService.loadEmails`. */
export type ExpressHandler = (req: Request, res: Response) => unknown;

export interface HandlerInput {
	query?: Record<string, unknown>;
	body?: Record<string, unknown>;
	params?: Record<string, unknown>;
}

/** The `{ success, message, result }` envelope every handler answers with. */
export interface HandlerOutput {
	success: boolean;
	message: string;
	result: unknown;
	status: number;
}

/** Drops undefined values so handlers see missing keys, as they do over HTTP. */
function compact(
	values: Record<string, unknown> = {},
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(values).filter(([, value]) => value !== undefined),
	);
}

/**
 * Runs an existing `(req, res)` handler without an HTTP round trip and
 * returns what it would have sent. Lets the MCP tools reuse the controller
 * services unchanged, so REST and MCP can never drift apart.
 */
export function invokeHandler(
	handler: ExpressHandler,
	user: IUser,
	input: HandlerInput = {},
): Promise<HandlerOutput> {
	return new Promise((resolve) => {
		let status = 200;
		let settled = false;
		const headers = new Map<string, unknown>();

		const finish = (payload: unknown) => {
			if (settled) return;
			settled = true;
			const envelope = (payload ?? {}) as Partial<HandlerOutput>;
			resolve({
				success: envelope.success ?? status < 400,
				message: envelope.message ?? "",
				result: envelope.result ?? null,
				status,
			});
		};

		const req = {
			user,
			clientSecret: user.uid,
			query: compact(input.query),
			body: compact(input.body),
			params: compact(input.params),
			headers: {},
			cookies: {},
		} as unknown as Request;

		const res: Record<string, unknown> = {
			headersSent: false,
			status(code: number) {
				status = code;
				return res;
			},
			json(payload: unknown) {
				finish(payload);
				return res;
			},
			send(payload: unknown) {
				finish(payload);
				return res;
			},
			end() {
				finish(undefined);
				return res;
			},
			setHeader(name: string, value: unknown) {
				headers.set(name.toLowerCase(), value);
				return res;
			},
			set(name: string, value: unknown) {
				headers.set(name.toLowerCase(), value);
				return res;
			},
			getHeader: (name: string) => headers.get(name.toLowerCase()),
			on: () => res,
			once: () => res,
			write: () => true,
		};

		Promise.resolve()
			.then(() => handler(req, res as unknown as Response))
			.catch((error: unknown) => {
				status = 500;
				finish({
					success: false,
					message: error instanceof Error ? error.message : String(error),
					result: null,
				});
			});
	});
}

/** Like invokeHandler, but returns the result or throws the handler's error message. */
export async function invokeForResult(
	handler: ExpressHandler,
	user: IUser,
	input: HandlerInput = {},
): Promise<unknown> {
	const output = await invokeHandler(handler, user, input);
	if (!output.success) {
		throw new Error(output.message || "Request failed");
	}
	return output.result;
}
