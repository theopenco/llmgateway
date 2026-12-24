import { logger } from "@llmgateway/logger";

import { getContentFilterSettings } from "./cached-queries.js";

/** A moderation call never waits longer than this for its settings. */
const SETTINGS_TIMEOUT_MS = 100;
const WARNING_INTERVAL_MS = 60_000;

let lastWarningAt: number | undefined;

export interface ModerationSettings {
	/** The `spreadModerationKeys` admin setting; see `moderation-key-spread.ts`. */
	spreadKeys: boolean;
	/** The `stopRateLimitedModeration` admin setting. */
	stopWhenRateLimited: boolean;
}

/** Test hook: warn again on the next failed read. */
export function resetModerationSettingsWarning(): void {
	lastWarningAt = undefined;
}

/**
 * Admin settings that change how OpenAI moderation is called. Everything is off
 * in a cached value from before a setting existed, and when the settings cannot
 * be read in time: moderation then runs as if nobody had set them. Read once
 * per call, retries included.
 */
export async function readModerationSettings(): Promise<ModerationSettings> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const settings = await Promise.race([
			getContentFilterSettings(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Content filter settings timed out")),
					SETTINGS_TIMEOUT_MS,
				);
			}),
		]);
		return {
			spreadKeys: settings.spreadModerationKeys === true,
			stopWhenRateLimited: settings.stopRateLimitedModeration === true,
		};
	} catch (error) {
		const now = Date.now();
		if (
			lastWarningAt === undefined ||
			now - lastWarningAt >= WARNING_INTERVAL_MS
		) {
			lastWarningAt = now;
			logger.warn("Moderation settings unavailable; treated as off", { error });
		}
		return { spreadKeys: false, stopWhenRateLimited: false };
	} finally {
		clearTimeout(timer);
	}
}
