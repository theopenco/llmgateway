import { deriveStabilityMetrics } from "./stability-metrics.js";

import type { StabilityCounts } from "./stability-metrics.js";

/** Hours of the hourly rollup judged, the hour in progress included. */
export const FAILING_CREDENTIAL_WINDOW_HOURS = 4;
/** Error rate (percent, client errors excluded) at which a credential is failing. */
export const FAILING_CREDENTIAL_ERROR_RATE = 90;
/** Fewer requests than this in the window is noise, not a broken credential. */
export const FAILING_CREDENTIAL_MIN_REQUESTS = 10;

const HOUR_MS = 60 * 60 * 1000;

/** Start of the oldest hourly bucket in the window. */
export function failingCredentialWindowStart(now: Date = new Date()): Date {
	const currentHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
	const offsetMs = (FAILING_CREDENTIAL_WINDOW_HOURS - 1) * HOUR_MS;
	return new Date(currentHour - offsetMs);
}

/** A period in which a credential's requests were left out of error alerts. */
export interface ErrorAlertExclusion {
	/** ISO-8601, inclusive. */
	from: string;
	/** ISO-8601, exclusive; null while the exclusion is still on. */
	until: string | null;
}

interface ErrorAlertExclusionState {
	excludeFromErrorAlerts: boolean;
	errorAlertExclusions: ErrorAlertExclusion[] | null;
}

// Minute history is kept 30 days, so no older period can be asked for again.
const ERROR_ALERT_EXCLUSION_RETENTION_MS = 30 * 24 * HOUR_MS;

/**
 * Turns the exclusion on or off at `at`, keeping the earlier periods for as
 * long as a minute they cover can be replayed.
 */
export function withErrorAlertExclusion(
	current: ErrorAlertExclusionState,
	exclude: boolean,
	at: Date,
): ErrorAlertExclusionState {
	if (current.excludeFromErrorAlerts === exclude) {
		return {
			excludeFromErrorAlerts: exclude,
			errorAlertExclusions: current.errorAlertExclusions,
		};
	}
	const now = at.toISOString();
	const oldest = at.getTime() - ERROR_ALERT_EXCLUSION_RETENTION_MS;
	const periods = (current.errorAlertExclusions ?? []).filter(
		(period) => period.until === null || Date.parse(period.until) > oldest,
	);
	return {
		excludeFromErrorAlerts: exclude,
		errorAlertExclusions: exclude
			? [...periods, { from: now, until: null }]
			: periods.map((period) =>
					period.until === null ? { ...period, until: now } : period,
				),
	};
}

/** The credential's stability metrics when it is failing, otherwise null. */
export function getFailingCredentialRate(counts: StabilityCounts) {
	const { requestCount, errorsCount, errorRate } =
		deriveStabilityMetrics(counts);
	if (
		errorRate === null ||
		requestCount < FAILING_CREDENTIAL_MIN_REQUESTS ||
		errorRate < FAILING_CREDENTIAL_ERROR_RATE
	) {
		return null;
	}
	return { requestCount, errorsCount, errorRate };
}
