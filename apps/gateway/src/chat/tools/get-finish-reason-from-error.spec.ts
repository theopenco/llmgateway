import { describe, expect, it } from "vitest";

import { getFinishReasonFromError } from "./get-finish-reason-from-error.js";

describe("getFinishReasonFromError", () => {
	it("returns upstream_error for 5xx status codes", () => {
		expect(getFinishReasonFromError(500)).toBe("upstream_error");
		expect(getFinishReasonFromError(502)).toBe("upstream_error");
		expect(getFinishReasonFromError(503)).toBe("upstream_error");
	});

	it("returns upstream_error for 429 rate limit", () => {
		expect(getFinishReasonFromError(429)).toBe("upstream_error");
	});

	it("returns upstream_error for a 409 conflict", () => {
		expect(getFinishReasonFromError(409, "Conflict")).toBe("upstream_error");
	});

	it("returns upstream_error for 404 not found", () => {
		expect(getFinishReasonFromError(404)).toBe("upstream_error");
	});

	it("returns upstream_error for 400 temporary routing errors", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"error":{"message":"Temporary routing error (400).","type":"upstream_error","code":400}}',
			),
		).toBe("upstream_error");
	});

	it("returns upstream_error when the upstream model does not exist", () => {
		for (const message of [
			"The model `deepseek:v4.1@flash` does not exist",
			"Model 'foo-bar' doesn't exist",
			"The model foo-bar was not found",
			"Model not found",
			"No such model: foo-bar",
			"Invalid value for 'model'. Please select a valid text model.",
			"Unable to access non-serverless model zai-org/GLM-4.7. Please visit https://api.together.ai/models/zai-org/GLM-4.7 to create and start a new dedicated endpoint for the model.",
			"The provided model identifier is invalid.",
		]) {
			expect(
				getFinishReasonFromError(
					400,
					JSON.stringify({
						error: { message, type: "invalid_request_error" },
					}),
				),
			).toBe("upstream_error");
		}
		expect(
			getFinishReasonFromError(
				400,
				'{"error":{"message":"bad model","code":"model_not_found"}}',
			),
		).toBe("upstream_error");
	});

	it("keeps unrelated does-not-exist errors as client_error", () => {
		for (const message of [
			"The file file-123 does not exist",
			"Tool get_weather not found",
			"model foo-bar: image file not found",
			"Model foo-bar could not load the image: file not found",
			"The image for this model was not found",
			"The file referenced for model foo-bar does not exist",
			"Invalid request: the tool passed to model foo-bar does not exist",
			"Invalid value for 'user': The provided model identifier is invalid.",
			"There is no such model parameter: top_k",
		]) {
			expect(
				getFinishReasonFromError(
					400,
					JSON.stringify({
						error: { message, type: "invalid_request_error" },
					}),
				),
			).toBe("client_error");
		}
		expect(
			getFinishReasonFromError(
				400,
				'{\n    "error": {\n        "message": "The request was rejected",\n        "type": "invalid_request_error",\n        "param": null,\n        "code": "invalid_value"\n    }\n}',
			),
		).toBe("client_error");
	});

	it("returns gateway_error for 402 insufficient balance", () => {
		expect(getFinishReasonFromError(402)).toBe("gateway_error");
		expect(
			getFinishReasonFromError(
				402,
				'{"error":{"message":"Insufficient Balance","type":"unknown_error","param":null,"code":"invalid_request_error"}}',
			),
		).toBe("gateway_error");
	});

	it.each([400, 401, 403, 422])(
		"returns upstream_error for Anthropic account access restrictions on %i",
		(statusCode) => {
			const message =
				"Access to Anthropic models is not allowed for this account";
			expect(getFinishReasonFromError(statusCode, message)).toBe(
				"upstream_error",
			);
			expect(
				getFinishReasonFromError(
					statusCode,
					JSON.stringify({
						error: {
							type: "invalid_request_error",
							message: message.toLowerCase(),
						},
					}),
				),
			).toBe("upstream_error");
		},
	);

	it("returns upstream_error for Bedrock account access restrictions on 400", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"type":"error","error":{"type":"invalid_request_error","message":"Error 002: Access to Bedrock models is not allowed for this account"}}',
			),
		).toBe("upstream_error");
	});

	it.each([
		"This content type is not allowed for this model",
		"The requested parameter is not supported for Anthropic models",
	])("keeps request validation errors as client_error: %s", (message) => {
		expect(getFinishReasonFromError(400, message)).toBe("client_error");
	});

	it("returns gateway_error for Anthropic low credit balance on 400", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_011CdVCeQNHP8ur9sMhB9gu3"}',
			),
		).toBe("gateway_error");
	});

	it("returns gateway_error for insufficient balance on non-402 status", () => {
		expect(getFinishReasonFromError(400, "Insufficient Balance")).toBe(
			"gateway_error",
		);
	});

	it.each([
		[408, "Reading the request body timed out"],
		[424, "Failed Dependency"],
	])("returns upstream_error for %i", (status, text) => {
		expect(getFinishReasonFromError(status, text)).toBe("upstream_error");
	});

	it.each([
		[400, "Invalid request body"],
		[400, "Your prompt mentions a quota and a timeout"],
		[413, "Request body too large"],
		[422, "Unprocessable Entity"],
	])("keeps client_error for %i %s", (status, text) => {
		expect(getFinishReasonFromError(status, text)).toBe("client_error");
	});

	it("returns gateway_error for an Azure deployment without quota on 400", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"error":{"message":"Insufficient quota available for instant inference."}}',
			),
		).toBe("gateway_error");
	});

	it("returns gateway_error for Fireworks monthly spending limit", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"error":{"message":"Request rejected because the account is reaching the monthly spending limit."}}',
			),
		).toBe("gateway_error");
	});

	it("returns gateway_error for an exhausted trial quota on 400", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"error":{"code":"401008","message":"The free trial quota for the service has been exhausted and postpaid billing is not enabled, so the service cannot be accessed."}}',
			),
		).toBe("gateway_error");
	});

	it("returns gateway_error for 405 method not allowed", () => {
		expect(getFinishReasonFromError(405)).toBe("gateway_error");
		expect(getFinishReasonFromError(405, "Method Not Allowed")).toBe(
			"gateway_error",
		);
	});

	it("returns content_filter for Azure ResponsibleAIPolicyViolation", () => {
		const azureError = JSON.stringify({
			error: {
				inner_error: {
					code: "ResponsibleAIPolicyViolation",
					content_filter_results: {
						sexual: { filtered: false, severity: "safe" },
						violence: { filtered: true, severity: "high" },
						hate: { filtered: false, severity: "safe" },
						self_harm: { filtered: false, severity: "safe" },
					},
				},
				code: "content_filter",
				message:
					"The response was filtered due to the prompt triggering Azure OpenAI's content management policy.",
				param: "prompt",
				type: null,
			},
		});
		expect(getFinishReasonFromError(400, azureError)).toBe("content_filter");
	});

	it("returns content_filter for an Azure prompt filter without inner_error", () => {
		const azureError = JSON.stringify({
			error: {
				message:
					"The response was filtered due to the prompt triggering Azure OpenAI\u2019s content management policy. Please modify your prompt and retry.",
				type: "invalid_request_error",
				param: "prompt",
				code: "content_filter",
				content_filters: [
					{
						blocked: true,
						source_type: "prompt",
						content_filter_results: {
							violence: { filtered: true, severity: "medium" },
						},
					},
				],
				innererror: { code: "ContentFiltered" },
			},
		});
		expect(getFinishReasonFromError(400, azureError)).toBe("content_filter");
	});

	it("returns content_filter for Azure error even with 5xx (5xx takes precedence)", () => {
		const azureError =
			'{"error":{"inner_error":{"code":"ResponsibleAIPolicyViolation"}}}';
		// 5xx check runs first, so upstream_error takes precedence
		expect(getFinishReasonFromError(500, azureError)).toBe("upstream_error");
	});

	it("returns content_filter for ByteDance SensitiveContentDetected", () => {
		const bytedanceError = JSON.stringify({
			error: {
				code: "SensitiveContentDetected",
				message:
					"The request failed because the input text may contain sensitive information.",
				param: "",
				type: "BadRequest",
			},
		});
		expect(getFinishReasonFromError(400, bytedanceError)).toBe(
			"content_filter",
		);
	});

	it("returns content_filter for Alibaba data inspection errors", () => {
		const alibabaError = JSON.stringify({
			error: {
				code: "data_inspection_failed",
				message:
					"Input data may contain inappropriate content. Please ensure that your input complies with the usage policy of DashScope LLM.",
				param: null,
				type: "data_inspection_failed",
			},
		});
		expect(getFinishReasonFromError(400, alibabaError)).toBe("content_filter");
	});

	it.each([
		"input content failed safety check: prompt (1026)",
		"no image generated: all 2 images failed content safety check (1027)",
	])(
		"returns content_filter for MiniMax safety check errors: %s",
		(message) => {
			expect(
				getFinishReasonFromError(
					422,
					JSON.stringify({
						type: "error",
						error: { type: "unprocessable_entity_error", message },
					}),
				),
			).toBe("content_filter");
		},
	);

	it("returns content_filter for OpenAI cyber_policy errors", () => {
		const openAiError = JSON.stringify({
			error: {
				type: "invalid_request",
				code: "cyber_policy",
				message:
					"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
				param: null,
			},
		});
		expect(getFinishReasonFromError(400, openAiError)).toBe("content_filter");
	});

	it("returns content_filter for zai content filter", () => {
		expect(
			getFinishReasonFromError(
				400,
				"System detected potentially unsafe or sensitive content in input or generation",
			),
		).toBe("content_filter");
	});

	it("returns client_error for OpenAI JSON format validation error", () => {
		expect(
			getFinishReasonFromError(
				400,
				"'messages' must contain the word 'json' in some form",
			),
		).toBe("client_error");
	});

	it("returns content_filter for OpenAI safety system rejection", () => {
		const openaiError = JSON.stringify({
			error: {
				code: "moderation_blocked",
				message: "Your request was rejected by the safety system.",
				param: null,
				type: "image_generation_user_error",
			},
		});
		expect(getFinishReasonFromError(400, openaiError)).toBe("content_filter");
	});

	it("returns content_filter for xAI 403 safety rejection", () => {
		expect(
			getFinishReasonFromError(
				403,
				"Content violates usage guidelines: SAFETY_CHECK_TYPE_CSAM",
			),
		).toBe("content_filter");
	});

	it("returns content_filter for Azure OpenAI prompt content filter", () => {
		const azurePromptFilterError = JSON.stringify({
			error: {
				message:
					"The response was filtered due to the prompt triggering Microsoft's content management policy. Please modify your prompt and retry.",
				type: null,
				param: "prompt",
				code: "content_filter",
				status: 400,
			},
		});
		expect(getFinishReasonFromError(400, azurePromptFilterError)).toBe(
			"content_filter",
		);
	});

	it("returns client_error for other 400 errors", () => {
		expect(getFinishReasonFromError(400, "some other error")).toBe(
			"client_error",
		);
	});

	it("returns gateway_error for 401/403 auth errors", () => {
		expect(getFinishReasonFromError(401)).toBe("gateway_error");
		expect(getFinishReasonFromError(403)).toBe("gateway_error");
	});

	it("returns gateway_error for 400 invalid API key payloads", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"error":{"message":"API key not valid. Please pass a valid API key.","type":"authentication_error","code":"invalid_api_key"}}',
			),
		).toBe("gateway_error");
	});

	it("returns gateway_error for invalid_api_key code only", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"error":{"message":"Some unfamiliar wording","code":"invalid_api_key"}}',
			),
		).toBe("gateway_error");
	});

	it("returns gateway_error for 'Incorrect API key provided' wording", () => {
		expect(
			getFinishReasonFromError(401, "Incorrect API key provided: sk-test***"),
		).toBe("gateway_error");
	});

	it("returns client_error when no error text provided for other 4xx", () => {
		expect(getFinishReasonFromError(400)).toBe("client_error");
		expect(getFinishReasonFromError(422)).toBe("client_error");
	});

	it("returns gateway_error for bare 'Not Found' body", () => {
		expect(getFinishReasonFromError(400, "Not Found")).toBe("gateway_error");
		expect(getFinishReasonFromError(400, "  Not Found  ")).toBe(
			"gateway_error",
		);
	});

	it("returns gateway_error for Azure missing deployment errors", () => {
		const azureDeploymentError = JSON.stringify({
			type: "error",
			error: {
				type: "invalid_request_error",
				code: null,
				headers: { "x-ms-fe-error": "true" },
				message:
					"Could not find an existing deployment to match the model in the request. Please verify the model matches an existing deployment in the account.",
				param: null,
			},
			sequence_number: 2,
		});
		expect(getFinishReasonFromError(400, azureDeploymentError)).toBe(
			"gateway_error",
		);
	});

	it("returns gateway_error for upstream 'Unknown model' messages", () => {
		expect(
			getFinishReasonFromError(
				400,
				'{"object":"error","message":"Unknown model: foo","type":"invalid_model"}',
			),
		).toBe("gateway_error");
		expect(getFinishReasonFromError(400, "unknown model: bar")).toBe(
			"gateway_error",
		);
	});
});

describe("Mistral guardrail classification", () => {
	const guardrailError =
		'{"object":"error","message":"Request blocked by guardrail policy","type":"guardrail_violation","param":null,"code":"1920","raw_status_code":403}';
	it("normalizes a guardrail 403 instead of treating it as a credential failure", () => {
		expect(getFinishReasonFromError(403, guardrailError)).toBe(
			"content_filter",
		);
	});
	it("preserves server-error precedence", () => {
		expect(getFinishReasonFromError(503, guardrailError)).toBe(
			"upstream_error",
		);
	});
	it.each([401, 403])(
		"preserves unrelated Mistral authentication and permission failures on %i",
		(status) => {
			expect(
				getFinishReasonFromError(
					status,
					'{"object":"error","message":"Access to guardrail_violation is disabled","type":"permission_error","code":"1920"}',
				),
			).toBe("gateway_error");
		},
	);
});
