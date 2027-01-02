import { Logging } from "@/logs";
import { yellow } from "colorette";
import type { LoggingLevel } from "../interfaces/logs.interface";

export const Log = (message: string, type: LoggingLevel = "info") => {
	return (target: object, key: string, descriptor: PropertyDescriptor) => {
		const original = descriptor.value;

		descriptor.value = (...args: unknown[]) => {
			Logging.dev(`${yellow(`[${key}]`)} ${message}`, type);
		};
	};
};
