import { describe, expect, it } from "vitest";

import { getFinishReasonFromError } from "@/chat/tools/get-finish-reason-from-error.js";

import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	platformEmbeddedErrorMessage,
	providerAccountErrorResponse,
} from "./provider-account-errors.js";

function respond(
	status: number,
	message: string,
	opts: { byok?: boolean; headers?: Record<string, string> } = {},
) {
	const responseText = JSON.stringify({ error: { message } });
	return providerAccountErrorResponse({
		provider: "openai",
		status,
		statusText: "",
		responseText,
		upstreamHeaders: new Headers(opts.headers),
		finishReason: getFinishReasonFromError(status, responseText),
		credentialSource: opts.byok ? "byok" : "platform",
	});
}

describe("platformEmbeddedErrorMessage", () => {
	it.each([
		["openai", null],
		["quartz", "The upstream provider rejected this request."],
	])(
		"excuses the customer's names only for a shown provider: %s",
		(provider, message) => {
			const error = {
				type: "invalid_request_error",
				message: "Unknown field 'billing'",
			};

			expect(
				platformEmbeddedErrorMessage({
					provider,
					error,
					responseText: JSON.stringify({ error }),
					credentialSource: "platform",
					request: { billing: 1 },
				}),
			).toBe(message);
		},
	);
});

describe("providerAccountErrorResponse", () => {
	it.each([
		"API key expired. Please renew the API key.",
		"Your API key has been invalidated.",
		"This organization has been disabled.",
		"Billing hard limit has been reached",
		"You exceeded your current quota, please check your plan",
		"Your account is not active, please check your billing details",
		"You have reached your specified API usage limits.",
		"You have reached your specified workspace API usage limits.",
		"Access denied, please make sure your account is in good standing.",
		"Please enable billing on your project in Google AI Studio.",
		"This API method requires billing to be enabled.",
		"Your credit balance is too low to access the Anthropic API.",
	])("reads a 400 as an account error: %s", (message) => {
		expect(respond(400, message)).toMatchObject({
			status: 502,
			body: { error: { message: PLATFORM_PROVIDER_ERROR_MESSAGE } },
		});
		expect(respond(400, message, { byok: true })).toMatchObject({
			status: 502,
			body: {
				error: {
					code: "provider_key_error",
					message: expect.stringContaining(message),
				},
			},
		});
	});

	it.each([
		[{ "retry-after": "5" }, "5"],
		[{ "retry-after-ms": "1500" }, "2"],
		[{ "retry-after": "3600" }, "55"],
		[{ "retry-after": "0" }, "30"],
		[undefined, "30"],
	])("bounds Retry-After for upstream headers %j", (headers, expected) => {
		expect(respond(429, "slow down", { headers })?.headers).toEqual({
			"Retry-After": expected,
		});
	});

	it("leaves real client errors and an own key's 404 alone", () => {
		expect(respond(400, "Invalid value for 'input'")).toBeNull();
		expect(respond(422, "Unprocessable input")).toBeNull();
		expect(respond(404, "Model not found", { byok: true })).toBeNull();
	});
});
