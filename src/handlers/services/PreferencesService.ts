import { isDeepStrictEqual } from "node:util";
import { AppDataSource } from "@/app/config/Datasource";
import { AccountPreferencesEntity } from "@/factory/entities";
import type { Request, Response } from "express";
import { requireIdentity } from "../helpers/mailbox.helper";
import {
	InvalidPreferencesError,
	type PreferenceObject,
	assertPreferencesFit,
	mergePreferences,
	readPreferencePatch,
} from "../helpers/preferences.helper";
import { sendError, sendSuccess } from "../helpers/response.helper";
import { imapEventHub } from "./ImapEventHub";
import { ImapStreamEvent } from "./ImapStreamEvent";

export interface StoredPreferences {
	settings: PreferenceObject;
	revision: number;
}

export class PreferencesService {
	async load(connectionId: number): Promise<StoredPreferences> {
		const row = await AppDataSource.getRepository(
			AccountPreferencesEntity,
		).findOneBy({ connection_id: connectionId });
		return { settings: row?.settings ?? {}, revision: row?.revision ?? 0 };
	}

	async merge(
		connectionId: number,
		patch: PreferenceObject,
	): Promise<{ revision: number; changed: boolean }> {
		return AppDataSource.transaction(async (manager) => {
			await manager.query(
				`INSERT INTO "account_preferences" ("connection_id") VALUES ($1) ON CONFLICT DO NOTHING`,
				[connectionId],
			);
			const row = await manager.findOneOrFail(AccountPreferencesEntity, {
				where: { connection_id: connectionId },
				lock: { mode: "pessimistic_write" },
			});
			const settings = mergePreferences(row.settings, patch);
			if (isDeepStrictEqual(settings, row.settings)) {
				return { revision: row.revision, changed: false };
			}
			assertPreferencesFit(settings);
			row.settings = settings;
			row.revision += 1;
			await manager.save(row);
			return { revision: row.revision, changed: true };
		});
	}

	async get(req: Request, res: Response) {
		try {
			const { connectionId } = requireIdentity(req);
			return sendSuccess(res, await this.load(connectionId));
		} catch (error) {
			return sendError(res, error);
		}
	}

	async update(req: Request, res: Response) {
		try {
			const { email, connectionId } = requireIdentity(req);
			const patch = readPreferencePatch(req.body?.settings);
			const { revision, changed } = await this.merge(connectionId, patch);
			if (changed) {
				imapEventHub.publish(email, ImapStreamEvent.PREFERENCES_CHANGE, {
					revision,
				});
			}
			return sendSuccess(res, { revision }, "Settings saved");
		} catch (error) {
			const status = error instanceof InvalidPreferencesError ? 422 : 500;
			return sendError(res, error, "The settings could not be saved", status);
		}
	}
}

export const preferencesService = new PreferencesService();
