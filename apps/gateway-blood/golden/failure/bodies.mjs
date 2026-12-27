// Errors as providers word them, with the status they come with: [status, body, headers?].
const json = (value) => JSON.stringify(value);
const openai = (message, type, code = null, param = null) =>
	json({ error: { message, type, param, code } });
const anthropic = (type, message, details) =>
	json({
		type: "error",
		error: { ...(details && { details }), type, message },
		request_id: "req_011CSHoEeqs5C35K2UUqR7Fy",
	});
const google = (code, status, message, details) =>
	JSON.stringify(
		{ error: { code, message, status, ...(details && { details }) } },
		null,
		2,
	);
const html = (title, body = title) =>
	`<html>\r\n<head><title>${title}</title></head>\r\n<body>\r\n<center><h1>${body}</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n`;

export const bodies = [
	// OpenAI and Azure
	[
		401,
		openai(
			"Incorrect API key provided: sk-bench***nai. You can find your API key at https://platform.openai.com/account/api-keys.",
			"invalid_request_error",
			"invalid_api_key",
		),
	],
	[
		401,
		openai(
			"You didn't provide an API key. You need to provide your API key in an Authorization header.",
			"invalid_request_error",
		),
	],
	[
		403,
		openai(
			"Country, region, or territory not supported",
			"request_forbidden",
			"unsupported_country_region_territory",
		),
	],
	[
		403,
		openai(
			"Project `proj_abc` does not have access to model `gpt-5`",
			"invalid_request_error",
			"model_not_found",
		),
	],
	[
		404,
		openai(
			"The model `gpt-9` does not exist or you do not have access to it.",
			"invalid_request_error",
			"model_not_found",
		),
	],
	[
		400,
		openai(
			"The model `gpt-9` does not exist or you do not have access to it.",
			"invalid_request_error",
			"model_not_found",
		),
	],
	[
		400,
		openai(
			"The requested model 'gpt-9' does not exist.",
			"invalid_request_error",
			"model_not_supported",
			"model",
		),
	],
	[
		429,
		openai(
			"Rate limit reached for gpt-4o-mini in organization org-abc on tokens per min (TPM): Limit 200000, Used 199999, Requested 50. Please try again in 14ms.",
			"tokens",
			"rate_limit_exceeded",
		),
	],
	[
		429,
		openai(
			"You exceeded your current quota, please check your plan and billing details.",
			"insufficient_quota",
			"insufficient_quota",
		),
	],
	[
		400,
		openai(
			"Billing hard limit has been reached",
			"invalid_request_error",
			"billing_hard_limit_reached",
		),
	],
	[
		400,
		openai(
			"This model's maximum context length is 128000 tokens. However, your messages resulted in 128001 tokens.",
			"invalid_request_error",
			"context_length_exceeded",
			"messages",
		),
	],
	[
		400,
		openai(
			"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
			"invalid_request_error",
			"unsupported_parameter",
			"max_tokens",
		),
	],
	[
		400,
		openai(
			"Your request was rejected by the safety system. If you believe this is an error, contact us.",
			"invalid_request_error",
			"content_policy_violation",
		),
	],
	[
		400,
		openai(
			"'messages' must contain the word 'json' in some form, to use 'response_format' of type 'json_object'.",
			"invalid_request_error",
			null,
			"messages",
		),
	],
	[
		400,
		openai(
			"The encrypted content gAAA could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
			"invalid_request_error",
			"invalid_encrypted_content",
		),
	],
	[
		400,
		openai(
			"This request has been flagged for possible cybersecurity risk.",
			"invalid_request_error",
			"cyber_policy",
		),
	],
	[
		400,
		openai(
			"Your safety identifier has been blocked for repeated policy violations.",
			"invalid_request_error",
			"identifier_blocked",
		),
	],
	[
		403,
		openai(
			"Request rejected",
			"invalid_request_error",
			"Safety_Identifier_Blocked",
		),
	],
	[
		500,
		openai(
			"The server had an error while processing your request. Sorry about that!",
			"server_error",
		),
	],
	[
		500,
		openai(
			"The safety_identifier for this request was blocked.",
			"server_error",
		),
	],
	[
		503,
		openai(
			"That model is currently overloaded with other requests.",
			"server_error",
		),
	],
	[
		503,
		openai("Flex processing is temporarily unavailable", "server_error", "x"),
	],
	[
		400,
		json({
			error: {
				message:
					"The response was filtered due to the prompt triggering Azure OpenAI's content management policy. Please modify your prompt and retry.",
				type: null,
				param: "prompt",
				code: "content_filter",
				status: 400,
				innererror: {
					code: "ResponsibleAIPolicyViolation",
					content_filter_result: { hate: { filtered: true, severity: "high" } },
				},
			},
		}),
	],
	[
		401,
		json({
			error: {
				code: "401",
				message:
					"Access denied due to invalid subscription key or wrong API endpoint. Make sure to provide a valid key for an active subscription.",
			},
		}),
	],
	[
		404,
		json({
			error: {
				code: "DeploymentNotFound",
				message: "The API deployment for this resource does not exist.",
			},
		}),
	],
	[
		400,
		json({
			error: {
				code: "OperationNotSupported",
				message:
					"The chatCompletion operation does not work with the specified model, codex. Please choose different model.",
			},
		}),
	],
	[
		429,
		json({
			error: {
				code: "429",
				message:
					"Requests to the ChatCompletions_Create Operation have exceeded call rate limit. Please retry after 6 seconds.",
			},
		}),
	],
	[
		424,
		json({ error: { code: "FailedDependency", message: "upstream broke" } }),
	],
	// Anthropic
	[401, anthropic("authentication_error", "invalid x-api-key")],
	[
		403,
		anthropic(
			"permission_error",
			"Your API key does not have permission to use the specified resource.",
		),
	],
	[404, anthropic("not_found_error", "model: claude-9")],
	[413, anthropic("request_too_large", "Request exceeds the maximum size")],
	[
		429,
		anthropic(
			"rate_limit_error",
			"This request would exceed your organization's rate limit of 50,000 input tokens per minute.",
		),
	],
	[
		400,
		anthropic(
			"invalid_request_error",
			"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
		),
	],
	[
		400,
		anthropic(
			"invalid_request_error",
			"You have reached your specified API usage limits. You will regain access on 2026-01-01 at 00:00 UTC.",
		),
	],
	[
		400,
		anthropic(
			"invalid_request_error",
			"You have reached your specified workspace API usage limits.",
		),
	],
	[
		400,
		anthropic("invalid_request_error", "This organization has been disabled."),
	],
	[
		400,
		anthropic(
			"invalid_request_error",
			"messages.1.content.0: Invalid `signature` in `thinking` block",
		),
	],
	[
		400,
		anthropic(
			"invalid_request_error",
			"messages.1.content.0: Invalid `data` in `redacted_thinking` block",
		),
	],
	[
		400,
		anthropic("invalid_request_error", "max_tokens: 999999 > 64000", {
			max_tokens: 64000,
			reason: "too_many",
		}),
	],
	[
		400,
		anthropic(
			"invalid_request_error",
			"Access to Anthropic models is not allowed for this account",
		),
	],
	[500, anthropic("api_error", "Internal server error")],
	[529, anthropic("overloaded_error", "Overloaded")],
	// Google
	[
		400,
		google(
			400,
			"INVALID_ARGUMENT",
			"API key not valid. Please pass a valid API key.",
			[
				{
					"@type": "type.googleapis.com/google.rpc.ErrorInfo",
					reason: "API_KEY_INVALID",
					domain: "googleapis.com",
				},
			],
		),
	],
	[
		400,
		google(400, "INVALID_ARGUMENT", "Key refused", [
			{ reason: "API_KEY_INVALID" },
		]),
	],
	[
		400,
		google(
			400,
			"INVALID_ARGUMENT",
			"API key expired. Please renew the API key.",
		),
	],
	[
		400,
		google(
			400,
			"FAILED_PRECONDITION",
			"User location is not supported for the API use.",
		),
	],
	[
		403,
		google(
			403,
			"PERMISSION_DENIED",
			"This API method requires billing to be enabled. Please enable billing on project #123456789 by visiting the console.",
		),
	],
	[
		400,
		google(400, "FAILED_PRECONDITION", "Please enable billing on project 1"),
	],
	[
		404,
		google(
			404,
			"NOT_FOUND",
			"models/gemini-9 is not found for API version v1beta, or is not supported for generateContent.",
		),
	],
	[
		429,
		google(
			429,
			"RESOURCE_EXHAUSTED",
			"Resource has been exhausted (e.g. check quota).",
			[
				{
					"@type": "type.googleapis.com/google.rpc.RetryInfo",
					retryDelay: "3s",
				},
			],
		),
	],
	[500, google(500, "INTERNAL", "An internal error has occurred.")],
	[
		503,
		google(
			503,
			"UNAVAILABLE",
			"The model is overloaded. Please try again later.",
		),
	],
	[
		504,
		google(
			504,
			"DEADLINE_EXCEEDED",
			"The request timed out. Please try again.",
		),
	],
	[400, `[${google(400, "INVALID_ARGUMENT", "Unable to process input")}]`],
	// Amazon Bedrock
	[
		400,
		json({ message: "Input is too long for requested model." }),
		{ "x-amzn-errortype": "ValidationException" },
	],
	[
		403,
		json({
			Message:
				"User: arn:aws:iam::1:user/x is not authorized to perform: bedrock:InvokeModel",
		}),
	],
	[403, json({ message: "The security token included is invalid." })],
	[
		429,
		"{}",
		{
			"x-amzn-errortype": "ThrottlingException",
			"x-amzn-errormessage": "Too many requests, please wait.",
		},
	],
	[424, "", { "x-amzn-errortype": "ModelErrorException:http://internal/" }],
	[503, " \n", { "x-amzn-errormessage": 'Bedrock is "busy"' }],
	[500, "{}"],
	[400, json({ message: "" }), { "x-amzn-errortype": "ValidationException" }],
	[
		400,
		json({ message: null, originalMessage: "inner" }),
		{ "x-amzn-errortype": "E" },
	],
	[
		400,
		json({ message: 0, Message: "never read" }),
		{ "x-amzn-errortype": "E" },
	],
	[400, json({ error: { message: "nested" } }), { "x-amzn-errortype": "E" }],
	[400, "  not json  ", { "x-amzn-errormessage": "from the header" }],
	[400, "  not json  "],
	// The others
	[400, json({ detail: "Invalid model name" })],
	[422, json({ detail: [{ loc: ["body", "x"], msg: "field required" }] })],
	[
		400,
		json({
			object: "error",
			message: "Unknown model: mistral-9",
			type: "invalid_model",
			param: null,
			code: "1500",
		}),
	],
	[
		400,
		json({
			object: "error",
			message: "Service tier capacity exceeded for this model.",
			type: "service_tier_capacity_exceeded",
			code: "3505",
		}),
	],
	[
		402,
		openai("Insufficient Balance", "unknown_error", "invalid_request_error"),
	],
	[400, openai("Insufficient Balance", "unknown_error")],
	[
		401,
		openai(
			"Authentication Fails, Your api key: ****xyz is invalid",
			"authentication_error",
			"invalid_request_error",
		),
	],
	[
		400,
		json({
			error: {
				code: "data_inspection_failed",
				param: null,
				message:
					"Input data may contain inappropriate content. For details, see: https://help.aliyun.com",
				type: "data_inspection_failed",
			},
			request_id: "a1",
		}),
	],
	[
		400,
		json({
			error: {
				code: "Arrearage",
				message:
					"Access denied, please make sure your account is in good standing.",
				type: "Arrearage",
			},
		}),
	],
	[
		403,
		json({
			error: {
				code: "AllocationQuota.FreeTierOnly",
				message: "The free tier of the model has been exhausted.",
			},
		}),
	],
	[
		400,
		json({
			error: {
				code: "1301",
				message:
					"System detected potentially unsafe or sensitive content in input or generation.",
			},
		}),
	],
	[429, json({ error: { code: "1302", message: "您的账户已达到速率限制" } })],
	[
		400,
		json({
			error: {
				code: "1211",
				message: "Unknown Model, please check the model code.",
			},
		}),
	],
	[
		403,
		json({
			code: "The caller does not have permission to execute the specified operation",
			error:
				"Content violates usage guidelines. Failed check: SAFETY_CHECK_TYPE_CSAM",
		}),
	],
	[
		400,
		json({
			code: "Client specified an invalid argument",
			error:
				"Incorrect API key provided: xa***. You can obtain an API key from https://console.x.ai.",
		}),
	],
	[
		403,
		json({
			code: "x",
			error:
				"Your team has either used all available credits or reached its monthly spending limit.",
		}),
	],
	[400, json({ error: { message: "failed safety check", type: "x" } })],
	[
		400,
		json({
			error: {
				type: "guardrail_violation",
				message: "Blocked by a rule",
			},
		}),
	],
	[
		400,
		json({ error: { type: "other", message: "guardrail_violation seen" } }),
	],
	[400, json({ type: "guardrail_violation" })],
	[400, json({ type: "guardrail_violation", error: null })],
	[400, "guardrail_violation"],
	[
		400,
		openai(
			"Unable to access non-serverless model meta-llama/X. Please visit https://api.together.ai/models/x to create a dedicated endpoint.",
			"invalid_request_error",
			"model_not_available",
		),
	],
	[
		400,
		json({
			error:
				"Could not find an existing deployment to match the model requested",
		}),
	],
	[400, json({ error: "Temporary routing error, retry" })],
	[400, json({ error: { message: "Model x-ai/grok:free not found" } })],
	[400, json({ message: "no such model: kimi" })],
	[400, json({ message: "model kimi is not found" })],
	[400, json({ message: "we have a model that was not found" })],
	[
		400,
		json({
			message: "Invalid value for 'model'. Please select a valid text model",
		}),
	],
	[
		429,
		json({
			message: "You are reaching the monthly spending limit",
			type: "limit",
		}),
	],
	[400, json({ message: { nested: ["object", 1.5, null] } })],
	[400, json({ message: 12 })],
	[400, json({ message: "", type: "bare" })],
	[400, json({ Message: "capital", type: "" })],
	[400, json({ error: "just text", type: 5 })],
	[400, json({ error: { message: "" } })],
	[400, json({ error: { message: null } })],
	[400, json({ error: {} })],
	[400, json({ error: [] })],
	[400, json({ error: null })],
	[400, json({ error: false })],
	[400, json({ error: { message: { deep: true }, b: 1e21, 2: "x", 1: "y" } })],
	[400, '{ "error" : {"message":"spaced \\u00e9\\u2028", "n": 1.0 } }'],
	[400, "[]"],
	[400, "[1,2]"],
	[400, "null"],
	[400, "42"],
	[400, '"a plain string"'],
	[400, '"identifier blocked"'],
	// No JSON at all
	[400, "Not Found"],
	[400, " Not Found\n"],
	[404, "404 page not found\n"],
	[404, ""],
	[400, ""],
	[400, "Bad Request"],
	[400, "identifier_blocked"],
	[400, "The identifier   blocked"],
	[400, "my_identifier blocked."],
	[400, "identifiers blocked"],
	[400, "safety identifier abc is blocked"],
	[400, "safety identifier abc. is blocked"],
	[400, `safety identifier ${"é".repeat(76)} is blocked`],
	[400, `safety identifier ${"é".repeat(79)} is blocked`],
	[400, `safety identifier ${"é".repeat(80)} is blocked`],
	[400, `${"x".repeat(180)} identifier blocked`],
	[400, `${"x".repeat(190)} identifier blocked`],
	[400, "identifier blockedx"],
	[400, "safety identifier basis blocked"],
	[400, "safety\u00a0identifier has been\u3000blocked"],
	[403, "error code: 1020"],
	[405, "Method Not Allowed"],
	[408, "Request Timeout"],
	[409, "Conflict"],
	[415, "Unsupported Media Type"],
	[451, "Unavailable For Legal Reasons"],
	[499, "client closed"],
	[300, "Multiple Choices"],
	[502, html("502 Bad Gateway")],
	[503, html("503 Service Temporarily Unavailable")],
	[504, html("504 Gateway Time-out")],
	[400, html("400 The plain HTTP request was sent to HTTPS port")],
	[403, html("403 Forbidden")],
	[413, html("413 Request Entity Too Large")],
	[
		520,
		'<!DOCTYPE html>\n<html lang="en-US"><head><title>api.x.com | 520: Web server is returning an unknown error</title></head></html>',
	],
	[500, "upstream connect error or disconnect/reset before headers"],
	[500, "Internal Server Error — \u{1f4a5} „kaputt“"],
	[500, '{"error": {"message": "cut of'],
	[400, '{"error": {"message": "cut of'],
	[400, json({ error: { message: "x".repeat(3000), code: "long" } })],
];

