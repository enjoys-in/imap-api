export type PreferenceValue =
	| string
	| number
	| boolean
	| null
	| PreferenceValue[]
	| PreferenceObject;

export interface PreferenceObject {
	[key: string]: PreferenceValue;
}

export class InvalidPreferencesError extends Error {}

export const PREFERENCE_SECTIONS: ReadonlySet<string> = new Set([
	"general",
	"ui",
	"account",
	"mail",
	"inbox",
	"security",
	"templates",
	"folders",
	"shortcuts",
	"ai",
]);

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 10;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);

export function isPreferenceObject(value: unknown): value is PreferenceObject {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertStorable(value: unknown, path: string, depth: number): void {
	if (depth > MAX_DEPTH)
		throw new InvalidPreferencesError(`"${path}" is nested too deeply`);
	if (typeof value === "string") {
		if (value.includes("\u0000")) {
			throw new InvalidPreferencesError(
				`"${path}" contains a character that cannot be stored`,
			);
		}
		return;
	}
	if (value === null || typeof value === "boolean") return;
	if (typeof value === "number" && Number.isFinite(value)) return;
	if (Array.isArray(value)) {
		value.forEach((entry, index) =>
			assertStorable(entry, `${path}.${index}`, depth + 1),
		);
		return;
	}
	if (isPreferenceObject(value)) {
		for (const [key, entry] of Object.entries(value)) {
			if (FORBIDDEN_KEYS.has(key) || key.includes("\u0000")) {
				throw new InvalidPreferencesError(
					`"${path}" has a key that is not allowed`,
				);
			}
			assertStorable(entry, `${path}.${key}`, depth + 1);
		}
		return;
	}
	throw new InvalidPreferencesError(`"${path}" is not a valid setting`);
}

export function readPreferencePatch(input: unknown): PreferenceObject {
	if (!isPreferenceObject(input)) {
		throw new InvalidPreferencesError("Settings must be an object");
	}
	for (const [section, value] of Object.entries(input)) {
		if (!PREFERENCE_SECTIONS.has(section)) {
			throw new InvalidPreferencesError(
				`Unknown settings section "${section.slice(0, 40)}"`,
			);
		}
		if (value !== null && !isPreferenceObject(value)) {
			throw new InvalidPreferencesError(`"${section}" must be an object`);
		}
		assertStorable(value, section, 1);
	}
	return input;
}

export function mergePreferences(
	current: PreferenceObject,
	patch: PreferenceObject,
): PreferenceObject {
	const next: PreferenceObject = { ...current };
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) {
			delete next[key];
		} else if (isPreferenceObject(value)) {
			const base = next[key];
			next[key] = mergePreferences(isPreferenceObject(base) ? base : {}, value);
		} else {
			next[key] = value;
		}
	}
	return next;
}

export function assertPreferencesFit(settings: PreferenceObject): void {
	if (Buffer.byteLength(JSON.stringify(settings)) > MAX_BYTES) {
		throw new InvalidPreferencesError("These settings are too large to save");
	}
}
