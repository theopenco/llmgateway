import { describe, expect, test } from "vitest";

import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "@llmgateway/shared/provider-errors";

import { platformVideoJobError } from "./video-job-errors.js";

describe("platformVideoJobError", () => {
	test.each([
		{ code: "8", message: "The operation could not be served" },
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
			details: { detail: [{ type: "downstream_service_error" }] },
		},
	])("hides an account, limit or provider failure: %j", (error) => {
		expect(platformVideoJobError(error)).toEqual({
			code: "upstream_error",
			message: PLATFORM_PROVIDER_ERROR_MESSAGE,
		});
	});

	test.each([
		{ code: "3", message: "Unsupported aspect ratio" },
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
		{ message: "Invalid duration" },
		{ message: "Failed to download the image: HTTP 404" },
		{ message: "input new_sensitive" },
		{ message: "Invalid white balance" },
	])("keeps a reason about the request, without details: %j", (error) => {
		expect(
			platformVideoJobError({ ...error, details: { ...error, id: "task" } }),
		).toEqual(error);
	});

	test.each([
		{ code: "3", message: "Bucket missing in projects/our-video-project" },
		{ code: "400", message: "The service account cannot read the image" },
		{ code: "3", message: "Cannot write to gs://our-video-bucket/videos" },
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
				message: "Invalid duration",
				details: {
					negative_prompt: "no bank account",
					output: { orig_prompt: "A bank account and a billing desk" },
					detail: [{ input: "internal server error", loc: ["prompt"] }],
				},
			}),
		).toEqual({ message: "Invalid duration" });
	});
});