/** Each pattern of the classifiers, whole, in another case, and with something in the way. */
const phrases = [
	"invalid_api_key",
	"incorrect api key provided",
	"api key not valid",
	"api key not found",
	"please pass a valid api key",
	"api key expired. please renew the api key",
	'"reason": "API_KEY_INVALID"',
	'"reason":"API_KEY_INVALID"',
	"your api key has been revoked",
	"your openai api key has been deactivated",
	"your api key has been invalidated",
	"your other api key has been disabled",
	"this organization has been disabled",
	"credit balance is too low",
	"insufficient balance",
	"reaching the monthly spending limit",
	"free trial quota for the service has been exhausted",
	"insufficient quota available for instant inference",
	"billing hard limit has been reached",
	'"billing_hard_limit_reached"',
	"exceeded your current quota",
	'"insufficient_quota"',
	"account is not active, please check your billing",
	"reached your specified api usage limits",
	"reached your specified workspace api usage limits",
	"reached your specified api api usage limits",
	"reached your specified two words api usage limits",
	'"Arrearage"',
	"make sure your account is in good standing",
	"enable billing on your project",
	"enable billing on project",
	"enable billing on the project",
	"requires billing to be enabled",
	"access to anthropic models is not allowed for this account",
	"access to bedrock models is not allowed for this account",
	"unknown model",
	"temporary routing error",
	"could not find an existing deployment to match the model",
	"model does not exist",
	"the model doesn't exist",
	"the requested model was not found",
	"requested model is not found",
	"requested the model is not found",
	"model `a/b:c@d-1.0` does not exist",
	"model 'a' not found",
	"model a b not found",
	"model does not exist not found",
	"model not found not found",
	"model  a\t is not found",
	"no such model",
	"the provided model identifier is invalid",
	'"model_not_found"',
	"invalid value for 'model'. please select a valid text model",
	"unable to access non-serverless model",
	"content violates usage guidelines",
	"Content violates usage guidelines",
	"identifier_blocked",
	"identifier blocked",
	"safety_identifier was blocked",
	"safety identifier x has been blocked",
	"invalid_encrypted_content",
	"invalid_reasoning_replay",
	"Invalid `signature` in `thinking` block",
	"Invalid `` in `thinking` block",
	"Invalid `a b` in `thinking` block",
	"web search is not authorized for this identity",
	"flex_unavailable",
];
const signals = [
	"ResponsibleAIPolicyViolation",
	"SensitiveContentDetected",
	"data_inspection_failed",
	"Input data may contain inappropriate content",
	"Green net check failed",
	"content management policy",
	"ContentFiltered",
	"Your request was rejected by the safety system",
	"imagine:content-moderated",
	"System detected potentially unsafe or sensitive content in input or generation",
	"cyber_policy",
	"flagged for possible cybersecurity risk",
	"failed safety check",
	"failed content safety check",
	"content_policy_violation",
];
export const worded = [...phrases, ...signals].flatMap((phrase) => [
	phrase,
	phrase.toUpperCase(),
	`${phrase}s`,
	`x${phrase}`,
	`(${phrase})`,
	`é${phrase}é`,
	json({ message: phrase }),
	json({ error: { message: ` ${phrase}.` } }),
	phrase.replace(" ", "  "),
]);

