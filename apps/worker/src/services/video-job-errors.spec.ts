import { describe, expect, test } from "vitest";

import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "@llmgateway/shared/provider-errors";

import { platformVideoJobError } from "./video-job-errors.js";

describe("platformVideoJobError", () => {
	const neutral = {
		code: "upstream_error",
		message: PLATFORM_PROVIDER_ERROR_MESSAGE,
	};

	test.each([
		{ code: "RESOURCE_EXHAUSTED", message: "Could not be served" },
		{ code: "429", message: "Slow down" },
		{ code: "RESOURCE_EXHAUSTED", message: "Try again" },
		{ code: "Throttling.RateQuota", message: "Requests throttled" },
		{ code: "InvalidApiKey", message: "Invalid key" },
		{ code: "AccountOverdueError", message: "Payment is overdue" },
		{ code: "InternalServiceError", message: "Something went wrong" },
		{ code: "InternalError.Algo", message: "Something went wrong" },
		{ message: "Your credit balance is too low" },
		{ message: "insufficient balance" },
		{ message: "Rate limit reached, try again in 20s" },
		{ message: "usage limit exceeded" },
		{ message: "login fail: Please carry the API secret key" },
		{ message: "Internal server error" },
		{ message: "Service temporarily unavailable" },
		{ code: "SystemError", message: "Please contact support" },
		{ message: "unknown error" },
		{ message: "request timeout" },
		{ message: "502 Bad Gateway" },
		{ message: "Request failed with status code 403" },
		{ message: "Upstream returned 401 Unauthorized" },
		{ message: "Authentication failed" },
		{ message: "Permission denied" },
		{ message: "Invalid token" },
		{ message: "rate_limit_exceeded" },
		{ message: "429 RESOURCE_EXHAUSTED" },
		{ message: "Balance not enough" },
		{ message: "User is locked. Reason: Exhausted balance." },
		{ message: '{"error":{"code":"insufficient_quota","message":"Failed"}}' },
		{ message: "Video generation failed\nAccount suspended" },
		{ message: "Generation failed:\nInternal server error" },
		{ message: "The service account may not write to this bucket" },
		{ message: "Failed", details: { reason: "Quota exceeded" } },
		{ message: "Failed", details: { error: { code: "insufficient_quota" } } },
		{
			message: "Failed",
			details: {
				details: {
					detail: [
						{ loc: ["body", "prompt"], type: "downstream_service_error" },
					],
				},
			},
		},
		// Nothing here says the request was at fault.
		{ message: "Invalid duration" },
		{ code: "GenerationFailed", message: "Invalid duration" },
		{ code: "3", message: "Unsupported aspect ratio" },
		// One code that blames the provider or its account is enough.
		{
			message: "Location is not supported",
			details: { code: 400, status: "FAILED_PRECONDITION" },
		},
		{ code: "400", message: "Slow down", details: { type: "rate_limit" } },
		{ code: "InvalidRequest.QuotaExceeded", message: "Slow down" },
		{
			code: "Throttling",
			message: "Too many calls, not a content_policy_violation",
		},
		{
			message: "Could not generate",
			details: {
				details: { detail: [{ loc: ["body"], type: "no_media_generated" }] },
			},
		},
	])("hides whatever is not known to be about the request: %j", (error) => {
		expect(platformVideoJobError(error)).toEqual(neutral);
	});

	test.each([
		{ code: "INVALID_ARGUMENT", message: "There was a problem processing" },
		{
			code: "InternalError.Algo.InvalidParameter",
			message: "The image is too small",
		},
		{
			code: "InternalError.Algo.DataInspectionFailed",
			message: "Output data may contain inappropriate content.",
		},
		{ code: "403", message: "Content violates usage guidelines" },
		{ code: "content_policy_violation", message: "The video was blocked" },
		{ code: "moderation_blocked", message: "Blocked by moderation" },
		{ code: "InputTextRiskDetection", message: "The prompt was refused" },
		{ code: "IPInfringementSuspect", message: "The prompt was refused" },
		{
			code: "permission_denied",
			message: "Content violates usage guidelines",
		},
		{ code: "400", message: "Failed to download the image: HTTP 404" },
		{ code: "invalid_request_error", message: "Invalid white balance" },
	])("keeps a reason about the request, without details: %j", (error) => {
		expect(
			platformVideoJobError({ ...error, details: { ...error, id: "task" } }),
		).toEqual(error);
	});

	test.each([
		{ about: "a task limit", message: "Too many concurrent tasks" },
		{ about: "our balance", message: "Please recharge" },
		{ about: "our plan", message: "Your plan does not include this model" },
		{ about: "our subscription", message: "Upgrade your subscription tier" },
		{ about: "our credits", message: "No credits left" },
		{ about: "the provider's network", message: "ECONNREFUSED 10.0.0.3" },
		{
			about: "our cloud identity",
			message:
				"Service agent video@example.iam.gserviceaccount.com lacks storage.objects.create",
		},
	])("never shows wording about $about", ({ message }) => {
		expect(platformVideoJobError({ message })).toEqual(neutral);
		expect(
			platformVideoJobError({ code: "InvalidParameter", message }),
		).toEqual({
			code: "invalid_request_error",
			message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
		});
	});

	test("reads a Google operation's gRPC code", () => {
		const error = { code: "3", message: "Unsupported aspect ratio" };
		expect(platformVideoJobError(error, "google-vertex")).toEqual(error);
		expect(
			platformVideoJobError({ ...error, code: "9" }, "google-vertex"),
		).toEqual(neutral);
	});

	describe("a video prompt refused by Google", () => {
		const message =
			"Input blocked: The prompt could not be submitted. The prompt contains sensitive words that violate Google's Generative AI Prohibited Use policy. Try rephrasing the prompt.";

		test.each([undefined, "3", "13", "INTERNAL"])(
			"keeps its reason with code %s",
			(code) => {
				const error = { ...(code && { code }), message };
				expect(
					platformVideoJobError(
						{ ...error, details: { ...error } },
						"google-vertex",
					),
				).toEqual(error);
			},
		);

		test.each([
			{ code: "8", message },
			{ code: "13", message: "The prompt could not be submitted. Try again." },
		])("stays neutral for $code: $message", (error) => {
			expect(platformVideoJobError(error, "google-vertex")).toEqual(neutral);
		});
	});

	describe("MiniMax codes", () => {
		const shapes = [
			{
				shape: "base_resp",
				read: (code: number, message: string) =>
					platformVideoJobError({ message }, "minimax", {
						status: "failed",
						base_resp: { status_code: code, status_msg: message },
					}),
			},
			{
				shape: "error object",
				read: (code: number, message: string) => {
					const error = { code: String(code), message };
					return platformVideoJobError({ ...error, details: error }, "minimax");
				},
			},
		];

		// Texts from MiniMax's public error code list.
		describe.each(shapes)("in its $shape", ({ read }) => {
			test.each([
				[0, "success"],
				[1002, "rate limit"],
				[1008, "insufficient balance"],
				[1033, "mysql failed"],
				[1039, "token limit"],
				[1041, "conn limit"],
				[2045, "rate growth limit"],
				[2056, "usage limit exceeded"],
				[2061, "your current token plan not support model"],
			])("hides code %i", (code, message) => {
				expect(read(code, message)).toEqual(neutral);
			});

			test.each([
				[1026, "input new_sensitive"],
				[1027, "output new_sensitive"],
				[2013, "invalid params"],
			])("keeps the text of code %i", (code, message) => {
				expect(read(code, message).message).toBe(message);
			});
		});

		test("mean nothing for another provider", () => {
			expect(
				platformVideoJobError({ code: "2013", message: "Failed" }, "xai"),
			).toEqual(neutral);
		});
	});

	test.each([
		{ code: "400", message: "Bucket missing in projects/our-video-project" },
		{ code: "400", message: "The service account cannot read the image" },
		{ code: "400", message: "Cannot write to gs://our-video-bucket/videos" },
		{
			code: "content_policy_violation",
			message: "Blocked, see the billing page of org-abcdefgh12",
		},
	])("replaces a rejection that names our account: %j", (error) => {
		expect(platformVideoJobError(error)).toEqual({
			code: "invalid_request_error",
			message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
		});
	});

	test("ignores the customer's own words echoed in the details", () => {
		expect(
			platformVideoJobError({
				code: "InvalidParameter",
				message: "Invalid duration",
				details: {
					negative_prompt: "no bank account",
					output: { orig_prompt: "A bank account and a billing desk" },
					detail: [{ input: "internal server error", loc: ["prompt"] }],
				},
			}),
		).toEqual({ code: "InvalidParameter", message: "Invalid duration" });
	});
});
