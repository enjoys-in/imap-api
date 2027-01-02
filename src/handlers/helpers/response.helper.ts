import type { Response } from "express";
import { CapabilityNotSupportedError } from "../services/CapabilityManager";
import { ImapExtensionError } from "../services/imapExtensions/errors";

/**
 * Sends a standardized success JSON response.
 */
export function sendSuccess(
	res: Response,
	result: unknown,
	message = "OK",
	statusCode = 200,
): void {
	res
		.status(statusCode)
		.json({
			message,
			result,
			success: true,
		})
		.end();
}

/**
 * Sends a standardized error JSON response.
 */
export function sendError(
	res: Response,
	error: unknown,
	defaultMessage = "Something went wrong",
	statusCode = 200,
): void {
	const message =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: defaultMessage;

	res
		.status(statusCode)
		.json({
			message,
			result: null,
			success: false,
		})
		.end();
}

/**
 * Sends an HTTP 202 Accepted response for background jobs.
 */
export function sendAccepted(
	res: Response,
	message: string,
	result: unknown,
): void {
	res
		.status(202)
		.json({
			message,
			result,
			success: true,
		})
		.end();
}

/**
 * sendError with the HTTP status an IMAP extension error calls for: the
 * status of an ImapExtensionError, 501 when the server lacks the capability,
 * otherwise sendError's default.
 */
export function sendExtensionError(res: Response, error: unknown): void {
	const status =
		error instanceof ImapExtensionError
			? error.status
			: error instanceof CapabilityNotSupportedError
				? 501
				: undefined;
	sendError(res, error, undefined, status);
}
