import {
	ApiError,
	assertResponseOk,
	errorMessage,
	readableMessage,
} from "@/api/errors";

test("reads API and gateway error envelopes", () => {
	expect(errorMessage({ message: "Session expired" }, "Fallback")).toBe(
		"Session expired",
	);
	expect(
		errorMessage({ error: { message: "Insufficient credits" } }, "Fallback"),
	).toBe("Insufficient credits");
	expect(errorMessage({ error: "Model unavailable" }, "Fallback")).toBe(
		"Model unavailable",
	);
	expect(errorMessage({ error: { unexpected: true } }, "Fallback")).toBe(
		"Fallback",
	);
});

test("preserves HTTP status when a proxy returns HTML", async () => {
	const response = new Response("<html>Unavailable</html>", { status: 503 });
	await expect(assertResponseOk(response)).rejects.toEqual(
		new ApiError("Request failed (503). Please try again.", 503),
	);
});

test.each([
	[
		'Error from provider anthropic: 401 Unauthorized {"type":"error","error":{"message":"invalid x-api-key"},"request_id":"req_1"}',
		"This model could not answer right now. Try again, or choose another model.",
	],
	[
		"Error from provider openai: 503 Service Unavailable",
		"This model could not answer right now. Try again, or choose another model.",
	],
	[
		"No API key set in environment for provider: example",
		"This model could not answer right now. Try again, or choose another model.",
	],
	[
		"Incorrect API key provided. You can obtain an API key from https://example.test.",
		"This model could not answer right now. Try again, or choose another model.",
	],
	[
		"Unauthorized: Invalid LLMGateway API token. The token could not be found.",
		"This model could not answer right now. Try again, or choose another model.",
	],
	[
		"The upstream provider could not complete this request. Please retry later.",
		"This model could not answer right now. Try again, or choose another model.",
	],
	[
		"All provider attempts failed",
		"This model could not answer right now. Try again, or choose another model.",
	],
	[
		'Error from provider openai: 400 Bad Request {"error":{"message":"Your request was rejected by the safety system."}}',
		"Your request was rejected by the safety system.",
	],
	[
		"Model grok-4-7 does not support document input. Remove the file content or use a document-capable model.",
		"This model cannot read that file. Remove it, or choose another model.",
	],
	[
		"Too many concurrent image generations for this organization (limit: 1). Retry shortly, or reduce image request concurrency. Limits rise with your trust tier.",
		"Another picture is still being made. Try again once it is done.",
	],
	[
		"Too many concurrent video generations for this organization (limit: 1). Retry shortly, or reduce the number of running video jobs. Limits rise with your trust tier.",
		"Another video is still being made. Try again once it is done.",
	],
	[
		"Organization org_1 has 2 running request(s) that may cost up to $1.20, and this request may cost up to $0.80; together they exceed its $1.50 credit balance. Retry when running requests finish, lower max_tokens, or add credits.",
		"Your other requests are using the rest of this allowance. Try again once they are done.",
	],
	[
		"Organization org_1 has reached its daily spend limit of $25. Try again later or contact support to raise your limit.",
		"This workspace has used its allowance for now. Try again later.",
	],
	[
		"Rate limit exceeded for free models. Please try again later or use paid models.",
		"Free models have had a lot to do. Try again later, or choose another model.",
	],
	[
		"Rate limit exceeded for /v1/chat/completions. Please retry after 12 seconds.",
		"That was a lot at once. Wait a moment, then try again.",
	],
	[
		"Rate limit exceeded: maximum 10 requests per minute for this provider/model. Please try again later.",
		"That was a lot at once. Wait a moment, then try again.",
	],
	[
		"Model claude-opus-5-5 is not available on the Starter chat plan. Upgrade to Plus or Pro at lounge.llmgateway.io/pricing to access frontier models.",
		"This model is not part of this workspace. Choose another model.",
	],
	[
		"Realtime sessions are not available for coding or chat plan organizations. Use a regular pay-as-you-go organization.",
		"Calls and live transcription are not part of this workspace. Switch to another one to use them.",
	],
	[
		"Organization has insufficient credits to continue this session.",
		"This workspace has no allowance left for this model.",
	],
	[
		"Your Lounge allowance is used up. Manage your membership on the website.",
		"This workspace has no allowance left for this model.",
	],
	[
		"Something new. Please upgrade your plan to go on.",
		"This workspace has no allowance left for this model.",
	],
	[
		"Choose a model that reads pictures.",
		"Choose a model that reads pictures.",
	],
])("turns %s into words people can use", (message, expected) => {
	expect(readableMessage(message)).toBe(expected);
});

test("a gateway failure reaches the screen without raw provider data", async () => {
	const response = new Response(
		JSON.stringify({
			error: {
				message:
					'Error from provider google: 500 Internal {"error":{"message":"oops"}}',
			},
		}),
		{ status: 500 },
	);
	await expect(assertResponseOk(response)).rejects.toEqual(
		new ApiError(
			"This model could not answer right now. Try again, or choose another model.",
			500,
		),
	);
});
