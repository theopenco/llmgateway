import { describe, expect, it, vi } from "vitest";

import { logger } from "@llmgateway/logger";

import { isNonBillableLog, logProcessEvent } from "./log-process-event.js";

import type { LogProcessEvent } from "./log-process-event.js";

describe("logProcessEvent", () => {
	it("writes the beginning of long model names and error texts", () => {
		const info = vi.spyOn(logger, "info").mockImplementation(() => {});
		const long = "a".repeat(100_000);
		logProcessEvent({
			logId: "log",
			requestedModel: long,
			usedModel: long,
			usedModelMapping: long,
			errorDetails: { statusCode: 500, statusText: "", responseText: long },
		} as LogProcessEvent);
		const [, fields] = info.mock.calls[0];
		info.mockRestore();
		expect(fields).toMatchObject({
			requestedModel: long.slice(0, 512),
			usedModel: long.slice(0, 512),
			usedModelMapping: long.slice(0, 512),
			errorDetails: { statusCode: 500, responseText: long.slice(0, 10_000) },
		});
	});
});

describe("isNonBillableLog", () => {
	it.each([
		[{}, true],
		[
			{ cost: 0, billingCost: "0", dataStorageCost: "0", webSearchCost: 0 },
			true,
		],
		[{ cost: null, billingCost: null }, true],
		[{ cost: 0.000001 }, false],
		[{ billingCost: "0.5" }, false],
		[{ dataStorageCost: "0.0001" }, false],
		[{ webSearchCost: 0.01 }, false],
		[{ cost: 0, realtimeSessionId: "session-id" }, false],
		[{ dataStorageCost: "not-a-number" }, false],
		[{ cost: Number.NaN }, false],
	])("%o -> %s", (fields, expected) => {
		expect(isNonBillableLog(fields)).toBe(expected);
	});
});