/** Starts of streams, as the chunks they come in. */
const data = (value) =>
	`data: ${typeof value === "string" ? value : json(value)}\n\n`;
const chunk = data({
	id: "c",
	object: "chat.completion.chunk",
	choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
});
const errors = [
	{ message: "boom", type: "server_error", code: null },
	{ message: "boom", type: "Server_Error" },
	{ message: "boom", code: "SERVER_ERROR" },
	{ message: "no", type: "authentication_error" },
	{ message: "Invalid API key given" },
	{ message: "Incorrect API key" },
	{ message: "x", code: "invalid_api_key" },
	{ message: "x", type: "permission_error" },
	{ message: "x", code: "forbidden" },
	{ message: "x", type: "rate_limit_error" },
	{ message: "x", code: "rate_limit_exceeded" },
	{ message: "Rate limit hit" },
	{ message: "x", hint: "rate limit" },
	{ message: "x", code: "model_not_found" },
	{ message: "It does not exist" },
	{ message: "Not Found" },
	{ message: "x", hint: "model_not_found" },
	{ message: "x", type: "content_filter" },
	{ message: "x", code: "content_filter" },
	{ message: "failed safety check" },
	{ message: "Content violates usage guidelines" },
	{ message: "x", type: "invalid_request_error", code: "bad", param: "a" },
	{ message: "x", type: "invalid_request" },
	{ message: "x", type: "invalid_argument", param: null },
	{ message: "x", type: "overloaded_error" },
	{ message: "Overloaded", code: 529 },
	{ message: "x", code: 399 },
	{ message: "x", code: 400, status: "INVALID_ARGUMENT" },
	{ message: "x", code: 429, status: "RESOURCE_EXHAUSTED" },
	{ message: "x", code: 503, status: "UNAVAILABLE" },
	{ message: "x", status: 401, code: 503 },
	{ message: "x", status_code: 402, status: 500 },
	{ message: "x", status_code: 1302 },
	{ message: "x", status_code: 0 },
	{ message: "x", code: "identifier_blocked", type: "invalid_request_error" },
	{ message: "The safety identifier was blocked", code: "x" },
	{ message: "The safety identifier was blocked", code: "invalid_value" },
	{ message: "x", code: "insufficient_quota", type: "insufficient_quota" },
	{ message: 12, code: 7 },
	{},
	[],
	["a"],
	{ message: "é\u2028 \u{1f4a5}", 3: 1, 1: 2, n: 1e30 },
	{ message: "x", details: { limit: 5, list: [1] } },
	{ message: "x", details: [1] },
	{ message: "x", details: "text" },
];
const reasoning = (more) => ({ type: "reasoning", ...more });
/** Events that open a block or close one, and some that look like them. */
const hidden = [
	{ type: "response.output_item.added", item: reasoning() },
	{ type: "response.output_item.added", item: { type: "message" } },
	{ type: "response.output_item.added", item: null },
	{ type: "response.output_item.added" },
	{ type: "response.output_item.done", item: reasoning() },
	{
		type: "response.output_item.done",
		item: reasoning({ encrypted_content: "" }),
	},
	{
		type: "response.output_item.done",
		item: reasoning({ encrypted_content: "gAAA" }),
	},
	{ type: "response.output_item.done", item: { type: "function_call" } },
	{ type: "response.reasoning_summary_part.added", part: { text: "" } },
	{ type: "response.reasoning_summary_part.added", part: { text: "Hm" } },
	{ type: "response.reasoning_summary_part.added", part: { text: null } },
	{ type: "response.reasoning_summary_part.added" },
	{ type: "response.reasoning_summary_text.done", text: "Hm" },
	{ type: "response.reasoning_summary_part.done", part: { text: "Hm" } },
	{ type: "response.reasoning_summary_part.done", part: [] },
	{ type: "response.reasoning_text.done", item: { type: 5 } },
	{ type: "response.reasoning_text.done" },
	{ type: "response.reasoning_text.delta", delta: "" },
	{ type: "response.content_part.added", part: { text: "" } },
].map((event) => [data({ type: "response.created" }), data(event)]);
hidden.push(
	...[
		{ type: "content_block_start", content_block: { type: "thinking" } },
		{ type: "content_block_start", content_block: { type: "text", text: "" } },
		{ type: "content_block_start", content_block: { type: "tool_use" } },
		{ type: "content_block_start", content_block: {} },
		{ type: "content_block_stop" },
		{ type: "content_block_stop", content_block: null },
		{ type: "content_block_delta", delta: {} },
	].map((event) => [data({ type: "message_start" }), data(event)]),
);
export const openings = [
	[chunk],
	[],
	[""],
	["data: [DONE]\n\n"],
	["<html>nope</html>"],
	['{"error":{"message":"whole"}}'],
	["data: not json\n\n", data({ error: { message: "late" } })],
	[chunk, data({ error: { message: "late" } })],
	[chunk + data({ error: { message: "late" } })],
	[data({ error: "text" })],
	[data({ error: null }), chunk],
	[data({ error: 5 })],
	[data({ type: "error", message: "bare", code: "overloaded" })],
	[data({ type: "error", error: { type: "overloaded_error", message: "o" } })],
	["event: error\n" + data(anthropic("overloaded_error", "Overloaded"))],
	[
		"event: message_start\n" +
			data({ type: "message_start", message: { id: "m" } }),
		"event: ping\n" + data({ type: "ping" }),
		"event: error\n" + data(anthropic("api_error", "Internal server error")),
	],
	[
		data({ type: "message_start" }),
		data({ type: "content_block_start" }),
		data({ type: "error", error: { message: "late" } }),
	],
	[
		data({ type: "response.created", response: { error: null } }),
		data({ type: "response.in_progress" }),
		data({
			type: "response.failed",
			response: {
				status: "failed",
				error: { code: "server_error", message: "s" },
			},
		}),
	],
	[data({ type: "response.failed", response: { error: null } })],
	[data({ type: "response.failed" })],
	[data({ type: "response.failed", message: "own", code: "c" })],
	[data({ type: "response.created", error: { message: "both" } })],
	[data({ type: "keepalive" }), data({ type: "keepalive" })],
	[": comment\n\n", "\n\n", "event: x\n\n", data({ error: { message: "e" } })],
	["data:\n\n", "data:   \n\n", data({ error: { message: "e" } })],
	['data: {"error":\ndata: {"message":"two lines"}}\n\n'],
	['data: {"error":{"message":"crlf"}}\r\n\r\n'],
	['data: {"error":{"message":"cr"}}\r\r'],
	['id: 1\r\ndata:{"error":{"message":"tight"}}\r\n\r\n'],
	['data: {"error":{"message":"in', ' pieces"}}\n', "\n"],
	['data: {"error":{"message":"unfinished"}}\n'],
	['\ufeffdata: {"error":{"message":"bom"}}\n\n'],
	['data: {"\\u0065rror":{"message":"escaped"}}\n\n'],
	[data([1])],
	[data("null")],
	// The provider is at work, but there is nothing to read yet.
	...hidden.flatMap((events) => [
		[...events, data({ error: { message: "late" } })],
		[
			...events,
			data({ error: { message: "no", type: "invalid_request_error" } }),
		],
		[...events, data({ error: { message: "no", code: "content_filter" } })],
	]),
	[
		data({ type: "response.queued" }),
		data({ error: { message: "no", type: "invalid_request_error" } }),
	],
	[
		data({ type: "ping" }).replace("\n\n", "\n") + data({ type: "ping" }),
		data({ error: { message: "late" } }),
	],
	// Lines behind the data.
	...["id: 5", ": comment", "retry: 10", "data:", 'data: {"a":1}'].flatMap(
		(line) =>
			[
				[],
				[data({ type: "message_start" }), data({ type: "content_block_stop" })],
			].map((events) => [
				...events,
				data({ error: { message: "early" } }).replace("\n\n", `\n${line}\n\n`),
				data({ error: { message: "late" } }),
			]),
	),
	[data({ error: { message: "one" } }) + data({ error: { message: "two" } })],
	['data: {\n  "error": {"message": "raw"}\n}\n\n'],
	['data: {\n  "type": "ping"\n}\n\n', data({ error: { message: "late" } })],
	// An event over two lines, and events without an empty line between them, both over 256 KB.
	[
		'data: {"type":"message_start",\ndata: "pad":"',
		...Array(3).fill("x".repeat(100_000)),
		'"}\n\n',
		data({ error: { message: "held" } }),
	],
	[
		'data: {"type":"message_start",\ndata: "pad":"',
		"x".repeat(300_000),
		'",\n',
		'data: "z":1',
		"}\n\n",
		data({ error: { message: "late" } }),
	],
	[
		...Array(3).fill(`data: {"type":"ping","pad":"${"x".repeat(100_000)}"}\n`),
		'data: {"error":{"message":"late"}}\n\n',
	],
	// Up to 4 MB are held back.
	...[419_000, 419_500].map((size) => [
		...Array(10).fill(`: ${"x".repeat(size)}\n\n`),
		data({ error: {} }),
	]),
	...errors.map((error) => [data({ error })]),
];

/** What Amazon's event stream says when it breaks. */
export const exceptions = [
	{ __aws_event_type: "throttlingException", message: "Too many" },
	{ __aws_event_type: "validationException", message: "Bad input" },
	{ __aws_event_type: "accessDeniedException", Message: "No" },
	{ __aws_event_type: "internalServerException" },
	{ __aws_event_type: "modelNotReadyException", message: null },
	{
		__aws_event_type: "modelStreamErrorException",
		message: "outer",
		originalMessage: "inner",
		originalStatusCode: 429,
	},
	{ __aws_event_type: "modelTimeoutException", message: "late" },
	{ __aws_event_type: "resourceNotFoundException", message: "gone" },
	{ __aws_event_type: "serviceQuotaExceededException", message: "quota" },
	{ __aws_event_type: "serviceUnavailableException", message: "" },
	{ __aws_event_type: "newException", message: "?" },
	{ __aws_event_type: "contentBlockDelta" },
];
