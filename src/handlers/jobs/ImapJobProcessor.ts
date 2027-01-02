import { randomUUID } from "node:crypto";
import { Logging } from "@/logs";
import { AppEvents } from "@/utils/services/Events";
import { ImapFactory } from "../factory/ImapFactory";
import { getAuthenticatedImapService } from "../helpers/session.helper";
import { imapEventHub } from "../services/ImapEventHub";
import type { ImapService } from "../services/ImapService";
import { ImapStreamEvent } from "../services/ImapStreamEvent";
import {
	type MutationChange,
	type MutationResult,
	messageMutationService,
} from "../services/MessageMutationService";
import { type ImapJob, type ImapJobPayloads, ImapJobType } from "./types";

export interface JobOwner {
	email: string;
	connectionId: number;
}

function ownedBy(job: ImapJob, owner: JobOwner): boolean {
	const scope = job.payload as { userEmail?: string; connectionId?: number };
	return (
		Number(scope.connectionId) === Number(owner.connectionId) &&
		String(scope.userEmail ?? "").toLowerCase() === owner.email.toLowerCase()
	);
}

/**
 * ImapJobProcessor
 *
 * A lightweight in-process job queue for IMAP operations that are:
 *   - destructive (deletes, expunges)
 *   - bulk (move-all, mark-all)
 *   - heavy (global sync)
 *
 * These don't need an immediate HTTP response so the API returns a
 * `jobId` instantly and the work happens asynchronously. The owner
 * receives status updates on their event stream (job:status).
 *
 * Each account has its own queue, run one job at a time (they share one
 * IMAP connection); different accounts run in parallel up to
 * IMAP_JOB_CONCURRENCY, so one user's long job no longer blocks everyone.
 *
 * The queue is in-memory (Map). For production scale you can swap
 * the storage to Redis or BullMQ — the job dispatch API stays the same.
 */
// biome-ignore lint/complexity/noStaticOnlyClass: ImapJobProcessor.* is the job API used across the app; it owns the shared queues
export class ImapJobProcessor {
	private static jobs = new Map<string, ImapJob>();
	/** Pending job ids per account, oldest first. */
	private static queues = new Map<string, string[]>();
	/** Accounts with a job running right now. */
	private static running = new Set<string>();
	private static readonly concurrency = Math.max(
		1,
		Number(process.env.IMAP_JOB_CONCURRENCY) || 4,
	);

	private static accountOf(job: ImapJob): string {
		const scope = job.payload as { connectionId?: number; userEmail?: string };
		return scope.connectionId
			? `mid:${scope.connectionId}`
			: String(scope.userEmail ?? "").toLowerCase();
	}

	/**
	 * Enqueue a new background job and return its ID immediately.
	 */
	static dispatch<T extends ImapJobType>(
		type: T,
		payload: ImapJobPayloads[T],
	): ImapJob<T> {
		const job: ImapJob<T> = {
			id: randomUUID(),
			type,
			payload,
			status: "queued",
			createdAt: new Date(),
		};

		// Bound queue map to prevent unbounded memory growth
		if (ImapJobProcessor.jobs.size > 100) {
			ImapJobProcessor.cleanup(30 * 60 * 1000);
		}

		ImapJobProcessor.jobs.set(job.id, job as ImapJob);
		const account = ImapJobProcessor.accountOf(job as ImapJob);
		const pending = ImapJobProcessor.queues.get(account) ?? [];
		pending.push(job.id);
		ImapJobProcessor.queues.set(account, pending);

		// Emit internal event so callers can react
		AppEvents.emit("imap:job:queued", job);

		// Kick the processor (non-blocking)
		ImapJobProcessor.processNext();

		return job;
	}

	/**
	 * Get the current status of a job, only if `owner` dispatched it.
	 */
	static getJob(jobId: string, owner: JobOwner): ImapJob | undefined {
		const job = ImapJobProcessor.jobs.get(jobId);
		return job && ownedBy(job, owner) ? job : undefined;
	}

