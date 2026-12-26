import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	vi,
} from "vitest";

import {
	answerRefusedUrls,
	findDifferences,
	PUBLIC_HOST,
	startFakeNetwork,
} from "@llmgateway/shared/fake-network";

import {
	deliverDataStreamBatch,
	validateDataStreamConfig,
} from "./data-streams.js";
import {
	runProviderKeySmokeTest,
	runProviderModelVerification,
} from "./model-verification.js";
import { processImageUrl } from "./process-image-url.js";
import { validateProviderKey } from "./validate-provider-key.js";

import type { ProviderModelVerificationTarget } from "@llmgateway/db";
import type {
	FakeNetwork,
	RefusalStage,
} from "@llmgateway/shared/fake-network";

const ALL: RefusalStage[] = ["text", "lookup", "request", "rebind"];
const SECRET = { signingSecret: "0123456789abcdef" };

let network: FakeNetwork;

beforeAll(async () => {
	network = await startFakeNetwork((_request, response) => {
		response.writeHead(200, { "content-type": "image/png" });
		response.end("image");
	});
});

afterAll(async () => {
	await network.close();
});

beforeEach(() => {
	network.reset();
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
});

afterEach(() => {
	vi.unstubAllEnvs();
});

const describeError = (error: unknown) =>
	error instanceof Error
		? {
				text: String(error),
				cause: String(error.cause),
				fields: Object.fromEntries(Object.entries(error)),
			}
		: error;

async function settle(run: () => unknown) {
	try {
		await run();
		return "accepted";
	} catch (error) {
		return describeError(error);
	}
}

function target(decisions: boolean): ProviderModelVerificationTarget {
	return {
		providerId: "invented-carrier",
		modelName: "invented-model",
		apiFormat: "chat-completions",
		decisions,
	} as unknown as ProviderModelVerificationTarget;
}

const stream = (url: string) => ({
	id: "stream",
	organizationId: "org-id",
	source: "audit_logs" as const,
	destination: "webhook" as const,
	config: { url },
});

const CALLERS: [string, RefusalStage[], (url: string) => unknown][] = [
	["an image", ALL, (url) => processImageUrl(url)],
	["an image in production", ALL, (url) => processImageUrl(url, true)],
	[
		"a data stream delivery",
		["text", "lookup", "request"],
		(url) =>
			deliverDataStreamBatch(stream(url), SECRET, [
				{
					id: "event",
					type: "audit_log",
					timestamp: "2026-01-01T00:00:00.000Z",
					organizationId: "org-id",
				},
			]),
	],
];

it.each(CALLERS)("refuses %s with the same error", async (_, stages, send) => {
	const answers = await answerRefusedUrls(network, stages, "/file", ({ url }) =>
		settle(() => send(url)),
	);
	expect(answers.length).toBeGreaterThan(10);
	expect(answers[0].answer).not.toBe("accepted");
	expect(findDifferences(answers)).toEqual([]);
});

it.each([false, true])(
	"names no reason in a key test, decisions: %s",
	async (decisions) => {
		const answers = await answerRefusedUrls(
			network,
			["text", "lookup", "request"],
			"/v1",
			({ url }) =>
				runProviderKeySmokeTest({
					target: target(decisions),
					token: "token",
					baseUrl: url,
					skipEnvVars: true,
				}),
		);
		expect(answers[0].answer).toEqual(expect.any(String));
		expect(findDifferences(answers)).toEqual([]);
	},
);

it("names no reason in the checks of a verification", async () => {
	const answers = await answerRefusedUrls(
		network,
		["text", "lookup"],
		"/v1",
		async ({ url }) =>
			(
				await runProviderModelVerification({
					target: target(true),
					token: "token",
					baseUrl: url,
					skipEnvVars: true,
					checkPostQuantumTls: true,
				})
			).checks,
	);
	expect(findDifferences(answers)).toEqual([]);
});

it("names no reason when a key is validated", async () => {
	const answers = await answerRefusedUrls(
		network,
		["lookup", "request"],
		"",
		({ url }) => validateProviderKey("openai", "token", url),
	);
	// Saving a key refuses a name with an internal address before this.
	const refused = answers.filter(({ name }) =>
		/without|fails|times out|login|redirect/.test(name),
	);
	expect(refused).toHaveLength(6);
	expect(findDifferences(refused)).toEqual([]);
});

it("names no reason when a data stream is saved", async () => {
	const http = await settle(() =>
		validateDataStreamConfig(
			"webhook",
			{ url: `http://${PUBLIC_HOST}` },
			SECRET,
		),
	);
	const delivery = await settle(() =>
		deliverDataStreamBatch(stream("https://internal-service.example"), SECRET, [
			{
				id: "event",
				type: "audit_log",
				timestamp: "2026-01-01T00:00:00.000Z",
				organizationId: "org-id",
			},
		]),
	);
	expect((http as { text: string }).text.replace(/^\w+: /, "")).toBe(
		(delivery as { text: string }).text.replace(/^\w+: /, ""),
	);
});

it("accepts any URL with the guard off", async () => {
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
	expect(
		await processImageUrl("https://internal-service.example/file"),
	).toMatchObject({ mimeType: "image/png" });
	expect(() =>
		validateDataStreamConfig(
			"webhook",
			{ url: "http://internal-service.example" },
			SECRET,
		),
	).not.toThrow();
});

it("accepts a public URL as before", async () => {
	expect(await processImageUrl(`https://${PUBLIC_HOST}/file`)).toEqual({
		data: Buffer.from("image").toString("base64"),
		mimeType: "image/png",
	});
});
