import { Logging } from "@/logs";
import type { Request, Response } from "express";
import { requireIdentity } from "../../helpers/mailbox.helper";
import { sendError, sendSuccess } from "../../helpers/response.helper";
import { type FilterSection, filterSettingsStore } from "./FilterSettingsStore";
import { serverFiltersEnabled } from "./MailFilterEngine";
import { filterWatchInterval } from "./MailFilterWatcher";
import { hasActiveFilters } from "./filterPlan";

/**
 * GET/PUT /settings/{rules,junk,screener,muted} and GET /settings/filters
 * (every filter section plus whether the server applies them). Routed from
 * UserSettingsService so the existing /settings/:section routes serve them.
 */

const SAVED: Record<FilterSection, string> = {
	rules: "Rules saved",
	junk: "Junk settings saved",
	screener: "Screener saved",
	muted: "Muted conversations saved",
};

export function serverFilteringStatus() {
	const intervalMs = filterWatchInterval();
	return {
		enabled: serverFiltersEnabled(),
		/** True when filters also run with no AirSend tab open. */
		background: intervalMs > 0,
		intervalMs,
	};
}

export class FilterSettingsService {
	async get(req: Request, res: Response, section: FilterSection | "filters") {
		try {
			const { connectionId } = requireIdentity(req);
			const settings = await filterSettingsStore.load(connectionId);
			if (section !== "filters") return sendSuccess(res, settings[section]);
			const { stored } = settings;
			return sendSuccess(res, {
				serverFiltering: serverFilteringStatus(),
				rules: stored.rules ? settings.rules : null,
				junk: stored.junk ? settings.junk : null,
				screener: stored.screener ? settings.screener : null,
				muted: stored.muted ? settings.muted : null,
			});
		} catch (error) {
			return sendError(res, error);
		}
	}

	/** Filter sections are always replaced (the screener queue is merged). */
	async update(req: Request, res: Response, section: FilterSection) {
		try {
			const { connectionId } = requireIdentity(req);
			const saved = await filterSettingsStore.save(
				connectionId,
				section,
				req.body,
			);
			const settings = await filterSettingsStore.load(connectionId);
			if (hasActiveFilters(settings)) {
				await filterSettingsStore.ensureMark(connectionId).catch((error) => {
					Logging.dev(
						`[MailFilters] ${connectionId}: mark: ${error?.message}`,
						"error",
					);
				});
			}
			return sendSuccess(res, saved, SAVED[section]);
		} catch (error) {
			return sendError(res, error);
		}
	}
}

export const filterSettingsService = new FilterSettingsService();