	/**
	 * List `owner`'s recent jobs, newest first.
	 */
	static listJobs(owner: JobOwner, limit = 50): ImapJob[] {
		const all = Array.from(ImapJobProcessor.jobs.values()).filter((job) =>
			ownedBy(job, owner),
		);
		return all
			.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
			.slice(0, Math.min(Math.max(1, limit), 200));
	}

	/**
	 * Clean up completed/failed jobs older than `maxAge` ms (default 1 hour).
	 */
	static cleanup(maxAgeMs = 60 * 60 * 1000): number {
		const cutoff = Date.now() - maxAgeMs;
		let removed = 0;
		for (const [id, job] of ImapJobProcessor.jobs) {
			if (
				(job.status === "completed" || job.status === "failed") &&
				job.createdAt.getTime() < cutoff
			) {
				ImapJobProcessor.jobs.delete(id);
				removed++;
			}
		}
		return removed;
	}

	// ──────────────────────────────────────────────
	// Internal processing loop
	// ──────────────────────────────────────────────

	/** Start jobs for idle accounts while there is spare capacity. */
	private static processNext(): void {
		for (const [account, pending] of ImapJobProcessor.queues) {
			if (ImapJobProcessor.running.size >= ImapJobProcessor.concurrency) {
				return;
			}
			if (ImapJobProcessor.running.has(account)) continue;
			const jobId = pending.shift();
			if (pending.length === 0) ImapJobProcessor.queues.delete(account);
			const job = jobId ? ImapJobProcessor.jobs.get(jobId) : undefined;
			if (!job) continue;
			ImapJobProcessor.running.add(account);
			void ImapJobProcessor.run(job).finally(() => {
				ImapJobProcessor.running.delete(account);
				setImmediate(() => ImapJobProcessor.processNext());
			});
		}
	}

	private static async run(job: ImapJob): Promise<void> {
		job.status = "processing";
		job.startedAt = new Date();
		ImapJobProcessor.emitStatus(job);

		try {
			const result = await ImapJobProcessor.execute(job);
			job.status = "completed";
			job.result = result;
			job.completedAt = new Date();
		} catch (err) {
			job.status = "failed";
			const message = (err as { message?: string } | null | undefined)?.message;
			job.error = message ?? String(err);
			job.completedAt = new Date();
			Logging.error(`[ImapJob] ${job.type} failed: ${job.error}`);
		}

		ImapJobProcessor.emitStatus(job);
	}

