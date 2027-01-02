import * as fs from "node:fs";
import * as path from "node:path";
import { Logging } from "@/logs";
import type { NextFunction, Request, Response } from "express";
import { type ContextRunner, validationResult } from "express-validator";
import type { Observable } from "rxjs";
import helpers from "../helpers";
import type {
	FileHandler,
	FileUploadOptions,
} from "../interfaces/fileupload.interface";
import { HttpStatusCode } from "../interfaces/httpCode.interface";

/** The files express-fileupload puts on `req.files`, keyed by form field name. */
type UploadedFiles = Record<string, FileHandler[] | FileHandler>;

/** The part of an Express response these decorators use, without the app's typed `json` body. */
interface JsonResponder {
	status(code: number): JsonResponder;
	json(body: unknown): unknown;
}

/**
 * Redirects the user to the specified URL.
 *
 * @param {string} url - The URL to redirect to.
 * @return {Function} - A decorator function that redirects the user to the specified URL.
 */
export function Redirect(url: string) {
	return (
		target: object,
		propertyKey: string,
		descriptor: PropertyDescriptor,
	) => {
		const originalMethod = descriptor.value;

		descriptor.value = (req: Request, res: Response, next: NextFunction) => {
			res.redirect(url);
		};

		return descriptor;
	};
}
/**
 * A decorator function that sets the HTTP status code for a route handler.
 *
 * @param {number} statusCode - The HTTP status code to set.
 * @return {Function} - A decorator function that sets the HTTP status code for a route handler.
 */
export function HttpStatus<T extends keyof typeof HttpStatusCode | number>(
	statusCode: T,
) {
	return (
		target: object,
		propertyKey: string,
		descriptor: PropertyDescriptor,
	) => {
		const originalMethod = descriptor.value;

		descriptor.value = function (
			req: Request,
			res: Response,
			next: NextFunction,
		) {
			if (typeof statusCode === "string") {
				res.status(HttpStatusCode[statusCode]);
				return originalMethod.call(this, req, res, next);
			}
			res.status(statusCode);
			return originalMethod.call(this, req, res, next);
		};

		return descriptor;
	};
}

/**
 * Returns a decorator function that delays the response using the provided delay function.
 * @UseDelay((req, res, next) => {
    console.log('Interceptor called');
    return new Observable(observer => {
      // Perform some asynchronous operation
      setTimeout(() => {
        console.log('Interceptor completed');
        observer.next();
        observer.complete();
      }, 3000);
    });
  })
 * @param {Function} delayFunc - The function that introduces the delay.
 * @return {Function} The decorator function for delaying the response.
 */
export function UseDelayResponse(
	delayFunc: (
		req: Request,
		res: Response,
		next: () => void,
	) => Observable<unknown>,
) {
	Logging.dev("Delay in Response is Initiated");
	return (target: object, key: string, descriptor: PropertyDescriptor) => {
		const originalMethod = descriptor.value;
		descriptor.value = function (
			req: Request,
			res: Response,
			next: () => void,
		) {
			delayFunc(req, res, next).subscribe(() => {
				originalMethod.apply(this, [req, res, next]);
			});
		};
		return descriptor;
	};
}
/**
 * Returns a function decorator that handles file upload operations.
 *
 * @param {FileUploadOptions} data - Optional data for file uploads.
 * @return {Function} The decorated function for file upload handling.
 */
export function UploadFile(data?: FileUploadOptions) {
	return (target: object, key: string, descriptor: PropertyDescriptor) => {
		const originalMethod = descriptor.value;
		descriptor.value = function (
			req: Request,
			res: JsonResponder,
			next: () => void,
		) {
			const uploadDirPath = helpers.CreatePath(
				data?.uploadDirPath || "public/uploads",
			);
			fs.mkdirSync(uploadDirPath, { recursive: true });
			const FilesArray: object[] = [];
			try {
				const files = req.files as UploadedFiles | undefined;
				if (!files || Object.keys(files).length === 0) {
					Logging.dev("No files found for upload.", "error");
					return next();
				}
				const filetack = files.filetack;
				if (Array.isArray(filetack)) {
					for (const file of filetack) {
						const renameFile = file.name.replace(/\s+/g, "").trim();
						file.mv(
							`${path.join(uploadDirPath, renameFile)}`,
							async (err: unknown) => {
								if (err) throw new Error(String(err));
								const id = helpers.Md5Checksum(Date.now().toString());
								const key = helpers.SimpleHash();
								const extenstion = file.name.split(".")[1];
								const createInfo = { id, key, ...file, extenstion };
								FilesArray.push(createInfo);
								req.body.uploadedFiles = FilesArray;
								return next();
							},
						);
					}
				} else {
					const renameFile = filetack.name.replace(/\s+/g, "").trim();
					filetack.mv(
						`${path.join(uploadDirPath, renameFile)}`,
						async (err: unknown) => {
							if (err) throw new Error(String(err));
							const id = helpers.Md5Checksum(Date.now().toString());
							const key = helpers.SimpleHash();
							const extenstion = filetack.name.split(".")[1];
							const createInfo = { id, key, ...filetack, extenstion };
							FilesArray.push(createInfo);
							req.body.uploadedFiles = FilesArray;
							return next();
						},
					);
				}
			} catch (error) {
				return res.json({
					success: false,
					message: (error as Error).message,
					result: null,
				});
			}
			originalMethod.call(this, req, res, next);
		};
		return descriptor;
	};
}
/**
 * Throttles the API calls based on the specified delay.
 *
 * @param {number} delay - The delay in milliseconds for throttling.
 * @return {Function} The throttled function for API calls.
 */
export function ThrottleApi(delay: number) {
	Logging.dev("Response Throttling in API is Enabled");
	let lastExecution = 0;
	return (target: object, key: string, descriptor: PropertyDescriptor) => {
		const originalMethod = descriptor.value;
		descriptor.value = async function (...args: unknown[]) {
			const now = Date.now();
			if (now - lastExecution >= delay) {
				lastExecution = now;
				return originalMethod.apply(this, args);
			}
			console.log(`Method ${key} throttled.`);
		};
	};
}
/**
 * A decorator function that adds validation logic to the target method.
 *
 * @param {ContextRunner[]} validations - Array of validation rules to apply.
 * @returns {PropertyDescriptor} The updated property descriptor with validation logic.
 */
export function Validate(validations: ContextRunner[]) {
	return (target: object, key: string, descriptor: PropertyDescriptor) => {
		const originalMethod = descriptor.value;

		descriptor.value = async function (
			req: Request,
			res: JsonResponder,
			next: () => void,
		) {
			try {
				await Promise.all(validations.map((rule) => rule.run(req)));

				const errors = validationResult(req);
				if (!errors.isEmpty()) {
					const formattedErrors = errors.formatWith((x) => x.msg).array();
					return res.status(422).json({
						message: "Validation Error",
						result: formattedErrors,
						success: false,
					});
				}
				return await originalMethod.apply(this, [req, res, next]);
			} catch (error) {
				return res.status(500).json({
					message: "Internal Server Error",
					error: (error as Error).message,
					success: false,
				});
			}
		};

		return descriptor;
	};
}
