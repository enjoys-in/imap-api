import { UserSettingsEntity } from "@/factory/entities";
import { InjectRepository } from "@/factory/typeorm";

export const SYNC_SECTION = "sync";
export const SYNC_MINUTES = [0, 1, 5, 15] as const;

export type SyncMinutes = (typeof SYNC_MINUTES)[number];

export interface SyncSettings {
	everyMinutes: SyncMinutes;
}

export function cleanSyncSettings(input: unknown): SyncSettings {
	const value = (input as Partial<SyncSettings> | null | undefined)
		?.everyMinutes;
	if (!SYNC_MINUTES.includes(value as SyncMinutes)) {
		throw new Error(`"everyMinutes" must be one of ${SYNC_MINUTES.join(", ")}`);
	}
	return { everyMinutes: value as SyncMinutes };
}

class SyncFrequencyStore {
	private readonly known = new Map<number, SyncMinutes>();

	everyMs(connectionId: number): number {
		return (this.known.get(connectionId) ?? 0) * 60_000;
	}

	async load(connectionId: number): Promise<SyncSettings> {
		const row = await InjectRepository(UserSettingsEntity).findOne({
			where: { connection_id: connectionId, section: SYNC_SECTION },
		});
		const settings: SyncSettings = row
			? cleanSyncSettings(row.data)
			: { everyMinutes: 0 };
		this.known.set(connectionId, settings.everyMinutes);
		return settings;
	}

	async save(connectionId: number, input: unknown): Promise<SyncSettings> {
		const settings = cleanSyncSettings(input);
		await InjectRepository(UserSettingsEntity).upsert(
			{
				connection_id: connectionId,
				section: SYNC_SECTION,
				data: settings as never,
			},
			["connection_id", "section"],
		);
		this.known.set(connectionId, settings.everyMinutes);
		return settings;
	}
}

export const syncFrequencyStore = new SyncFrequencyStore();