	/**
	 * Route a job to the correct handler.
	 */
	private static async execute(job: ImapJob): Promise<unknown> {
		const { type, payload } = job;

		switch (type) {
			case ImapJobType.DELETE_MESSAGES: {
				const p = payload as ImapJobPayloads[ImapJobType.DELETE_MESSAGES];
				const service = await ImapJobProcessor.getService(p);
				await service.deleteMessages(p.uids, p.mailbox);
				return ImapJobProcessor.settle(service, p, {
					reason: "delete",
					source: { path: p.mailbox, removed: p.uids },
					refreshQuota: true,
				});
			}

			case ImapJobType.DELETE_ALL_MESSAGES: {
				const p = payload as ImapJobPayloads[ImapJobType.DELETE_ALL_MESSAGES];
				const service = await ImapJobProcessor.getService(p);
				const removed = await service.deleteAllMessages(p.mailbox);
				return ImapJobProcessor.settle(service, p, {
					reason: "empty",
					source: { path: p.mailbox, removed },
					refreshQuota: true,
				});
			}

			case ImapJobType.MOVE_ALL_MESSAGES: {
				const p = payload as ImapJobPayloads[ImapJobType.MOVE_ALL_MESSAGES];
				const service = await ImapJobProcessor.getService(p);
				const moved = await service.moveAllMessages(p.fromMailbox, p.toMailbox);
				return ImapJobProcessor.settle(service, p, {
					reason: "move",
					source: { path: p.fromMailbox, removed: moved },
					target: { path: p.toMailbox, count: moved.length },
				});
			}

			case ImapJobType.MARK_ALL_READ: {
				const p = payload as ImapJobPayloads[ImapJobType.MARK_ALL_READ];
				const service = await ImapJobProcessor.getService(p);
				const flagged = await service.markAllAsRead(p.mailbox);
				return ImapJobProcessor.settle(service, p, {
					reason: "flags",
					source: { path: p.mailbox, flagged },
				});
			}

			case ImapJobType.MARK_ALL_UNREAD: {
				const p = payload as ImapJobPayloads[ImapJobType.MARK_ALL_UNREAD];
				const service = await ImapJobProcessor.getService(p);
				const flagged = await service.markAllAsUnread(p.mailbox);
				return ImapJobProcessor.settle(service, p, {
					reason: "flags",
					source: { path: p.mailbox, flagged },
				});
			}

			case ImapJobType.GLOBAL_SYNC: {
				const p = payload as ImapJobPayloads[ImapJobType.GLOBAL_SYNC];
				const service = await ImapJobProcessor.getService(p);
				return service.globalSync(p.userEmail);
			}

			case ImapJobType.EXPUNGE_MAILBOX: {
				const p = payload as ImapJobPayloads[ImapJobType.EXPUNGE_MAILBOX];
				const service = await ImapJobProcessor.getService(p);
				const found = await service.searchMessages(p.mailbox, {
					deleted: true,
				});
				const uids = Array.isArray(found) ? found : [];
				if (uids.length > 0) {
					await service.deleteMessages(uids, p.mailbox);
				}
				const settled = await ImapJobProcessor.settle(service, p, {
					reason: "delete",
					source: { path: p.mailbox, removed: uids },
					refreshQuota: true,
				});
				return { expunged: uids.length, ...settled };
			}

			case ImapJobType.BULK_FLAG_UPDATE: {
				const p = payload as ImapJobPayloads[ImapJobType.BULK_FLAG_UPDATE];
				const service = await ImapJobProcessor.getService(p);
				const mailbox = p.mailbox ?? "INBOX";
				if (p.addFlags?.length) {
					await service.setCustomFlags(p.uids, p.addFlags, mailbox);
				}
				if (p.removeFlags?.length) {
					await service.removeCustomFlags(p.uids, p.removeFlags, mailbox);
				}
				const settled = await ImapJobProcessor.settle(service, p, {
					reason: "flags",
					source: { path: mailbox, flagged: p.uids },
				});
				return { updated: p.uids.length, ...settled };
			}

			default:
				throw new Error(`Unknown job type: ${type}`);
		}
	}

	private static async getService(scope: {
		userEmail: string;
		connectionId?: number;
	}) {
		const service = await getAuthenticatedImapService(
			scope.userEmail,
			scope.connectionId,
		);
		if (!service) {
			throw new Error(
				`No active IMAP connection for "${scope.userEmail}". User must be logged in.`,
			);
		}
		return service;
	}

	private static async settle(
		imap: ImapService,
		scope: { userEmail: string; connectionId?: number },
		change: MutationChange,
	): Promise<Partial<MutationResult>> {
		if (!scope.connectionId) {
			return {};
		}
		return messageMutationService.settle(
			{
				imap,
				userEmail: scope.userEmail,
				connectionId: scope.connectionId,
			},
			change,
		);
	}

	/**
	 * Send job status to the owner's event stream only. (It used to go to
	 * every Socket.IO client, which leaked other users' jobs.)
	 */
	private static emitStatus(job: ImapJob) {
		try {
			const owner = (job.payload as { userEmail?: string }).userEmail;
			if (!owner) return;
			imapEventHub.publish(owner, ImapStreamEvent.JOB_STATUS, {
				id: job.id,
				type: job.type,
				status: job.status,
				error: job.error ?? null,
				createdAt: job.createdAt,
				startedAt: job.startedAt ?? null,
				completedAt: job.completedAt ?? null,
			});
		} catch {
			// Socket.IO might not be ready — swallow
		}
	}
}
