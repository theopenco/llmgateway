import { Decimal } from "decimal.js";

import type { ProviderModelMapping } from "@llmgateway/models";

/**
 * Cumulative Live session usage from `session.usage.updated` or
 * `session.closed`: billable seconds in total, split into active and paused
 * (standby) time.
 */
export interface LiveUsage {
	seconds: number;
	activeSeconds: number;
	pausedSeconds: number;
}

export type NormalizeLiveUsageResult =
	{ ok: true; usage: LiveUsage } | { ok: false; reason: string };

function readSeconds(
	value: unknown,
	allowFractions: boolean,
): number | null | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		(!allowFractions && !Number.isInteger(value)) ||
		value < 0
	) {
		return null;
	}
	return toMilliseconds(value);
}

/** Seconds without the noise of floating point arithmetic. */
function toMilliseconds(seconds: number): number {
	return Math.round(seconds * 1000) / 1000;
}

/** Fractional totals and their split are each rounded by the provider. */
const BREAKDOWN_TOLERANCE_SECONDS = 0.01;

/**
 * Strictly normalize a Live usage block. `seconds` is required; the active
 * and paused breakdown is optional, and when only part of it is reported the
 * rest of the total is attributed to the other side. A breakdown that does
 * not add up to the total fails rather than being billed. Alibaba reports
 * fractional seconds (`allowFractions`), OpenAI whole ones.
 */
export function normalizeLiveUsage(
	raw: unknown,
	allowFractions = false,
): NormalizeLiveUsageResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, reason: "missing usage object" };
	}
	const usage = raw as Record<string, unknown>;
	const seconds = readSeconds(usage.seconds, allowFractions);
	const active = readSeconds(usage.active_seconds, allowFractions);
	const paused = readSeconds(usage.paused_seconds, allowFractions);
	if (seconds === undefined) {
		return { ok: false, reason: "missing seconds" };
	}
	if (seconds === null || active === null || paused === null) {
		return { ok: false, reason: "malformed seconds" };
	}
	const pausedSeconds =
		paused ?? (active === undefined ? 0 : toMilliseconds(seconds - active));
	const activeSeconds = active ?? toMilliseconds(seconds - pausedSeconds);
	if (
		pausedSeconds < 0 ||
		activeSeconds < 0 ||
		Math.abs(activeSeconds + pausedSeconds - seconds) >
			BREAKDOWN_TOLERANCE_SECONDS
	) {
		return { ok: false, reason: "usage breakdown does not match seconds" };
	}
	return { ok: true, usage: { seconds, activeSeconds, pausedSeconds } };
}

export interface LivePriceSnapshot {
	activeHour?: string;
	standbyHour?: string;
}

export function buildLivePriceSnapshot(
	mapping: Pick<
		ProviderModelMapping,
		"inputAudioHourPrice" | "standbyAudioHourPrice"
	>,
): LivePriceSnapshot {
	return {
		activeHour: mapping.inputAudioHourPrice,
		standbyHour: mapping.standbyAudioHourPrice,
	};
}

/** Billable seconds not yet charged, split by rate. */
export interface LiveUsageIncrement {
	activeSeconds: number;
	pausedSeconds: number;
}

/**
 * The part of a cumulative snapshot not yet billed. The total is exact; the
 * paused share is capped by the total so rounding in the provider's split can
 * never bill more seconds than it reported.
 */
export function liveUsageIncrement(
	usage: LiveUsage,
	billed: LiveUsage,
): LiveUsageIncrement {
	const total = toMilliseconds(Math.max(0, usage.seconds - billed.seconds));
	const pausedSeconds = Math.min(
		total,
		toMilliseconds(Math.max(0, usage.pausedSeconds - billed.pausedSeconds)),
	);
	return {
		activeSeconds: toMilliseconds(total - pausedSeconds),
		pausedSeconds,
	};
}

export type PriceLiveUsageResult =
	| { ok: true; activeCost: Decimal; standbyCost: Decimal; totalCost: Decimal }
	| { ok: false; reason: string };

const SECONDS_PER_HOUR = 3600;

function priceSeconds(
	seconds: number,
	hourPrice: string | undefined,
): Decimal | null {
	if (seconds === 0) {
		return new Decimal(0);
	}
	if (hourPrice === undefined) {
		return null;
	}
	return new Decimal(hourPrice).times(seconds).dividedBy(SECONDS_PER_HOUR);
}

/**
 * Price billable seconds at the mapping's hourly active and standby rates.
 * A billable quantity without a configured price fails closed.
 */
export function priceLiveUsage(
	increment: LiveUsageIncrement,
	snapshot: LivePriceSnapshot,
): PriceLiveUsageResult {
	const activeCost = priceSeconds(increment.activeSeconds, snapshot.activeHour);
	if (!activeCost) {
		return { ok: false, reason: "no price configured for active time" };
	}
	const standbyCost = priceSeconds(
		increment.pausedSeconds,
		snapshot.standbyHour,
	);
	if (!standbyCost) {
		return { ok: false, reason: "no price configured for standby time" };
	}
	return {
		ok: true,
		activeCost,
		standbyCost,
		totalCost: activeCost.plus(standbyCost),
	};
}
