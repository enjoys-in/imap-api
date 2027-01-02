import { Logging } from "@/logs";
import { METADATA_KEYS } from "@helpers/constants";
import { InitializeCronJobs } from "@services/cron/scheduler";
import { CronExpression } from "../interfaces/cron-expression.interface";

/** Constructor of a class that holds @CronJob methods, flagged once its jobs are registered. */
type CronHost = { name: string; __cronInitialized?: boolean };

export const CronJob = (
	cronExpression: keyof typeof CronExpression,
	// Kept for API compatibility; the job name is not used by the scheduler.
	name?: string | null,
) => {
	return (target: object, key: string, descriptor: PropertyDescriptor) => {
		const original = descriptor.value;
		const host = target.constructor as CronHost;
		Logging.dev(`Cron Job added for : ${host.name}-${key}`, "notice");
		Reflect.defineMetadata(
			METADATA_KEYS.CRONJOB,
			CronExpression[cronExpression],
			target,
			key,
		);

		if (!host.__cronInitialized) {
			try {
				InitializeCronJobs(target.constructor);
				host.__cronInitialized = true;
			} catch (error) {
				Logging.dev(
					`Failed to initialize cron jobs: ${(error as Error).message}`,
					"error",
				);
			}
		}

		descriptor.value = (...args: unknown[]) => original(...args);
	};
};
