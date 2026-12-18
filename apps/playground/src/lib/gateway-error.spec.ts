import { describe, expect, it } from "vitest";

import { isInsufficientCreditsError } from "@/lib/credit-error";
import {
	describeGatewayError,
	toLoungeErrorMessage,
} from "@/lib/gateway-error";
import { getErrorMessage } from "@/lib/utils";

describe("toLoungeErrorMessage", () => {
	it.each([
		"Organization Ab12Cd34 has insufficient credits",
		"No API key set for provider and organization has insufficient credits",
	])("never shows an organization id: %s", (message) => {
		const friendly = toLoungeErrorMessage(message);
		expect(friendly).toBe(
			"This organization is out of credits. Add credits or switch to another organization.",
		);
		expect(isInsufficientCreditsError(undefined, friendly)).toBe(true);
	});

	it.each([
		"Unauthorized: Invalid LLMGateway API token. The token could not be found. Go to the LLMGateway 'API Keys' page to generate a new token.",
		"Missing API key",
	])("hides API key copy: %s", (message) => {
		expect(toLoungeErrorMessage(message)).toBe(
			"Lounge lost access to this organization. Reload the page and try again.",
		);
	});

	it("keeps other errors", () => {
		expect(toLoungeErrorMessage("Rate limit exceeded")).toBe(
			"Rate limit exceeded",
		);
	});
});

describe("gateway errors shown in Lounge", () => {
	it("rewrites a streamed gateway error", () => {
		const error = Object.assign(new Error("Payment Required"), {
			status: 402,
			responseBody: JSON.stringify({
				error: { message: "Organization Ab12Cd34 has insufficient credits" },
			}),
		});
		expect(describeGatewayError(error, "failed")).toEqual({
			message:
				"This organization is out of credits. Add credits or switch to another organization.",
			status: 402,
		});
	});

	it("reports the last attempt of a retried failure", () => {
		const lastError = Object.assign(new Error("Service Unavailable"), {
			responseBody: JSON.stringify({
				error: { message: "No provider is available for this model" },
			}),
		});
		const retried = Object.assign(
			new Error("Failed after 3 attempts. Last error: Service Unavailable"),
			{ lastError },
		);
		expect(describeGatewayError(retried, "failed").message).toBe(
			"No provider is available for this model",
		);
	});

	it("rewrites an API error body", () => {
		expect(
			getErrorMessage({
				error: "Organization Ab12Cd34 has insufficient credits",
			}),
		).not.toContain("Ab12Cd34");
	});
});
