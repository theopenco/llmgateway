import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
	answerRefusedUrls,
	findDifferences,
	PUBLIC_HOST,
	startFakeNetwork,
} from "./fake-network.js";
import * as nodeGuards from "./url-safety-node.js";
import * as guards from "./url-safety.js";

import type { FakeNetwork, RefusalStage } from "./fake-network.js";

let network: FakeNetwork;

beforeAll(async () => {
	network = await startFakeNetwork((_request, response) => {
		response.end("ok");
	});
});

afterAll(async () => {
	await network.close();
});

beforeEach(() => {
	network.reset();
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
});

/** The text, the fields and the causes of an error. */
function describeError(error: unknown): unknown {
	return error instanceof Error
		? {
				text: String(error),
				json: JSON.stringify(error),
				fields: Object.fromEntries(Object.entries(error)),
				cause: describeError(error.cause),
			}
		: error;
}

// Every exported guard, so a new one cannot bring its own text.
const all = Object.entries({ ...guards, ...nodeGuards }).filter(
	(entry): entry is [string, (url: string) => unknown] =>
		/^(assertSafe|fetchSafe)/.test(entry[0]) && typeof entry[1] === "function",
);

it.each(all)(
	"%s refuses every URL with the same error",
	async (name, guard) => {
		const stages: RefusalStage[] = name.startsWith("fetch")
			? ["text", "lookup", "request"]
			: name in guards
				? ["text"]
				: ["text", "lookup"];
		const answers = await answerRefusedUrls(
			network,
			stages,
			"/file",
			async ({ url }) => {
				try {
					await guard(url);
					return "accepted";
				} catch (error) {
					return describeError(error);
				}
			},
		);
		expect(answers.length).toBeGreaterThan(5);
		expect(answers[0].answer).not.toBe("accepted");
		expect(findDifferences(answers)).toEqual([]);
	},
);

it.each(all)("%s accepts a public URL", async (_name, guard) => {
	await guard(`https://${PUBLIC_HOST}/file`);
});

it("asks again when a lookup fails for a moment", async () => {
	const url = "https://recovering-lookup.example/file";
	await nodeGuards.assertSafeProviderUrl(url);
	network.reset();
	const response = await nodeGuards.fetchSafeUserUrl(url);
	expect(await response.text()).toBe("ok");
});

it("refuses a name that changes between the check and the connection", async () => {
	const url = "https://changing-service.example/file";
	await nodeGuards.assertSafeProviderUrl(url);
	await expect(nodeGuards.fetchSafeUserUrl(url)).rejects.toThrow();
	expect(network.connections).toEqual([]);
});
