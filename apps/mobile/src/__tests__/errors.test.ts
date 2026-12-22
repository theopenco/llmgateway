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
		'Error from provider openai: 400 Bad Request {"error":{"message":"Your request was rejected by the safety system."}}',
		"Your request was rejected by the safety system.",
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
