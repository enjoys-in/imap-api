import { METADATA_KEYS } from "@utils/helpers/constants";
import type { CronExpression } from "@utils/interfaces/cron-expression.interface";
import cron from "node-cron";
export class Scheduler {
	private static _instance: Scheduler;
	private constructor() {}
	public static forRoot(): Scheduler {
		if (!Scheduler._instance) {
			Scheduler._instance = new Scheduler();
		}
		return Scheduler._instance;
	}
	addJob(
		cronExpression: CronExpression,
		callback: () => void,
		options?: cron.ScheduleOptions,
	): cron.ScheduledTask {
		return cron.schedule(cronExpression, callback, options);
	}
	getJobs(): Map<string, cron.ScheduledTask> {
		return cron.getTasks();
	}
	validate(cronExpression: string): boolean {
		return cron.validate(cronExpression);
	}
}
type CronTask = Parameters<typeof cron.schedule>[1];
export function InitializeCronJobs(targetClass: {
	prototype: Record<string, CronTask>;
}) {
	const methods = Object.getOwnPropertyNames(targetClass.prototype);
	for (const methodName of methods) {
		const cronSchedule = Reflect.getMetadata(
			METADATA_KEYS.CRONJOB,
			targetClass.prototype,
			methodName,
		);
		if (cronSchedule) {
			cron.schedule(cronSchedule, targetClass.prototype[methodName]);
			console.log(
				`Cron job scheduled for method ${methodName} with schedule ${cronSchedule}`,
			);
		}
	}
}
