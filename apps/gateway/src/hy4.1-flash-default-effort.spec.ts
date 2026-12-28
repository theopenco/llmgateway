import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { overrideProviderPriorities } from "./test-utils/routing-priority.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

const TOKEN = "real-token-default-effort";
// The ids each provider is sent for `hy4.1-flash`.
const UPSTREAM_IDS = {
	deepinfra: "tencent/Hy4.1-flash",
	tencent: "hy4-flash",
} as const;
type Served = keyof typeof UPSTREAM_IDS;

describe("hy4.1-flash without a thinking level", () => {
	const harness = createGatewayApiTestHarness();
	let sent: Record<string, unknown>[] = [];
	let failing: Served | undefined;

	beforeEach(async () => {
		sent = [];
		failing = undefined;
		resetKeyHealth();
		await db.insert(tables.apiKey).values({
			id: "token-default-effort",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values(
			(["deepinfra", "tencent"] as const).map((provider) => {
				const id = `pk-default-effort-${provider}`;
				return {
					id,
					...encryptProviderKeyForStorage(`sk-${provider}-test`, id, "org-id"),
					provider,
					organizationId: "org-id",
					baseUrl: harness.mockServerUrl,
				};
			}),
		);
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const body =
				typeof init?.body === "string"
					? (JSON.parse(init.body) as Record<string, unknown>)
					: {};
			if (Object.values<unknown>(UPSTREAM_IDS).includes(body.model)) {
				sent.push(body);
				if (failing && body.model === UPSTREAM_IDS[failing]) {
					return Response.json(
						{ error: { message: "Internal server error" } },
						{ status: 500 },
					);
				}
			}
			return await originalFetch(input, init);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function send(path: string, body: Record<string, unknown>) {
		const res = await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
			},
			body: JSON.stringify(body),
		});
		return { status: res.status, text: await res.text() };
	}

	const messages = [{ role: "user", content: "Hello!" }];
	const chat = { path: "/v1/chat/completions", base: { messages } };
	const anthropic = {
		path: "/v1/messages",
		base: { messages, max_tokens: 4096 },
	};
	const responses = { path: "/v1/responses", base: { input: "Hello!" } };

	const cases = [
		{ name: "no level", ...chat, extra: {}, effort: undefined },
		{
			name: "a null level",
			...chat,
			extra: { reasoning_effort: null },
			effort: undefined,
		},
		{
			name: "none",
			...chat,
			extra: { reasoning_effort: "none" },
			effort: "none",
		},
		{
			name: "low",
			...chat,
			extra: { reasoning_effort: "low" },
			effort: "low",
		},
		{
			name: "reasoning.effort none",
			...chat,
			extra: { reasoning: { effort: "none" } },
			effort: "none",
		},
		{ name: "no level", ...anthropic, extra: {}, effort: undefined },
		{
			name: "thinking disabled",
			...anthropic,
			extra: { thinking: { type: "disabled" } },
			effort: "none",
		},
		{
			name: "output_config.effort low",
			...anthropic,
			extra: { output_config: { effort: "low" } },
			effort: "low",
		},
		{ name: "no level", ...responses, extra: {}, effort: undefined },
		{
			name: "none",
			...responses,
			extra: { reasoning: { effort: "none" } },
			effort: "none",
		},
		{
			name: "low",
			...responses,
			extra: { reasoning: { effort: "low" } },
			effort: "low",
		},
	];

	test.each(cases)(
		"$path with $name: DeepInfra thinks as deep as Tencent",
		async ({ path, base, extra, effort }) => {
			for (const provider of ["deepinfra", "tencent"] as const) {
				sent = [];
				const { status, text } = await send(path, {
					model: `${provider}/hy4.1-flash`,
					...base,
					...extra,
				});
				expect(status, text).toBe(200);
				expect(sent.map((body) => body.model)).toEqual([
					UPSTREAM_IDS[provider],
				]);
				expect(sent[0].reasoning_effort).toBe(
					effort ?? (provider === "deepinfra" ? "high" : undefined),
				);
			}
		},
	);

	test("a streamed request without a level is sent high too", async () => {
		const { status, text } = await send(chat.path, {
			model: "deepinfra/hy4.1-flash",
			messages,
			stream: true,
		});
		expect(status, text).toBe(200);
		expect(sent.map((body) => body.reasoning_effort)).toEqual(["high"]);
	});

	test("routing to DeepInfra sends high", async () => {
		overrideProviderPriorities({ deepinfra: 2 });
		const { status, text } = await send(chat.path, {
			model: "hy4.1-flash",
			messages,
		});
		expect(status, text).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			model: UPSTREAM_IDS.deepinfra,
			reasoning_effort: "high",
		});
	});

	test.each([
		["tencent", "deepinfra"],
		["deepinfra", "tencent"],
	] as const)(
		"a fallback from %s to %s keeps each provider's own request",
		async (first, second) => {
			overrideProviderPriorities({ [first]: 2 });
			failing = first;
			const { status, text } = await send(chat.path, {
				model: "hy4.1-flash",
				messages,
			});
			expect(status, text).toBe(200);
			expect(sent.at(0)?.model).toBe(UPSTREAM_IDS[first]);
			expect(sent.at(-1)?.model).toBe(UPSTREAM_IDS[second]);
			for (const body of sent) {
				expect(body.reasoning_effort).toBe(
					body.model === UPSTREAM_IDS.deepinfra ? "high" : undefined,
				);
			}
		},
	);

	test("the log keeps the level the caller set, which is none", async () => {
		await send(chat.path, { model: "deepinfra/hy4.1-flash", messages });
		const [log] = await waitForLogs(1);
		expect(log.reasoningEffort).toBeNull();
		expect(log.upstreamRequest).toMatchObject({ reasoning_effort: "high" });
	});
});
