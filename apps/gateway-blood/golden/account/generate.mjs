// What the compiled TypeScript makes of provider errors that concern the platform's own account. Run
// through generate.sh.
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const load = async (path) => await import(`${WT}/${path}`);
const { namesAccount } = await load("apps/gateway/dist/lib/account-wording.js");
const { platformErrorMessage, platformEmbeddedErrorMessage, streamErrorBody } =
	await load("apps/gateway/dist/lib/provider-account-errors.js");
const { isOwnMessage } = await load("packages/shared/dist/customer-log.js");

const texts = [
	"",
	"plain words",
	"Your API key is wrong",
	"apikey",
	"api_keys",
	"api-key!",
	"xapi key",
	"API  key",
	"billing",
	"rebilling",
	"billing2",
	"see Billing.",
	"credit balance is low",
	"credit  balance",
	"projects/my-app-1/locations",
	"/project/a_b?c",
	"projects/",
	"project 123456",
	"project 12345",
	"project number: 1234567 is off",
	"project id#1234567",
	"project id 1234567",
	"project number1234567",
	"project\u00a0 1234567",
	"project \u00a0: 1234567",
	"project : : 1234567",
	"org-abcdefgh",
	"org-abcdefg",
	"proj_12345678zz-9",
	"myorg-abcdefgh",
	"ORG_ABCDEFGH and proj-abcdefgh",
	"é-billing-é",
	"é billing",
	"billing and apikey and projects/a",
	Array.from({ length: 21 }, (_, i) => `projects/p${i}`).join(" "),
	Array.from({ length: 20 }, (_, i) => `projects/p${i}`).join(" "),
];
const everything = Array.from({ length: 30 }, (_, i) => `projects/p${i}`);
const requests = [
	undefined,
	{},
	{ tools: [{ name: "billing" }] },
	{ billing: 1, "projects/a": [{ x: "the apikey" }] },
	{ a: "projects/my-app-1 org-abcdefgh project 1234567", b: everything },
	{ a: "projects/a-b" },
	{ a: "Billing API key" },
];
const names = texts.flatMap((text) =>
	requests.map((request) => ({
		text,
		request: request && JSON.stringify(request),
		names: namesAccount(text, request),
	})),
);

const own = [
	...["Audio download failed with status 503", "Video generation failed"],
	...[
		"Audio download failed with status 403",
		"MiniMax video generation failed",
	],
	...[
		"Audio download failed with status ",
		"Streaming buffer exceeded 50MB limit",
	],
	...["Response body is larger than 5 MB", "Response body is larger than x MB"],
	...[
		"Upstream provider error (502 Bad Gateway)",
		"Upstream provider error (500)",
	],
	...["No response body from provider", "No response body from provider."],
	"The operation was aborted due to timeout",
	'The provider answered 200 but ended the response early with finish_reason "error".',
	'The provider answered 429 but ended the response early with finish_reason "error".',
	'Upstream provider terminated the stream with finish_reason "timeout"',
	'Upstream provider terminated the stream with finish_reason "timeout"..',
	'Upstream provider terminated the stream with finish_reason "stop"',
	"Video generation timed out after 60 seconds without reaching a terminal state",
	...["terminated", "fetch failed"],
].map((text) => ({ text, own: isOwnMessage(502, text) }));

const errors = [
	{ message: "m" },
	{ message: "The billing address", code: "invalid_value", param: "tools" },
	{ message: "billing", type: "invalid_request_error", param: "billing" },
	{ message: "m billing", type: "invalid_request_error", code: "billing_off" },
	{ message: "too long", code: "context_length_exceeded", param: "messages" },
	{ message: "too long", type: "context_length_exceeded" },
	{ message: "m", code: "InvalidParameter.Value" },
	{ message: "api key", code: 400, status: "INVALID", param: ["x"] },
	{ message: "api key", code: 503 },
	{ message: "m", type: "rate_limit_error" },
	{
		message: "see billing",
		type: "invalid_request_error",
		code: "org_is_off",
		details: { error_code: "too_big", other: 1 },
	},
	{
		message: "see billing",
		type: "invalid_request_error",
		details: { error_code: "credit_balance" },
	},
	{ message: "identifier_blocked", code: "identifier_blocked" },
];
const asked = [undefined, { tools: [{ name: "billing" }] }];
const embedded = errors.flatMap((error) =>
	["openai", "quartz"].flatMap((provider) =>
		asked.map((request) => {
			const responseText = JSON.stringify({ error });
			return {
				error: JSON.stringify(error),
				text: responseText,
				stealth: provider === "quartz",
				request: request && JSON.stringify(request),
				message: platformEmbeddedErrorMessage({
					provider,
					error,
					responseText,
					credentialSource: "platform",
					request,
				}),
			};
		}),
	),
);
const refusals = texts.map((text) => ({
	text,
	client: platformErrorMessage({
		finishReason: "client_error",
		responseText: text,
		credentialSource: "platform",
	}),
	gateway: platformErrorMessage({
		finishReason: "gateway_error",
		responseText: text,
		credentialSource: "platform",
	}),
}));

const bodies = [];
for (const error of errors) {
	for (const around of [{}, { note: "see billing" }]) {
		for (const errorType of ["client_error", "upstream_error"]) {
			for (const provider of ["openai", "quartz"]) {
				for (const credentialSource of ["platform", "byok"]) {
					const options = {
						statusCode: 400,
						errorType,
						message: error.message,
						code: typeof error.code === "string" ? error.code : errorType,
						providerType: error.type ?? "stream_error",
						param: error.param,
						responseText: JSON.stringify({ error, ...around }),
					};
					const request = asked[bodies.length % 2];
					bodies.push({
						...options,
						param: JSON.stringify(error.param),
						platform: credentialSource === "platform",
						stealth: provider === "quartz",
						request: request && JSON.stringify(request),
						body: streamErrorBody({
							...options,
							provider,
							credentialSource,
							request,
						}),
					});
				}
			}
		}
	}
}
for (const message of ["terminated", "No response body from provider"]) {
	const options = {
		statusCode: 502,
		errorType: "upstream_error",
		message,
		code: "stream_read_error",
		providerType: "stream_read_error",
		responseText: "",
	};
	bodies.push({
		...options,
		platform: true,
		stealth: false,
		body: streamErrorBody({
			...options,
			provider: "openai",
			credentialSource: "platform",
			request: {},
		}),
	});
}
writeFileSync(
	`${TESTDATA}/account-errors.json`,
	`${JSON.stringify({ names, own, embedded, refusals, bodies })}\n`,
);
process.exit(0);
