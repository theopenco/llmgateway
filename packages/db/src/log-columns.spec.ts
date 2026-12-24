import { describe, expect, it } from "vitest";

import {
	fitLogColumns,
	toIndexedText,
	withoutLogPayload,
} from "./log-columns.js";

import type { LogInsertData } from "./types.js";

const long = "é".repeat(100_000);

function row(values: Record<string, unknown>): LogInsertData {
	return { requestedModel: "m", usedModel: "m", ...values } as LogInsertData;
}

describe("toIndexedText", () => {
	it("keeps text that fits", () => {
		const text = "a".repeat(512);
		expect(toIndexedText(text)).toBe(text);
	});

	it("shortens longer text the same way each time", () => {
		const text = "a".repeat(8_000);
		expect(toIndexedText(text)).toHaveLength(512);
		expect(toIndexedText(text)).toBe(toIndexedText(text));
		expect(toIndexedText(toIndexedText(text))).toBe(toIndexedText(text));
	});

	it("keeps different texts with the same beginning apart", () => {
		const start = "a".repeat(8_000);
		expect(toIndexedText(`${start}1`)).not.toBe(toIndexedText(`${start}2`));
	});
});

describe("fitLogColumns", () => {
	it.each([
		["12", "12"],
		[12.5, "12.5"],
		["123456789012345678901234567890", "123456789012345678901234567890"],
		["1e3", "1000"],
		["abc", null],
		["", null],
		["NaN", null],
		["Infinity", null],
		[Number.NaN, null],
		[true, null],
		[{ total: 1 }, null],
		[null, null],
	])("stores the token count %j as %j", (value, stored) => {
		expect(fitLogColumns(row({ promptTokens: value }))).toMatchObject({
			promptTokens: stored,
		});
	});

	it("leaves out columns the row does not set", () => {
		expect(fitLogColumns(row({}))).not.toHaveProperty("promptTokens");
	});

	it("keeps the storage cost a number", () => {
		expect(fitLogColumns(row({ dataStorageCost: "Infinity" }))).toMatchObject({
			dataStorageCost: "0",
		});
	});

	it("shortens the model name and error text of a rejected request", () => {
		const details = {
			statusCode: 400,
			statusText: "",
			responseText: long,
			message: long,
			nested: { long },
		};
		const stored = fitLogColumns(
			row({
				finishReason: "client_error",
				usedProvider: "llmgateway",
				requestedModel: long,
				errorDetails: { ...details, cause: long },
				internalErrorDetails: details,
			}),
		);
		expect(stored.requestedModel).toBe(toIndexedText(long));
		expect(stored.errorDetails?.responseText).toHaveLength(10_000);
		expect(stored.errorDetails?.cause).toHaveLength(10_000);
		expect(stored.errorDetails).toHaveProperty("message.length", 10_000);
		expect(stored.errorDetails).toHaveProperty("nested.length", 10_000);
		expect(stored.internalErrorDetails).toHaveProperty(
			"responseText.length",
			10_000,
		);
	});

	it.each(["stop", "client_error"])(
		"keeps the requested model in full when a provider answered with %s",
		(finishReason) => {
			const stored = fitLogColumns(
				row({ finishReason, usedProvider: "custom", requestedModel: long }),
			);
			expect(stored.requestedModel).toBe(long);
		},
	);
});

describe("withoutLogPayload", () => {
	it("keeps what billing needs and bounds the rest", () => {
		const stored = withoutLogPayload(
			row({
				id: "a",
				cost: 0.01,
				promptTokens: "5",
				finishReason: "upstream_error",
				messages: [long],
				responseFormat: { schema: long },
				dataStorageCost: "0.5",
				errorDetails: { statusCode: 500, statusText: "", responseText: long },
			}),
		);
		expect(stored).toMatchObject({
			id: "a",
			cost: 0.01,
			promptTokens: "5",
			dataStorageCost: "0",
		});
		expect(JSON.stringify(stored).length).toBeLessThan(20_000);
	});
});
