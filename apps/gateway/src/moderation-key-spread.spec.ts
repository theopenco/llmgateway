import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { cdb, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { CONTENT_FILTER_SETTING_ID } from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { resetContentFilterCredentialCooldowns } from "./chat/tools/content-filter-credential.js";
import { checkOpenAIContentFilter } from "./chat/tools/openai-content-filter.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import {
	findManagedProviderKey,
	getContentFilterSettings,
} from "./lib/cached-queries.js";
import { withManagedKeySelection } from "./lib/managed-key-selection.js";
import { resetModerationKeySpread } from "./lib/moderation-key-spread.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { clearCache } from "./test-utils/test-helpers.js";

import type * as CachedQueries from "./lib/cached-queries.js";

vi.mock("./lib/cached-queries.js", async (importOriginal) => {
	const original = await importOriginal<typeof CachedQueries>();
	return {
		...original,
		getContentFilterSettings: vi.fn(original.getContentFilterSettings),
	};
});

interface Answer {
	status: number;
	retryAfter?: number;
}

const MODERATION_PATH = "/v1/moderations";

describe("spreading OpenAI moderation over the managed keys", () => {
	const harness = createGatewayApiTestHarness();
	let previousProviderEnv = new Map<string, string | undefined>();
	let sequence = 0;

	beforeEach(async () => {
		resetKeyHealth();
		resetContentFilterCredentialCooldowns();
		resetModerationKeySpread();
		vi.mocked(getContentFilterSettings).mockClear();
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		previousProviderEnv = new Map(
			Object.entries(process.env).filter(([name]) => name.startsWith("LLM_")),
		);
		for (const name of previousProviderEnv.keys()) {
			process.env[name] = "";
		}
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		await storeSetting(null);
		await harness.setProjectMode("credits");
		await cdb.insert(tables.apiKey).values({
			id: "spread-api-key",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Moderation key spread test key",
			createdBy: "user-id",
		});
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		for (const name of [
			"LLM_OPENAI_API_KEY",
			"LLM_OPENAI_API_KEY__ENTERPRISE",
			"LLM_OPENAI_BASE_URL",
		]) {
			Reflect.deleteProperty(process.env, name);
		}
		for (const [name, value] of previousProviderEnv) {
			process.env[name] = value;
		}
		await storeSetting(null);
	});

	/** The stored settings row; null removes it. */
	async function storeSetting(value: Record<string, unknown> | null) {
		await cdb
			.delete(tables.systemSetting)
			.where(eq(tables.systemSetting.id, CONTENT_FILTER_SETTING_ID));
		if (value) {
			await cdb.insert(tables.systemSetting).values({
				id: CONTENT_FILTER_SETTING_ID,
				enabled: true,
				value: JSON.stringify(value),
			});
		}
		await clearCache();
	}

	const spreadOn = async () => {
		await storeSetting({ spreadModerationKeys: true });
	};

	async function seedKey(
		id: string,
		sortOrder: number,
		extra: Partial<typeof tables.providerKey.$inferInsert> = {},
	) {
		await cdb.insert(tables.providerKey).values({
			id,
			provider: "openai",
			managed: true,
			organizationId: null,
			sortOrder,
			config: { baseUrl: harness.mockServerUrl },
			...encryptProviderKeyForStorage(`token-${id}`, id, null),
			...extra,
		});
	}

	/** Key ids in the order they were sent upstream; `failing` answer an error. */
	function observeUpstream(failing: Record<string, Answer> = {}) {
		const attempts: string[] = [];
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.startsWith(harness.mockServerUrl)) {
				throw new Error("Unexpected non-local upstream");
			}
			const id = new Headers(init?.headers)
				.get("authorization")
				?.replace("Bearer token-", "");
			if (id) {
				attempts.push(id);
				const answer = failing[id];
				if (answer) {
					return new Response(
						JSON.stringify({ error: { message: "Upstream refused" } }),
						{
							status: answer.status,
							headers: {
								"Content-Type": "application/json",
								...(answer.retryAfter !== undefined && {
									"retry-after": String(answer.retryAfter),
								}),
							},
						},
					);
				}
			}
			return await originalFetch(input, init);
		});
		return attempts;
	}

	async function post(path: string, body: Record<string, unknown>) {
		return await app.request(path, {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
		});
	}

	async function moderate(count = 1) {
		const statuses: number[] = [];
		for (let i = 0; i < count; i++) {
			const response = await post(MODERATION_PATH, {
				input: `Spread test ${sequence++}`,
			});
			await response.text();
			statuses.push(response.status);
		}
		return statuses;
	}

	/** Our own filter's OpenAI call; `true` when it got a verdict. */
	async function filter(count = 1) {
		const verdicts: boolean[] = [];
		for (let i = 0; i < count; i++) {
			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: `Spread filter test ${sequence++}` }],
				{
					requestId: "request-id",
					organizationId: "org-id",
					projectId: "project-id",
					apiKeyId: "spread-api-key",
				},
			);
			verdicts.push(result.results.length === 1);
		}
		return verdicts;
	}

	/** Moves `Date` only, so timers and sockets keep running. */
	function advanceClock(ms: number) {
		const now = Date.now() + ms;
		vi.useFakeTimers({ toFake: ["Date"], now });
	}

	const countOf = (attempts: string[], id: string) =>
		attempts.filter((attempt) => attempt === id).length;

	describe("/v1/moderations", () => {
		it.each([
			["the setting is missing", null],
			["the stored value is from before the setting", { enabled: true }],
			["the setting is off", { spreadModerationKeys: false }],
		])("starts every call at the first key while %s", async (_, stored) => {
			await storeSetting(stored);
			await seedKey("second", 1);
			await seedKey("first", 0);
			const attempts = observeUpstream();
			expect(await moderate(4)).toEqual([200, 200, 200, 200]);
			expect(attempts).toEqual(["first", "first", "first", "first"]);
		});

		it("keeps returning to a rate-limited first key while off", async () => {
			await seedKey("first", 0);
			await seedKey("second", 1);
			const attempts = observeUpstream({
				first: { status: 429, retryAfter: 60 },
			});
			expect(await moderate(2)).toEqual([200, 200]);
			expect(attempts).toEqual(["first", "second", "first", "second"]);
		});

		it("takes turns over two eligible keys", async () => {
			await spreadOn();
			await seedKey("first", 0);
			await seedKey("second", 1);
			const attempts = observeUpstream();
			expect(await moderate(6)).toEqual(Array(6).fill(200));
			expect(countOf(attempts, "first")).toBe(3);
			expect(countOf(attempts, "second")).toBe(3);
			expect(attempts[0]).not.toBe(attempts[1]);
		});

		it("takes even turns whatever moderation model the caller names", async () => {
			await spreadOn();
			await seedKey("first", 0);
			await seedKey("second", 1);
			const attempts = observeUpstream();
			for (const model of [
				"omni-moderation-latest",
				"omni-moderation-2024-09-26",
				"omni-moderation-latest",
				"omni-moderation-2024-09-26",
			]) {
				const response = await post(MODERATION_PATH, { model, input: "text" });
				expect(response.status, await response.text()).toBe(200);
			}
			expect(countOf(attempts, "first")).toBe(2);
			expect(countOf(attempts, "second")).toBe(2);
		});

		it("never uses a key that may not serve the call", async () => {
			await spreadOn();
			await seedKey("internal", 0, { trafficScope: "internal" });
			await seedKey("other-org", 1, {
				dedicatedOrganizationIds: ["another-org"],
			});
			await seedKey("enterprise", 2, { variant: "enterprise" });
			await seedKey("inactive", 3, { status: "inactive" });
			await seedKey("first", 4);
			await seedKey("second", 5);
			const attempts = observeUpstream({ first: { status: 429 } });
			expect(await moderate(4)).toEqual([200, 200, 200, 200]);
			expect(new Set(attempts)).toEqual(new Set(["first", "second"]));
		});

		it("stays on an organization's dedicated keys", async () => {
			await spreadOn();
			await seedKey("shared", 0);
			for (const [index, id] of ["own-a", "own-b"].entries()) {
				await seedKey(id, index + 1, { dedicatedOrganizationIds: ["org-id"] });
			}
			const attempts = observeUpstream();
			expect(await moderate(4)).toEqual([200, 200, 200, 200]);
			expect(countOf(attempts, "own-a")).toBe(2);
			expect(countOf(attempts, "own-b")).toBe(2);
		});

		it("moves off a rate-limited key and skips it until its retry-after ends", async () => {
			await spreadOn();
			await seedKey("first", 0);
			await seedKey("second", 1);
			await seedKey("third", 2);
			const failing: Record<string, Answer> = {
				first: { status: 429, retryAfter: 60 },
			};
			const attempts = observeUpstream(failing);
			// Three calls take a turn on every key, so `first` answers 429 once.
			expect(await moderate(3)).toEqual([200, 200, 200]);
			expect(countOf(attempts, "first")).toBe(1);

			// The free keys share the calls evenly.
			attempts.length = 0;
			expect(await moderate(6)).toEqual(Array(6).fill(200));
			expect(countOf(attempts, "first")).toBe(0);
			expect(countOf(attempts, "second")).toBe(3);
			expect(countOf(attempts, "third")).toBe(3);

			delete failing.first;
			attempts.length = 0;
			advanceClock(61_000);
			await moderate(3);
			expect(countOf(attempts, "first")).toBe(1);
		});

		it("keeps a key in turn after a 429 without a retry-after", async () => {
			await spreadOn();
			await seedKey("first", 0);
			await seedKey("second", 1);
			const attempts = observeUpstream({ first: { status: 429 } });
			expect(await moderate(4)).toEqual([200, 200, 200, 200]);
			expect(countOf(attempts, "first")).toBe(2);
		});

		it("behaves as before when every key is rate limited", async () => {
			const answers = {
				first: { status: 429, retryAfter: 60 },
				second: { status: 429, retryAfter: 60 },
			};
			await seedKey("first", 0);
			await seedKey("second", 1);
			const send = async () => {
				const response = await post(MODERATION_PATH, { input: "text" });
				return {
					status: response.status,
					retryAfter: response.headers.get("retry-after"),
					body: await response.text(),
				};
			};
			const attempts = observeUpstream(answers);
			const off = await send();
			expect(off.status).toBe(502);
			expect(off.retryAfter).not.toBeNull();
			expect(attempts).toEqual(["first", "second"]);

			await spreadOn();
			await send();
			attempts.length = 0;
			// Both are known to be limited: the usual order again.
			expect(await send()).toEqual(off);
			expect(attempts).toEqual(["first", "second"]);
		});

		it("uses a rate-limited key rather than only a revoked one", async () => {
			await spreadOn();
			await seedKey("revoked", 0);
			await seedKey("limited", 1);
			const failing: Record<string, Answer> = {
				revoked: { status: 401 },
				limited: { status: 429, retryAfter: 60 },
			};
			const attempts = observeUpstream(failing);
			expect(await moderate()).toEqual([502]);
			delete failing.limited;
			attempts.length = 0;
			expect(await moderate()).toEqual([200]);
			expect(attempts).toEqual(["limited"]);
		});

		it("reads the setting once per request, retries included", async () => {
			await spreadOn();
			for (const [index, id] of ["first", "second", "third"].entries()) {
				await seedKey(id, index);
			}
			const attempts = observeUpstream({
				first: { status: 500 },
				second: { status: 500 },
			});
			expect(await moderate()).toEqual([200]);
			expect(attempts).toEqual(["first", "second", "third"]);
			expect(getContentFilterSettings).toHaveBeenCalledOnce();
		});

		it("reads the setting once when env keys fail over", async () => {
			await spreadOn();
			process.env.LLM_OPENAI_API_KEY = "token-one,token-two,token-three";
			process.env.LLM_OPENAI_BASE_URL = harness.mockServerUrl;
			const attempts = observeUpstream({
				one: { status: 500 },
				two: { status: 500 },
				three: { status: 500 },
			});
			await moderate();
			expect(attempts).toHaveLength(3);
			expect(getContentFilterSettings).toHaveBeenCalledOnce();
		});

		it("stays on ordered keys for a request whose cursor failed", async () => {
			await spreadOn();
			for (const [index, id] of ["first", "second", "third"].entries()) {
				await seedKey(id, index, { selectionStrategy: "round_robin" });
			}
			const attempts = observeUpstream({ first: { status: 500 } });
			const originalEval = redisClient.eval.bind(redisClient);
			let cursorReads = 0;
			vi.spyOn(redisClient, "eval").mockImplementation(
				async (...args: Parameters<typeof originalEval>) => {
					if (String(args[2]).startsWith("managed-key-round-robin:")) {
						cursorReads++;
						// Down for the first read only; then on its second turn.
						if (cursorReads === 1) {
							throw new Error("cursor down");
						}
						return 1;
					}
					return await originalEval(...args);
				},
			);
			expect(await moderate()).toEqual([200]);
			expect(attempts).toEqual(["first", "second"]);
			expect(cursorReads).toBe(1);
		});

		it("spreads env keys, and skips a rate-limited one", async () => {
			process.env.LLM_OPENAI_API_KEY = "token-env0,token-env1,token-env2";
			process.env.LLM_OPENAI_BASE_URL = harness.mockServerUrl;
			const failing: Record<string, Answer> = {};
			const attempts = observeUpstream(failing);
			await moderate(3);
			expect(attempts).toEqual(["env0", "env0", "env0"]);

			await spreadOn();
			attempts.length = 0;
			await moderate(3);
			expect(attempts).toEqual(["env0", "env1", "env2"]);

			failing.env0 = { status: 429, retryAfter: 60 };
			failing.env1 = { status: 429, retryAfter: 60 };
			attempts.length = 0;
			expect(await moderate(3)).toEqual([200, 200, 200]);
			expect(attempts).toEqual(["env0", "env1", "env2", "env2", "env2"]);
		});

		it("tries a limited dedicated key before limited env keys", async () => {
			await spreadOn();
			process.env.LLM_OPENAI_API_KEY = "token-env0,token-env1";
			process.env.LLM_OPENAI_BASE_URL = harness.mockServerUrl;
			await seedKey("own", 0, {
				dedicatedOrganizationIds: ["org-id"],
				dedicatedFallback: true,
			});
			const failing: Record<string, Answer> = {
				own: { status: 429, retryAfter: 60 },
			};
			const attempts = observeUpstream(failing);
			// Only the dedicated key is limited: its fallback serves.
			expect(await moderate(3)).toEqual([200, 200, 200]);
			expect(countOf(attempts, "own")).toBe(1);

			failing.env0 = { status: 429, retryAfter: 60 };
			failing.env1 = { status: 429, retryAfter: 60 };
			expect(await moderate()).toEqual([502]);
			delete failing.own;
			attempts.length = 0;
			expect(await moderate()).toEqual([200]);
			expect(attempts).toEqual(["own"]);
		});

		it("tries a passed-over dedicated key once every env key failed", async () => {
			await spreadOn();
			process.env.LLM_OPENAI_API_KEY = "token-env0,token-env1";
			process.env.LLM_OPENAI_BASE_URL = harness.mockServerUrl;
			await seedKey("own", 0, {
				dedicatedOrganizationIds: ["org-id"],
				dedicatedFallback: true,
			});
			const failing: Record<string, Answer> = {
				own: { status: 429, retryAfter: 60 },
			};
			const attempts = observeUpstream(failing);
			expect(await moderate()).toEqual([200]);

			delete failing.own;
			failing.env0 = { status: 500 };
			failing.env1 = { status: 500 };
			attempts.length = 0;
			expect(await moderate()).toEqual([200]);
			expect([...attempts].sort()).toEqual(["env0", "env1", "own"]);
			expect(attempts.at(-1)).toBe("own");

			// Each key once, also when the passed-over one fails too.
			resetKeyHealth();
			failing.own = { status: 500 };
			attempts.length = 0;
			expect(await moderate()).toEqual([500]);
			expect([...attempts].sort()).toEqual(["env0", "env1", "own"]);
		});

		it("tries every passed-over dedicated key once the env keys failed", async () => {
			await spreadOn();
			process.env.LLM_OPENAI_API_KEY = "token-env0,token-env1";
			process.env.LLM_OPENAI_BASE_URL = harness.mockServerUrl;
			for (const [index, id] of ["own0", "own1"].entries()) {
				await seedKey(id, index, {
					dedicatedOrganizationIds: ["org-id"],
					dedicatedFallback: true,
				});
			}
			const failing: Record<string, Answer> = {
				own0: { status: 429, retryAfter: 60 },
				own1: { status: 429, retryAfter: 60 },
			};
			const attempts = observeUpstream(failing);
			expect(await moderate()).toEqual([200]);

			delete failing.own1;
			failing.own0 = { status: 500 };
			failing.env0 = { status: 500 };
			failing.env1 = { status: 500 };
			attempts.length = 0;
			expect(await moderate()).toEqual([200]);
			expect(attempts.slice(0, 2).sort()).toEqual(["env0", "env1"]);
			expect(attempts.slice(2)).toEqual(["own0", "own1"]);

			// Each key once, also when all of them fail.
			resetKeyHealth();
			failing.own1 = { status: 500 };
			attempts.length = 0;
			expect(await moderate()).toEqual([500]);
			expect([...attempts].sort()).toEqual(["env0", "env1", "own0", "own1"]);
		});

		it("takes separate turns over the enterprise env keys", async () => {
			await spreadOn();
			process.env.LLM_OPENAI_API_KEY = "token-base0,token-base1";
			process.env.LLM_OPENAI_API_KEY__ENTERPRISE = "token-ent0,token-ent1";
			process.env.LLM_OPENAI_BASE_URL = harness.mockServerUrl;
			const attempts = observeUpstream();
			for (const plan of ["pro", "enterprise", "pro", "enterprise"] as const) {
				await harness.setOrganizationPlan(plan);
				await clearCache();
				expect(await moderate()).toEqual([200]);
			}
			expect(attempts).toEqual(["base0", "ent0", "base1", "ent1"]);
		});

		it("keeps an enterprise organization on its own limited key", async () => {
			await spreadOn();
			await harness.setOrganizationPlan("enterprise");
			await clearCache();
			await seedKey("default-a", 0);
			await seedKey("enterprise-a", 1, { variant: "enterprise" });
			const failing: Record<string, Answer> = {
				"enterprise-a": { status: 429, retryAfter: 60 },
			};
			const attempts = observeUpstream(failing);
			await moderate();
			delete failing["enterprise-a"];
			attempts.length = 0;
			expect(await moderate(2)).toEqual([200, 200]);
			expect(attempts).toEqual(["enterprise-a", "enterprise-a"]);
		});
	});

	describe("content filter", () => {
		it("returns to a rate-limited key after the usual cooldown while off", async () => {
			await seedKey("first", 0);
			await seedKey("second", 1);
			const attempts = observeUpstream({
				first: { status: 429, retryAfter: 60 },
			});
			await filter(2);
			attempts.length = 0;
			advanceClock(11_000);
			expect(await filter(2)).toEqual([true, true]);
			expect(countOf(attempts, "first")).toBe(1);
		});

		it("skips a rate-limited key for its whole retry-after, in even turns over the rest", async () => {
			await spreadOn();
			await seedKey("first", 0);
			await seedKey("second", 1);
			await seedKey("third", 2);
			const attempts = observeUpstream({
				first: { status: 429, retryAfter: 60 },
			});
			await filter(3);
			attempts.length = 0;
			advanceClock(11_000);
			expect(await filter(6)).toEqual(Array(6).fill(true));
			expect(countOf(attempts, "first")).toBe(0);
			expect(countOf(attempts, "second")).toBe(3);
			expect(countOf(attempts, "third")).toBe(3);
		});

		it("reads the setting once per call, retries included", async () => {
			await spreadOn();
			await seedKey("first", 0);
			await seedKey("second", 1);
			const attempts = observeUpstream({
				first: { status: 429, retryAfter: 60 },
			});
			expect(await filter()).toEqual([true]);
			expect(attempts).toEqual(["first", "second"]);
			expect(getContentFilterSettings).toHaveBeenCalledOnce();
		});

		it("spreads and stops together once both settings are on", async () => {
			await storeSetting({
				spreadModerationKeys: true,
				stopRateLimitedModeration: true,
			});
			await seedKey("first", 0);
			await seedKey("second", 1);
			await seedKey("third", 2);
			const failing: Record<string, Answer> = {
				first: { status: 429, retryAfter: 60 },
			};
			const attempts = observeUpstream(failing);
			// A free key is left, so nothing stops and the turns stay even.
			expect(await filter(7)).toEqual(Array(7).fill(true));
			expect(countOf(attempts, "first")).toBe(1);
			expect(
				Math.abs(countOf(attempts, "second") - countOf(attempts, "third")),
			).toBeLessThanOrEqual(1);

			failing.second = { status: 429, retryAfter: 60 };
			failing.third = { status: 429, retryAfter: 60 };
			attempts.length = 0;
			expect(await filter()).toEqual([false]);
			expect([...attempts].sort()).toEqual(["first", "second", "third"]);
		});

		it("learns a rate limit from /v1/moderations", async () => {
			await spreadOn();
			await seedKey("first", 0);
			await seedKey("second", 1);
			const attempts = observeUpstream({
				first: { status: 429, retryAfter: 60 },
			});
			await moderate(2);
			attempts.length = 0;
			expect(await filter(3)).toEqual([true, true, true]);
			expect(attempts).toEqual(["second", "second", "second"]);
		});

		it("uses internal-only keys first and never a customer-only one", async () => {
			await spreadOn();
			await seedKey("customer", 0, { trafficScope: "customer" });
			await seedKey("shared", 1);
			await seedKey("internal-a", 2, { trafficScope: "internal" });
			await seedKey("internal-b", 3, { trafficScope: "internal" });
			const failing: Record<string, Answer> = {};
			const attempts = observeUpstream(failing);
			await filter(4);
			expect(countOf(attempts, "internal-a")).toBe(2);
			expect(countOf(attempts, "internal-b")).toBe(2);

			failing["internal-a"] = { status: 429, retryAfter: 60 };
			failing["internal-b"] = { status: 429, retryAfter: 60 };
			await filter(2);
			attempts.length = 0;
			advanceClock(11_000);
			expect(await filter(2)).toEqual([true, true]);
			expect(attempts).toEqual(["shared", "shared"]);
		});

		it("shares env keys evenly past a rate-limited and an unhealthy one", async () => {
			await spreadOn();
			process.env.LLM_OPENAI_API_KEY =
				"token-env0,token-env1,token-env2,token-env3";
			process.env.LLM_OPENAI_BASE_URL = harness.mockServerUrl;
			const attempts = observeUpstream({
				env0: { status: 429, retryAfter: 60 },
				env1: { status: 401 },
			});
			await moderate(4);
			attempts.length = 0;
			advanceClock(11_000);
			expect(await filter(6)).toEqual(Array(6).fill(true));
			expect(countOf(attempts, "env2")).toBe(3);
			expect(countOf(attempts, "env3")).toBe(3);
		});

		it("still tries when every key is rate limited", async () => {
			await spreadOn();
			await seedKey("first", 0);
			await seedKey("second", 1);
			const failing: Record<string, Answer> = {
				first: { status: 429, retryAfter: 60 },
				second: { status: 429, retryAfter: 60 },
			};
			const attempts = observeUpstream(failing);
			await filter();
			expect(new Set(attempts)).toEqual(new Set(["first", "second"]));
			delete failing.first;
			delete failing.second;
			advanceClock(11_000);
			expect(await filter()).toEqual([true]);
		});
	});

	it("leaves chat's round robin alone when the filter's cursor fails", async () => {
		await spreadOn();
		for (const [index, id] of ["first", "second"].entries()) {
			await seedKey(id, index, { selectionStrategy: "round_robin" });
		}
		const select = async (traffic: "internal" | "customer") =>
			await findManagedProviderKey("openai", {
				traffic,
				...(traffic === "internal" && {
					rotateEveryCall: true,
					spreadEvenly: true,
				}),
			});
		const key = await withManagedKeySelection(async () => {
			vi.spyOn(redisClient, "eval")
				.mockRejectedValueOnce(new Error("cursor down"))
				.mockResolvedValue(1);
			expect((await select("internal"))?.id).toBe("first");
			return await select("customer");
		});
		expect(key?.id).toBe("second");
	});

	it("leaves chat and embeddings on the first key", async () => {
		await spreadOn();
		await seedKey("first", 0);
		await seedKey("second", 1);
		const failing: Record<string, Answer> = {
			first: { status: 429, retryAfter: 60 },
		};
		const attempts = observeUpstream(failing);
		await moderate(2);
		delete failing.first;
		attempts.length = 0;
		for (let i = 0; i < 2; i++) {
			const chat = await post("/v1/chat/completions", {
				model: "openai/gpt-4.1",
				messages: [{ role: "user", content: `Spread chat ${sequence++}` }],
			});
			expect(chat.status, await chat.text()).toBe(200);
			const embedding = await post("/v1/embeddings", {
				model: "openai/text-embedding-3-small",
				input: `Spread embedding ${sequence++}`,
			});
			expect(embedding.status, await embedding.text()).toBe(200);
		}
		expect(attempts).toEqual(["first", "first", "first", "first"]);
	});
});
