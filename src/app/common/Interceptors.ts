import type { Application, NextFunction, Request, Response } from "express";

import { Logging } from "@/logs";
import type { InterceptorsSettings } from "@/utils/interfaces";
import { HttpException } from "@enjoys/exception";

const ORIGINAL_RESPONSE = { response: { info: "Interceptor Response" } };
export class Interceptor {
	private static app: Application;
	private myResponse: Record<string, unknown>;
	constructor(
		private app: Application,
		private settings: InterceptorsSettings,
	) {
		Interceptor.app = app;
		this.myResponse = settings.response;
		if (settings.isEnable) {
			this.InterceptResponse();
		}
	}
	private InterceptResponse() {
		Logging.dev("Modifying Response using Interceptor");
		Interceptor.app.use((req: Request, res: Response, next: NextFunction) => {
			try {
				const oldJSON = res.json;
				res.json = (data) => {
					if (data && typeof data.then === "function") {
						return data
							.then((resData: unknown) => {
								res.json = oldJSON;

								return oldJSON.call(res, resData);
							})
							.catch((error: unknown) => {
								next(error);
							});
					}
					// Only plain objects get the extra fields, on a copy: null, arrays and
					// primitives pass through, and callers' (possibly cached) objects stay untouched.
					const isPlainObject =
						data !== null &&
						typeof data === "object" &&
						!Array.isArray(data) &&
						!Buffer.isBuffer(data);
					return oldJSON.call(
						res,
						isPlainObject ? { ...data, ...this.myResponse } : data,
					);
				};
				next();
			} catch (error) {
				throw new HttpException({
					name: "PAYLOAD_TOO_LARGE",
					message: "Something Went Wrong with Intercepting the Response",
					stack: error,
				});
			}
		});
	}

	public static useInterceptors(
		app: Application,
		settings: { response: Record<string, unknown>; isEnable?: boolean } = {
			...ORIGINAL_RESPONSE,
			isEnable: false,
		},
	) {
		if (!Interceptor.app) {
			new Interceptor(app, settings);
			return Interceptor;
		}
		return Interceptor;
	}
}
