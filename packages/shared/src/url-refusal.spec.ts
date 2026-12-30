import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
	answerRefusedUrls,
	findDifferences,
	PUBLIC_HOST,
	SEARCHED_HOST,
	startFakeNetwork,
} from "./fake-network.js";
import * as nodeGuards from "./url-safety-node.js";
import * as guards from "./url-safety.js";

import type { FakeNetwork, RefusalStage } from "./fake-network.js";
import type { IncomingHttpHeaders } from "node:http";

let network: FakeNetwork;
let received: IncomingHttpHeaders;

beforeAll(async () => {
	network = await startFakeNetwork((request, response) => {
		received = request.headers;
		if (request.url === "/stream") {
			// Never ends, so a caller only sees it when it is not held back.
			response.write("first");
			return;
		}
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

const LOOKUPS: [string, (url: string) => Promise<unknown>][] = [
	["the check of a URL", nodeGuards.assertSafeProviderUrl],
	["a connection", nodeGuards.fetchSafeUserUrl],
	["a connection to a provider", nodeGuards.fetchSafeProviderUrl],
];

it.each(LOOKUPS)("looks up absolute names for %s", async (_name, run) => {
	const recovering = "recovering-lookup.example";
	for (const [host, asked] of [
		[PUBLIC_HOST, [`${PUBLIC_HOST}.`]],
		[`${PUBLIC_HOST}.`, [`${PUBLIC_HOST}.`]],
		[recovering, [`${recovering}.`, `${recovering}.`]],
	] as const) {
		network.reset();
		await run(`https://${host}/file`);
		expect(network.lookups).toEqual(asked);
	}
});

it.each(LOOKUPS)("adds no search ending to a name for %s", async (_, run) => {
	await expect(run(`https://${SEARCHED_HOST}/file`)).rejects.toMatchObject({
		message: guards.REFUSED_URL_MESSAGE,
		refusal: { reason: "no DNS record", host: SEARCHED_HOST },
	});
});

it("keeps the host of a request as it was sent", async () => {
	for (const host of [PUBLIC_HOST, `${PUBLIC_HOST}.`]) {
		network.reset();
		await nodeGuards.fetchSafeUserUrl(`https://${host}/file`);
		expect(network.connections).toEqual([host]);
		expect(received.host).toBe(host);
	}
});

it("looks up a plain address as it is", async () => {
	await nodeGuards.assertSafeProviderUrl("https://8.8.8.8/file");
	expect(network.lookups).toEqual(["8.8.8.8"]);
});

it("looks up names as they are with the guard off", async () => {
	vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
	await nodeGuards.fetchSafeUserUrl(`https://${PUBLIC_HOST}/file`);
	await nodeGuards.assertSafeResolvedUserUrl(`https://${PUBLIC_HOST}/file`);
	expect(network.lookups).toEqual([PUBLIC_HOST, PUBLIC_HOST]);
});

it("sends a form to a provider, checked when connecting", async () => {
	const body = new FormData();
	body.set("model", "invented-model");
	const response = await nodeGuards.fetchSafeProviderUrl(
		`https://${PUBLIC_HOST}/v1`,
		{ method: "POST", body },
	);
	expect(await response.text()).toBe("ok");
	expect(received["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
});

it("stops a provider request with its signal", async () => {
	const reason = new Error("stopped");
	await expect(
		nodeGuards.fetchSafeProviderUrl(`https://${PUBLIC_HOST}/v1`, {
			signal: AbortSignal.abort(reason),
		}),
	).rejects.toBe(reason);
});

it("passes a provider's stream on, and stops it with its signal", async () => {
	const controller = new AbortController();
	const response = await nodeGuards.fetchSafeProviderUrl(
		`https://${PUBLIC_HOST}/stream`,
		{ signal: controller.signal },
	);
	const reader = response.body!.getReader();
	expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
	controller.abort();
	await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
});
