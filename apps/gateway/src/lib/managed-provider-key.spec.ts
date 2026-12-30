import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	hasContentFilterCredential,
	markContentFilterCredentialRateLimited,
	reportContentFilterCredentialResult,
	resetContentFilterCredentialCooldowns,
	resolveContentFilterCredential,
} from "@/chat/tools/content-filter-credential.js";
import { runInternalWebSearch } from "@/chat/tools/internal-web-search.js";
import { classifyRequest } from "@/chat/tools/jev-request-classifier.js";
import { checkOpenAIContentFilter } from "@/chat/tools/openai-content-filter.js";
import {
	PROVIDER_UNAVAILABLE_MESSAGE,
	resolvePlatformCredential,
} from "@/chat/tools/resolve-platform-credential.js";
import { planWebSearch } from "@/chat/tools/web-search-planner.js";

import {
	encryptProviderKeyForStorage,
	INTERNAL_CREDENTIAL_CALLS_KEY,
	readProviderKey,
} from "@llmgateway/actions";
import { redisClient, waitForSwrMirrorWrites } from "@llmgateway/cache";
import {
	cdb,
	db,
	eq,
	findManagedProviderKeyById,
	organization,
	providerKey,
	providerKeyAllowsModel,
	type InferInsertModel,
	type ProviderKeyVariant,
} from "@llmgateway/db";

import {
	isTrackedKeyHealthy,
	reportTrackedKeyError,
	reportTrackedKeySuccess,
	resetKeyHealth,
} from "./api-key-health.js";
import {
	findManagedProviderAvailability,
	findManagedProviderKey,
	findProviderKey,
	findRateLimitedManagedKeyIds,
	hasManagedProviderCredential,
	managedKeyServesOrganization,
	narrowManagedKeysToVariant,
	withModelRateLimitedManagedKeyIds,
} from "./cached-queries.js";
import { withManagedKeySelection } from "./managed-key-selection.js";

import type { ClassifierRequestContext } from "@/chat/tools/log-classifier-usage.js";

const ORG_ID = "test-org-managed-keys";

/** Neutral for the customer; the cause keeps the reason for the logs. */
const NO_CREDENTIAL_ERROR = {
	message: PROVIDER_UNAVAILABLE_MESSAGE,
	cause: {
		message: expect.stringContaining(
			"No managed credential available for provider: openai",
		),
	},
};

// Managed-credential lookups are cached per provider, and the cleanups below
// delete rows without busting that cache. Leave none of it for the next spec
// file in this worker: a stale managed credential makes a provider ignore its
// LLM_* environment entirely.
afterAll(async () => {
	await redisClient.flushdb();
});

async function insertManaged(
	values: Partial<InferInsertModel<typeof providerKey>> & { id: string },
) {
	await db.insert(providerKey).values({
		provider: "openai",
		managed: true,
		organizationId: null,
		...values,
		...encryptProviderKeyForStorage(`token-${values.id}`, values.id, null),
	});
}

// Rows are deleted per case, but the managed-credential lookup stays cached in
// this worker's Redis and would leak into later spec files.
describe("managed provider-key selection strategies", () => {
	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await redisClient.flushdb();
	});

	it("alternates opt-in keys while keeping an ordered key as fallback", async () => {
		await insertManaged({
			id: "rr-a",
			sortOrder: 0,
			selectionStrategy: "round_robin",
		});
		await insertManaged({
			id: "rr-b",
			sortOrder: 1,
			selectionStrategy: "round_robin",
		});
		await insertManaged({ id: "rr-fallback", sortOrder: 2 });
		const selected = [];
		for (let index = 0; index < 4; index++) {
			selected.push((await findManagedProviderKey("openai"))?.id);
		}
		expect(selected).toEqual(["rr-a", "rr-b", "rr-a", "rr-b"]);
		expect(
			(
				await findManagedProviderKey("openai", {
					excludedKeyIds: new Set(["rr-a", "rr-b"]),
				})
			)?.id,
		).toBe("rr-fallback");
	});

	it("spreads moderation over ordered keys per call while chat stays ordered", async () => {
		resetContentFilterCredentialCooldowns();
		await insertManaged({ id: "ord-a", sortOrder: 0 });
		await insertManaged({ id: "ord-b", sortOrder: 1 });
		const resolve = async () =>
			(
				await resolveContentFilterCredential(
					"openai",
					"/v1/moderations",
					"omni-moderation-latest",
					ORG_ID,
				)
			).id;

		// One gateway request: every moderation call takes its own turn.
		const moderation = await withManagedKeySelection(async () => [
			await resolve(),
			await resolve(),
			await resolve(),
			await resolve(),
		]);
		expect(new Set(moderation)).toEqual(new Set(["ord-a", "ord-b"]));
		expect(moderation[0]).not.toBe(moderation[1]);
		expect(moderation[0]).toBe(moderation[2]);
		expect(moderation[1]).toBe(moderation[3]);

		const chat = [];
		for (let index = 0; index < 3; index++) {
			chat.push((await findManagedProviderKey("openai"))?.id);
		}
		expect(chat).toEqual(["ord-a", "ord-a", "ord-a"]);

		// A key that answered 429 sits out while another can serve.
		markContentFilterCredentialRateLimited("ord-a", 10_000);
		// A later, shorter 429 cannot end the cooldown early.
		markContentFilterCredentialRateLimited(
			"ord-a",
			undefined,
			Date.now() - 5_000,
		);
		expect([await resolve(), await resolve()]).toEqual(["ord-b", "ord-b"]);
		// Retrying away from the only key left still finds one.
		expect(
			(
				await resolveContentFilterCredential(
					"openai",
					"/v1/moderations",
					"omni-moderation-latest",
					ORG_ID,
					new Set(["ord-b"]),
				)
			).id,
		).toBe("ord-a");
		resetContentFilterCredentialCooldowns();
	});
});

describe("managed credential traffic scope", () => {
	const originalEnv = {
		LLM_OPENAI_API_KEY: process.env.LLM_OPENAI_API_KEY,
		LLM_OPENAI_BASE_URL: process.env.LLM_OPENAI_BASE_URL,
	};

	function restoreEnv() {
		for (const [name, value] of Object.entries(originalEnv)) {
			if (value === undefined) {
				Reflect.deleteProperty(process.env, name);
			} else {
				process.env[name] = value;
			}
		}
	}

	beforeEach(async () => {
		resetKeyHealth();
		resetContentFilterCredentialCooldowns();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await redisClient.flushdb();
		process.env.LLM_OPENAI_API_KEY = "";
		process.env.LLM_OPENAI_BASE_URL = "";
	});

	afterEach(restoreEnv);

	const resolveInternal = async (avoidIds?: ReadonlySet<string>) =>
		(
			await resolveContentFilterCredential(
				"openai",
				"/v1/moderations",
				"omni-moderation-latest",
				ORG_ID,
				avoidIds,
			)
		).id;

	it("hides an internal-only credential from every customer lookup", async () => {
		await insertManaged({ id: "internal", trafficScope: "internal" });

		expect(await findManagedProviderKey("openai")).toBeUndefined();
		expect(
			await findManagedProviderKey("openai", { pinnedKeyId: "internal" }),
		).toBeUndefined();
		// Not "the provider has a managed credential": the env vars stay in use.
		expect(await hasManagedProviderCredential("openai", ORG_ID)).toBe(false);
		const availability = await findManagedProviderAvailability();
		expect(availability.configured).not.toContain("openai");
		expect(availability.usable).not.toContain("openai");
		expect(
			await managedKeyServesOrganization(
				{
					provider: "openai",
					dedicatedOrganizationIds: null,
					trafficScope: "internal",
					audience: null,
				},
				ORG_ID,
				undefined,
			),
		).toBe(false);
	});

	it("serves customers with a customer-only credential, never internal checks", async () => {
		await insertManaged({ id: "customer", trafficScope: "customer" });
		process.env.LLM_OPENAI_API_KEY = "env-superseded";

		expect((await findManagedProviderKey("openai"))?.id).toBe("customer");
		expect(await hasManagedProviderCredential("openai", ORG_ID)).toBe(true);
		// Attempted and reported as failed rather than silently skipped.
		expect(await hasContentFilterCredential("openai", ORG_ID)).toBe(true);
		await expect(resolveInternal()).rejects.toThrow("No managed credential");
	});

	it("rotates internal checks over the internal-only credentials", async () => {
		await insertManaged({ id: "shared" });
		await insertManaged({ id: "internal-a", trafficScope: "internal" });
		await insertManaged({ id: "internal-b", trafficScope: "internal" });

		const picked = [
			await resolveInternal(),
			await resolveInternal(),
			await resolveInternal(),
			await resolveInternal(),
		];
		expect(new Set(picked)).toEqual(new Set(["internal-a", "internal-b"]));
		expect(picked[0]).not.toBe(picked[1]);
	});

	it("falls back to the shared credentials while no internal-only one can serve", async () => {
		await insertManaged({ id: "shared" });
		await insertManaged({ id: "customer", trafficScope: "customer" });
		await insertManaged({ id: "internal", trafficScope: "internal" });

		expect(await resolveInternal(new Set(["internal"]))).toBe("shared");

		markContentFilterCredentialRateLimited("internal", 10_000);
		expect(await resolveInternal()).toBe("shared");
		// Everything on cooldown: back to our own credential, not the customers'.
		markContentFilterCredentialRateLimited("shared", 10_000);
		expect(await resolveInternal()).toBe("internal");
		resetContentFilterCredentialCooldowns();
		expect(await resolveInternal()).toBe("internal");

		const internal = { id: "internal", internalOnly: true };
		for (let index = 0; index < 3; index++) {
			reportContentFilterCredentialResult(internal, "test-model", 500);
		}
		expect(await resolveInternal()).toBe("shared");
		// A rate-limited healthy key still beats a dead one, and a dead one beats
		// not checking at all.
		markContentFilterCredentialRateLimited("shared", 10_000);
		expect(await resolveInternal()).toBe("shared");
		reportTrackedKeyError("shared", 401);
		expect(await resolveInternal()).toBe("internal");
	});

	it("falls back to the env vars when they are the shared fleet", async () => {
		await insertManaged({ id: "internal", trafficScope: "internal" });
		process.env.LLM_OPENAI_API_KEY = "env-shared";

		expect(await resolveInternal()).toBe("internal");
		markContentFilterCredentialRateLimited("internal", 10_000);
		expect(await resolveInternal()).toBe("env:0");
	});

	it("tracks no health for a shared credential", async () => {
		await insertManaged({ id: "shared" });
		reportContentFilterCredentialResult({ id: "shared" }, "test-model", 401);
		expect(isTrackedKeyHealthy("shared")).toBe(true);
	});

	/** Counts by `key|outcome|model`, without the leading hour. */
	async function internalCallCounts() {
		const hash = await redisClient.hgetall(INTERNAL_CREDENTIAL_CALLS_KEY);
		return Object.fromEntries(
			Object.entries(hash).map(([field, count]) => [
				field.slice(field.indexOf("|") + 1),
				Number(count),
			]),
		);
	}

	it("counts every moderation attempt on the credential it ran on", async () => {
		await insertManaged({ id: "shared" });
		await insertManaged({ id: "internal", trafficScope: "internal" });
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response('{"error":{"message":"Rate limit reached"}}', {
					status: 429,
				}),
			)
			.mockImplementation(
				async () =>
					new Response(
						'{"model":"omni-moderation-latest","results":[{"category_scores":{"violence":0.01}}]}',
					),
			);
		vi.stubGlobal("fetch", fetchMock);
		try {
			const result = await checkOpenAIContentFilter(
				[{ role: "user", content: "hello" }],
				{
					requestId: "req",
					organizationId: ORG_ID,
					projectId: "project",
					apiKeyId: "key",
				},
			);
			expect(result.errors).toEqual([]);
			expect(result.results).toHaveLength(1);
		} finally {
			vi.unstubAllGlobals();
		}
		await vi.waitFor(async () =>
			expect(await internalCallCounts()).toEqual({
				"internal|upstream_error|omni-moderation-latest": 1,
				"shared|ok|omni-moderation-latest": 1,
			}),
		);
	});

	it.each([
		[200, undefined, "ok"],
		[0, undefined, "upstream_error"],
		[429, undefined, "upstream_error"],
		[503, undefined, "upstream_error"],
		[401, undefined, "gateway_error"],
		[400, "Invalid image format", "client_error"],
		[400, "The response was filtered: ResponsibleAIPolicyViolation", "ok"],
	])("counts a %i (%s) as %s", async (status, errorText, outcome) => {
		reportContentFilterCredentialResult(
			{ id: "shared" },
			"test-model",
			status,
			errorText,
		);
		await vi.waitFor(async () =>
			expect(await internalCallCounts()).toEqual({
				[`shared|${outcome}|test-model`]: 1,
			}),
		);
	});

	describe("calls without an upstream answer", () => {
		const upstreams = {
			"google-ai-studio": {
				model: "gemini-3.1-flash-lite",
				call: () =>
					planWebSearch([{ role: "user", content: "q" }], true, "req", ORG_ID),
			},
			perplexity: {
				model: "perplexity-web-search",
				call: () =>
					runInternalWebSearch(
						"perplexity",
						["q"],
						{ type: "web_search" },
						"req",
						ORG_ID,
					),
			},
			typesafe: {
				model: "jev-1.13.0",
				call: () =>
					classifyRequest(
						{
							messages: [{ role: "user", content: "q" }],
							toolNames: [],
							hasImages: false,
							estimatedInputTokens: 1,
							candidates: [{ id: "m", name: "M", band: "low" }],
						},
						{
							requestId: "req",
							project: { id: "project", organizationId: ORG_ID },
							apiKey: { id: "key" },
							requestedModel: "smart",
						} as unknown as ClassifierRequestContext,
					),
			},
		};
		const fetchMock = vi.fn<typeof fetch>();

		beforeEach(() => {
			fetchMock.mockReset();
			vi.stubGlobal("fetch", fetchMock);
			vi.stubEnv("PERPLEXITY_SEARCH_API_KEY", "");
		});
		afterEach(() => {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		});

		it.each([
			["google-ai-studio", 2],
			["perplexity", 2],
			["typesafe", 1],
		] as const)("counts each network error on %s", async (provider, calls) => {
			await insertManaged({ id: "key", provider });
			fetchMock.mockRejectedValue(new TypeError("fetch failed"));
			expect(await upstreams[provider].call()).toBeNull();
			expect(fetchMock).toHaveBeenCalledTimes(calls);
			await vi.waitFor(async () =>
				expect(await internalCallCounts()).toEqual({
					[`key|upstream_error|${upstreams[provider].model}`]: calls,
				}),
			);
			// Counting is not health tracking: these never marked a key unhealthy.
			expect(isTrackedKeyHealthy("key")).toBe(true);
		});

		it("counts a search retried after a 503 as two calls", async () => {
			await insertManaged({ id: "key", provider: "perplexity" });
			fetchMock
				.mockResolvedValueOnce(new Response("busy", { status: 503 }))
				.mockResolvedValueOnce(new Response('{"results":[]}'));
			expect(await upstreams.perplexity.call()).not.toBeNull();
			await vi.waitFor(async () =>
				expect(await internalCallCounts()).toEqual({
					"key|upstream_error|perplexity-web-search": 1,
					"key|ok|perplexity-web-search": 1,
				}),
			);
		});

		it("counts an answer that cannot be parsed once", async () => {
			await insertManaged({ id: "key", provider: "perplexity" });
			fetchMock.mockResolvedValueOnce(new Response("not json"));
			expect(await upstreams.perplexity.call()).toBeNull();
			await vi.waitFor(async () =>
				expect(await internalCallCounts()).toEqual({
					"key|ok|perplexity-web-search": 1,
				}),
			);
		});
	});

	it("counts nothing for an env credential, which has no dashboard row", async () => {
		reportContentFilterCredentialResult({ id: "env:0" }, "test-model", 200);
		reportContentFilterCredentialResult({ id: "shared" }, "test-model", 200);
		await vi.waitFor(async () =>
			expect(await internalCallCounts()).toEqual({
				"shared|ok|test-model": 1,
			}),
		);
	});
});

afterAll(async () => {
	await waitForSwrMirrorWrites();
	await db.delete(providerKey);
	await redisClient.flushdb();
});

describe("findManagedProviderKey", () => {
	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await db.delete(organization);
		// Managed-credential lookups are cached per provider, so start each case
		// from an empty cache rather than the previous case's rows.
		await redisClient.flushdb();
		await db.insert(organization).values({
			id: ORG_ID,
			name: "Managed Keys Org",
			billingEmail: "managed-keys@example.com",
			credits: "100",
		});
	});

	afterEach(async () => {
		await db.delete(providerKey);
		await db.delete(organization);
	});

	it("returns nothing when the provider has no managed credential", async () => {
		expect(await findManagedProviderKey("openai")).toBeUndefined();
	});

	it("never returns an organization-owned key", async () => {
		await db.insert(providerKey).values({
			id: "byok-key",
			provider: "openai",
			...encryptProviderKeyForStorage("sk-byok", "byok-key", ORG_ID),
			organizationId: ORG_ID,
		});

		expect(await findManagedProviderKey("openai")).toBeUndefined();
	});

	it("is not returned to an organization's BYOK lookup", async () => {
		await insertManaged({ id: "managed-key" });

		expect(await findProviderKey(ORG_ID, "openai")).toBeUndefined();
	});

	it("skips inactive and deleted credentials", async () => {
		await insertManaged({ id: "inactive-key", status: "inactive" });
		await insertManaged({ id: "deleted-key", status: "deleted" });

		expect(await findManagedProviderKey("openai")).toBeUndefined();
	});

	it("prefers a credential for the organization's variant", async () => {
		await insertManaged({ id: "shared-key" });
		await insertManaged({ id: "enterprise-key", variant: "enterprise" });

		expect((await findManagedProviderKey("openai"))?.id).toBe("shared-key");
		expect(
			(await findManagedProviderKey("openai", { variant: "enterprise" }))?.id,
		).toBe("enterprise-key");
	});

	it("falls back to the shared credential when the variant has none", async () => {
		await insertManaged({ id: "shared-key" });

		expect(
			(await findManagedProviderKey("openai", { variant: "plans" }))?.id,
		).toBe("shared-key");
	});

	it("keeps each variant's credentials to itself", async () => {
		await insertManaged({ id: "enterprise-key", variant: "enterprise" });

		// A PAYG org must never be served the enterprise credential, exactly as
		// it never reads LLM_OPENAI_API_KEY__ENTERPRISE.
		expect(await findManagedProviderKey("openai")).toBeUndefined();
		expect(
			await findManagedProviderKey("openai", { variant: "plans" }),
		).toBeUndefined();
	});

	it("prefers a credential scoped to the requested region", async () => {
		await insertManaged({ id: "any-region-key" });
		await insertManaged({ id: "singapore-key", region: "singapore" });

		expect(
			(await findManagedProviderKey("openai", { region: "singapore" }))?.id,
		).toBe("singapore-key");
		expect(
			(await findManagedProviderKey("openai", { region: "us-virginia" }))?.id,
		).toBe("any-region-key");
	});

	it("never serves a region-scoped credential to another region", async () => {
		await insertManaged({ id: "singapore-key", region: "singapore" });

		expect(
			await findManagedProviderKey("openai", { region: "us-virginia" }),
		).toBeUndefined();
	});

	/**
	 * Alibaba has no global region, so every credential is necessarily pinned to
	 * one. A request that resolved no region is sent to the provider's default
	 * region, so the credential pinned there is the one that serves it —
	 * otherwise a fully credentialed fleet fails every region-less request.
	 */
	it("serves a region-less request from the default-region credential", async () => {
		await insertManaged({
			id: "alibaba-singapore",
			provider: "alibaba",
			region: "singapore",
		});
		await insertManaged({
			id: "alibaba-frankfurt",
			provider: "alibaba",
			region: "eu-frankfurt",
		});

		expect((await findManagedProviderKey("alibaba"))?.id).toBe(
			"alibaba-singapore",
		);
		expect(
			(await findManagedProviderKey("alibaba", { region: "eu-frankfurt" }))?.id,
		).toBe("alibaba-frankfurt");

		const availability = await findManagedProviderAvailability();
		expect(availability.defaultRegionUsable).toContain("alibaba");
		// Still not region-agnostic: it covers the default region, nothing else.
		expect(availability.usable).not.toContain("alibaba");
	});

	/**
	 * An unpinned Alibaba credential still runs in one region — the default —
	 * so it serves that region only and never stands in for another one.
	 */
	it("treats an unpinned credential with no global region as its default region", async () => {
		await insertManaged({ id: "alibaba-unpinned", provider: "alibaba" });

		expect((await findManagedProviderKey("alibaba"))?.id).toBe(
			"alibaba-unpinned",
		);
		expect(
			(await findManagedProviderKey("alibaba", { region: "singapore" }))?.id,
		).toBe("alibaba-unpinned");
		expect(
			await findManagedProviderKey("alibaba", { region: "us-virginia" }),
		).toBeUndefined();

		const availability = await findManagedProviderAvailability();
		expect(availability.usable).not.toContain("alibaba");
		expect(availability.defaultRegionUsable).toContain("alibaba");
		expect(availability.pinnedRegions.get("alibaba")).toEqual(
			new Set(["singapore"]),
		);
	});

	it("does not serve a region-less request from a non-default region", async () => {
		await insertManaged({
			id: "alibaba-beijing",
			provider: "alibaba",
			region: "cn-beijing",
		});

		expect(await findManagedProviderKey("alibaba")).toBeUndefined();
		expect(
			(await findManagedProviderAvailability()).defaultRegionUsable,
		).not.toContain("alibaba");
	});

	/**
	 * A provider whose credential works in every region (AWS Bedrock's IAM-global
	 * keys) is the opposite case: a region on the credential is the operator
	 * deliberately scoping it, so it is never substituted for a request that
	 * asked for another region — or for none — even when that region is the
	 * provider's own default.
	 */
	it("keeps a provider with a cross-region credential region-strict", async () => {
		await insertManaged({
			id: "bedrock-global-pinned",
			provider: "aws-bedrock",
			region: "global",
		});

		expect(await findManagedProviderKey("aws-bedrock")).toBeUndefined();
		expect(
			await findManagedProviderKey("aws-bedrock", { region: "eu-central-1" }),
		).toBeUndefined();
		expect(
			(await findManagedProviderKey("aws-bedrock", { region: "global" }))?.id,
		).toBe("bedrock-global-pinned");

		const availability = await findManagedProviderAvailability();
		expect(availability.usable).not.toContain("aws-bedrock");
		expect(availability.defaultRegionUsable).not.toContain("aws-bedrock");
	});

	it("excludes credentials that already failed this request", async () => {
		await insertManaged({ id: "first-key" });
		await insertManaged({ id: "second-key" });

		expect(
			(
				await findManagedProviderKey("openai", {
					excludedKeyIds: new Set(["first-key"]),
				})
			)?.id,
		).toBe("second-key");
	});

	it("returns the credential's own settings", async () => {
		await insertManaged({
			id: "vertex-key",
			provider: "google-vertex",
			config: { project: "managed-project", region: "us-central1" },
			comment: "shared vertex quota",
		});

		const key = await findManagedProviderKey("google-vertex");
		expect(key?.config).toEqual({
			project: "managed-project",
			region: "us-central1",
		});
		expect(key?.comment).toBe("shared vertex quota");
	});
});

/**
 * Routing consults this to decide which providers can serve credits-mode
 * traffic. `usable` must answer "does this org have a usable credential here?",
 * not merely "does any credential exist?": advertising a provider whose only
 * credential belongs to another audience makes routing pick it and then fail
 * the request, since a provider with managed credentials has no env var left
 * to fall back to.
 */
describe("findManagedProviderAvailability", () => {
	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await db.delete(organization);
		await redisClient.flushdb();
	});

	afterEach(async () => {
		await db.delete(providerKey);
	});

	it("offers a default credential to every audience", async () => {
		await insertManaged({ id: "default-key", variant: "default" });

		expect((await findManagedProviderAvailability()).usable).toContain(
			"openai",
		);
		expect(
			(await findManagedProviderAvailability("enterprise")).usable,
		).toContain("openai");
		expect((await findManagedProviderAvailability("plans")).usable).toContain(
			"openai",
		);
	});

	it("hides a variant-scoped credential from other audiences", async () => {
		await insertManaged({ id: "enterprise-key", variant: "enterprise" });

		expect(
			(await findManagedProviderAvailability("enterprise")).usable,
		).toContain("openai");
		// A PAYG org (no variant) and a plans org cannot use it.
		expect((await findManagedProviderAvailability()).usable).not.toContain(
			"openai",
		);
		expect(
			(await findManagedProviderAvailability("plans")).usable,
		).not.toContain("openai");
	});

	it("offers the provider once any audience-usable credential exists", async () => {
		await insertManaged({ id: "enterprise-key", variant: "enterprise" });
		await insertManaged({ id: "default-key", variant: "default" });

		expect((await findManagedProviderAvailability()).usable).toContain(
			"openai",
		);
		expect(
			(await findManagedProviderAvailability("enterprise")).usable,
		).toContain("openai");
	});

	it("ignores inactive credentials", async () => {
		await insertManaged({ id: "inactive-key", status: "inactive" });

		expect((await findManagedProviderAvailability()).usable).not.toContain(
			"openai",
		);
	});

	/**
	 * Routing picks a provider before a region is known, so a provider whose
	 * only credentials are region-pinned cannot be guaranteed a match. Offering
	 * it anyway means findManagedProviderKey returns nothing and
	 * resolvePlatformCredential 500s — it has no environment to fall back to
	 * for a provider with managed credentials — outside the provider-fallback
	 * loop, where nothing recovers.
	 */
	it("does not offer a provider whose only credential is region-pinned", async () => {
		await insertManaged({
			id: "region-pinned-only",
			provider: "aws-bedrock",
			region: "eu-central-1",
		});

		expect((await findManagedProviderAvailability()).usable).not.toContain(
			"aws-bedrock",
		);
		// The credential is still unusable for a region-less request, which is
		// precisely why the provider must not be advertised.
		expect(await findManagedProviderKey("aws-bedrock")).toBeUndefined();
	});

	/**
	 * `configured` is what takes the provider's `LLM_*` vars out of play, so it
	 * must report the provider even when nothing it holds can serve the request
	 * — otherwise routing would quietly fall back to the superseded env key.
	 */
	it("reports a provider as configured even when no credential can serve it", async () => {
		await insertManaged({
			id: "region-pinned-only",
			provider: "aws-bedrock",
			region: "eu-central-1",
		});

		const availability = await findManagedProviderAvailability();
		expect(availability.configured).toContain("aws-bedrock");
		expect(availability.usable).not.toContain("aws-bedrock");
		expect(availability.pinnedRegions.get("aws-bedrock")).toEqual(
			new Set(["eu-central-1"]),
		);

		expect(await hasManagedProviderCredential("aws-bedrock", undefined)).toBe(
			true,
		);
		expect(await hasManagedProviderCredential("openai", undefined)).toBe(false);
	});

	it("offers the provider once a region-agnostic credential exists", async () => {
		await insertManaged({
			id: "bedrock-regional",
			provider: "aws-bedrock",
			region: "eu-central-1",
		});
		await insertManaged({ id: "bedrock-any-region", provider: "aws-bedrock" });

		expect((await findManagedProviderAvailability()).usable).toContain(
			"aws-bedrock",
		);
		expect((await findManagedProviderKey("aws-bedrock"))?.id).toBe(
			"bedrock-any-region",
		);
		// The pinned one still wins for its own region.
		expect(
			(await findManagedProviderKey("aws-bedrock", { region: "eu-central-1" }))
				?.id,
		).toBe("bedrock-regional");
	});

	it("does not let a region-agnostic default rescue a region-pinned variant", async () => {
		// An enterprise org resolves to the enterprise credentials and never
		// falls back to default once any enterprise credential exists, so a
		// region-pinned enterprise key leaves nothing selectable.
		await insertManaged({
			id: "ent-region-pinned",
			variant: "enterprise",
			region: "eu-central-1",
		});
		await insertManaged({ id: "default-any-region", variant: "default" });

		expect(
			(await findManagedProviderAvailability("enterprise")).usable,
		).not.toContain("openai");
		expect(
			await findManagedProviderKey("openai", { variant: "enterprise" }),
		).toBeUndefined();
		// A PAYG org is unaffected: it uses the default credential.
		expect((await findManagedProviderAvailability()).usable).toContain(
			"openai",
		);
	});
});

describe("managed credential audience", () => {
	const KINDS = [undefined, "enterprise", "plans"] as const;
	const NOT_ENTERPRISE: ProviderKeyVariant[] = ["default", "plans"];

	beforeEach(async () => {
		resetKeyHealth();
		resetContentFilterCredentialCooldowns();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await db.delete(organization);
		await redisClient.flushdb();
	});

	afterEach(async () => {
		await db.delete(providerKey);
		await db.delete(organization);
	});

	const selected = async (provider = "openai") =>
		await Promise.all(
			KINDS.map(
				async (variant) =>
					(await findManagedProviderKey(provider, { variant }))?.id,
			),
		);

	it("leaves the selection between credentials without one as it was", () => {
		const before = (
			keys: { variant: string }[],
			variant: string | undefined,
		) => {
			const own = keys.filter((key) => key.variant === (variant ?? "default"));
			return own.length > 0
				? own
				: keys.filter((key) => key.variant === "default");
		};
		const variants: ProviderKeyVariant[] = ["default", "enterprise", "plans"];
		for (let mask = 0; mask < 8; mask++) {
			// The last key stands for a row cached before the column existed.
			const keys = variants
				.filter((_, index) => mask & (1 << index))
				.flatMap((variant) => [
					{ variant, audience: null, dedicatedOrganizationIds: null },
					{
						variant,
						audience: undefined as unknown as null,
						dedicatedOrganizationIds: null,
					},
				]);
			for (const kind of KINDS) {
				expect(narrowManagedKeysToVariant(keys, kind)).toEqual(
					before(keys, kind),
				);
			}
		}
	});

	it("serves the listed kinds and never falls back for the others", async () => {
		await insertManaged({ id: "no-ent", audience: NOT_ENTERPRISE });
		expect(await selected()).toEqual(["no-ent", undefined, "no-ent"]);
		expect(
			await findManagedProviderKey("openai", {
				variant: "enterprise",
				pinnedKeyId: "no-ent",
			}),
		).toBeUndefined();
		// The provider stays configured, so its env vars are not read instead.
		expect(await hasManagedProviderCredential("openai", ORG_ID)).toBe(true);
	});

	it("fails an excluded organization instead of reading the env vars", async () => {
		const previous = process.env.LLM_OPENAI_API_KEY;
		process.env.LLM_OPENAI_API_KEY = "env-superseded";
		try {
			await insertManaged({ id: "no-ent", audience: NOT_ENTERPRISE });
			await expect(
				resolvePlatformCredential("openai", {
					selectionScope: "gpt-4o-mini",
					variant: "enterprise",
					organizationId: ORG_ID,
					region: undefined,
					requiresServiceTier: false,
				}),
			).rejects.toMatchObject(NO_CREDENTIAL_ERROR);
		} finally {
			if (previous === undefined) {
				Reflect.deleteProperty(process.env, "LLM_OPENAI_API_KEY");
			} else {
				process.env.LLM_OPENAI_API_KEY = previous;
			}
		}
	});

	it("leaves the others to the shared credential, for each kind", async () => {
		await insertManaged({ id: "shared", sortOrder: 1 });
		await insertManaged({
			id: "listed",
			audience: ["enterprise"],
			variant: "enterprise",
			sortOrder: 0,
		});
		expect(await selected()).toEqual(["shared", "listed", "shared"]);
		await db
			.update(providerKey)
			.set({ audience: ["plans"] })
			.where(eq(providerKey.id, "listed"));
		await redisClient.flushdb();
		expect(await selected()).toEqual(["shared", "shared", "listed"]);
		await db
			.update(providerKey)
			.set({ audience: ["default"] })
			.where(eq(providerKey.id, "listed"));
		await redisClient.flushdb();
		expect(await selected()).toEqual(["listed", "shared", "shared"]);
	});

	it("counts as the own credential of every kind it lists", async () => {
		await insertManaged({
			id: "no-ent",
			audience: NOT_ENTERPRISE,
			sortOrder: 0,
		});
		await insertManaged({ id: "plans", variant: "plans", sortOrder: 1 });
		await insertManaged({ id: "ent", variant: "enterprise", sortOrder: 2 });
		expect(await selected()).toEqual(["no-ent", "ent", "no-ent"]);
		// Retrying a plans request moves on to the plan's other credential.
		expect(
			(
				await findManagedProviderKey("openai", {
					variant: "plans",
					excludedKeyIds: new Set(["no-ent"]),
				})
			)?.id,
		).toBe("plans");
	});

	it("does not advertise the provider or its regions to an excluded kind", async () => {
		await insertManaged({ id: "no-ent", audience: NOT_ENTERPRISE });
		await insertManaged({
			id: "bedrock-eu",
			provider: "aws-bedrock",
			region: "eu-central-1",
			audience: NOT_ENTERPRISE,
		});
		for (const kind of KINDS) {
			const served = kind !== "enterprise";
			// As the routing availability, then as the region filter asks.
			const availability = await findManagedProviderAvailability(kind);
			expect(availability.configured.has("openai")).toBe(true);
			expect(availability.usable.has("openai")).toBe(served);
			const regions = await findManagedProviderAvailability(
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				kind,
			);
			expect(regions.usable.has("openai")).toBe(served);
			expect(regions.pinnedRegions.has("aws-bedrock")).toBe(served);
		}
	});

	it("drops a pin to a credential that excludes the organization", async () => {
		const key = {
			provider: "openai",
			dedicatedOrganizationIds: null,
			trafficScope: "all",
			audience: NOT_ENTERPRISE,
		} as const;
		const serves = async (audience: ProviderKeyVariant[] | null) =>
			await Promise.all(
				KINDS.map(
					async (kind) =>
						await managedKeyServesOrganization(
							{ ...key, audience },
							ORG_ID,
							kind,
						),
				),
			);
		expect(await serves(NOT_ENTERPRISE)).toEqual([true, false, true]);
		expect(await serves(null)).toEqual([true, true, true]);
	});

	it("keeps internal checks for an excluded organization off the credential", async () => {
		vi.stubEnv("LLM_OPENAI_API_KEY", "");
		try {
			await db.insert(organization).values([
				{
					id: "org-ent",
					name: "Enterprise",
					billingEmail: "ent@example.com",
					plan: "enterprise",
				},
				{ id: ORG_ID, name: "Payg", billingEmail: "payg@example.com" },
			]);
			await insertManaged({ id: "no-ent", audience: NOT_ENTERPRISE });
			const resolve = async (organizationId: string) =>
				(
					await resolveContentFilterCredential(
						"openai",
						"/v1/moderations",
						"omni-moderation-latest",
						organizationId,
					)
				).id;
			expect(await hasContentFilterCredential("openai", ORG_ID)).toBe(true);
			expect(await resolve(ORG_ID)).toBe("no-ent");
			expect(await hasContentFilterCredential("openai", "org-ent")).toBe(false);
			await expect(resolve("org-ent")).rejects.toThrow("No managed credential");

			await insertManaged({ id: "shared" });
			await redisClient.flushdb();
			expect(await hasContentFilterCredential("openai", "org-ent")).toBe(true);
			expect([await resolve("org-ent"), await resolve("org-ent")]).toEqual([
				"shared",
				"shared",
			]);
			expect(new Set([await resolve(ORG_ID), await resolve(ORG_ID)])).toEqual(
				new Set(["no-ent", "shared"]),
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

/**
 * A credential restricted via allowedModels can only serve the models it
 * lists, so routing must not advertise its provider for other models and
 * credential selection must skip it — otherwise auto-routing picks a provider
 * whose key the upstream account cannot use and the request fails upstream.
 */
describe("allowedModels restriction", () => {
	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await db.delete(organization);
		await redisClient.flushdb();
		await db.insert(organization).values({
			id: ORG_ID,
			name: "Managed Keys Org",
			billingEmail: "managed-keys@example.com",
			credits: "100",
		});
	});

	afterEach(async () => {
		await db.delete(providerKey);
		await db.delete(organization);
	});

	it("does not advertise a provider for a model its only credential excludes", async () => {
		await insertManaged({
			id: "restricted-key",
			allowedModels: ["gpt-5.2"],
		});

		expect(
			(await findManagedProviderAvailability(undefined, "gpt-5.2")).usable,
		).toContain("openai");
		expect(
			(await findManagedProviderAvailability(undefined, "some-other-model"))
				.usable,
		).not.toContain("openai");
		// Callers that do not know the model yet keep the unfiltered answer.
		expect((await findManagedProviderAvailability()).usable).toContain(
			"openai",
		);
	});

	it("treats an unrestricted credential as serving every model", async () => {
		await insertManaged({ id: "unrestricted-key" });

		expect(
			(await findManagedProviderAvailability(undefined, "any-model")).usable,
		).toContain("openai");
	});

	it("advertises the provider when any credential allows the model", async () => {
		await insertManaged({
			id: "restricted-key",
			allowedModels: ["gpt-5.2"],
		});
		await insertManaged({ id: "unrestricted-key" });

		expect(
			(await findManagedProviderAvailability(undefined, "some-other-model"))
				.usable,
		).toContain("openai");
	});

	it("falls back to a default credential when the variant's keys exclude the model", async () => {
		// Model filtering runs before variant narrowing (mirroring how
		// findManagedProviderKey applies its filter), so an enterprise request
		// whose enterprise credential lacks the model uses the shared default —
		// same as when the enterprise variant has no credential at all.
		await insertManaged({
			id: "ent-restricted",
			variant: "enterprise",
			allowedModels: ["gpt-5.2"],
		});
		await insertManaged({ id: "default-unrestricted" });

		expect(
			(await findManagedProviderAvailability("enterprise", "some-other-model"))
				.usable,
		).toContain("openai");
	});

	it("rejects the custom provider with a 400 instead of reading env vars", async () => {
		await expect(
			resolvePlatformCredential("custom", {
				selectionScope: "gpt-4o-mini",
				model: "gpt-4o-mini",
				variant: undefined,
				organizationId: undefined,
				region: undefined,
				requiresServiceTier: false,
			}),
		).rejects.toMatchObject({ status: 400 });
	});

	it("selection skips a credential whose allowedModels exclude the model", async () => {
		await insertManaged({
			id: "restricted-key",
			allowedModels: ["gpt-5.2"],
		});
		await insertManaged({ id: "fallback-key" });

		const allowed = await resolvePlatformCredential("openai", {
			selectionScope: "gpt-5.2",
			model: "gpt-5.2",
			variant: undefined,
			organizationId: undefined,
			region: undefined,
			requiresServiceTier: false,
		});
		expect(allowed.managedKey?.id).toBe("restricted-key");

		const excluded = await resolvePlatformCredential("openai", {
			selectionScope: "some-other-model",
			model: "some-other-model",
			variant: undefined,
			organizationId: undefined,
			region: undefined,
			requiresServiceTier: false,
		});
		expect(excluded.managedKey?.id).toBe("fallback-key");
	});

	it("fails rather than using the env key when every managed key excludes the model", async () => {
		await insertManaged({
			id: "restricted-key",
			allowedModels: ["gpt-5.2"],
		});

		// Managed credentials replace the provider's env vars: with none
		// selectable there is nothing left to serve the request, and quietly
		// spending the superseded env key would be worse than failing.
		const previousEnvKey = process.env.LLM_OPENAI_API_KEY;
		process.env.LLM_OPENAI_API_KEY = "sk-from-env";
		try {
			await expect(
				resolvePlatformCredential("openai", {
					selectionScope: "some-other-model",
					model: "some-other-model",
					variant: undefined,
					organizationId: undefined,
					region: undefined,
					requiresServiceTier: false,
				}),
			).rejects.toMatchObject(NO_CREDENTIAL_ERROR);
		} finally {
			if (previousEnvKey === undefined) {
				delete process.env.LLM_OPENAI_API_KEY;
			} else {
				process.env.LLM_OPENAI_API_KEY = previousEnvKey;
			}
		}
	});

	it("BYOK lookups skip keys excluded by the caller's model filter", async () => {
		await db.insert(providerKey).values({
			id: "byok-restricted",
			provider: "openai",
			...encryptProviderKeyForStorage(
				"sk-byok-restricted",
				"byok-restricted",
				ORG_ID,
			),
			organizationId: ORG_ID,
			allowedModels: ["gpt-5.2"],
		});
		await db.insert(providerKey).values({
			id: "byok-open",
			provider: "openai",
			...encryptProviderKeyForStorage("sk-byok-open", "byok-open", ORG_ID),
			organizationId: ORG_ID,
		});

		// resolveProviderContext passes this exact filter shape.
		expect(
			(
				await findProviderKey(
					ORG_ID,
					"openai",
					"some-other-model",
					undefined,
					(key) =>
						providerKeyAllowsModel(key.allowedModels, "some-other-model"),
				)
			)?.id,
		).toBe("byok-open");
		expect(
			(
				await findProviderKey(ORG_ID, "openai", "gpt-5.2", undefined, (key) =>
					providerKeyAllowsModel(key.allowedModels, "gpt-5.2"),
				)
			)?.id,
		).toBe("byok-restricted");
	});
});

/**
 * The gateway serves managed credentials from the SWR mirror, so a credential
 * added through the admin API has to appear without anyone flushing a cache.
 * `cdb` writes invalidate the Drizzle cache and the SWR mirrors centrally by
 * table; these cases prove the new provider_key keys are wired into that and
 * do not go stale. They deliberately never touch redisClient after the first
 * read — a manual flush would hide exactly the bug being guarded against.
 */
describe("organization-dedicated managed credentials", () => {
	const DEDICATED_ORG = "org-dedicated";
	const SECOND_DEDICATED_ORG = "org-dedicated-2";
	const OTHER_ORG = "org-other";

	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await redisClient.flushdb();
	});

	afterEach(async () => {
		await db.delete(providerKey);
	});

	const resolveFor = (organizationId: string | undefined) =>
		resolvePlatformCredential("openai", {
			selectionScope: "gpt-4o-mini",
			model: "gpt-4o-mini",
			variant: undefined,
			organizationId,
			region: undefined,
			requiresServiceTier: false,
		});

	it("serves only its organizations, which use nothing else", async () => {
		await insertManaged({ id: "shared-key", sortOrder: 0 });
		await insertManaged({
			id: "dedicated-key",
			sortOrder: 1,
			dedicatedOrganizationIds: [DEDICATED_ORG, SECOND_DEDICATED_ORG],
		});

		expect((await resolveFor(DEDICATED_ORG)).managedKey?.id).toBe(
			"dedicated-key",
		);
		expect((await resolveFor(SECOND_DEDICATED_ORG)).managedKey?.id).toBe(
			"dedicated-key",
		);
		expect((await resolveFor(OTHER_ORG)).managedKey?.id).toBe("shared-key");
		expect((await resolveFor(undefined)).managedKey?.id).toBe("shared-key");
	});

	it("never falls back to shared credentials for a dedicated organization", async () => {
		await insertManaged({ id: "shared-key" });
		await insertManaged({
			id: "dedicated-key",
			dedicatedOrganizationIds: [DEDICATED_ORG],
		});

		await expect(
			resolvePlatformCredential("openai", {
				selectionScope: "gpt-4o-mini",
				model: "gpt-4o-mini",
				variant: undefined,
				organizationId: DEDICATED_ORG,
				region: undefined,
				requiresServiceTier: false,
				excludedProviderKeyIds: new Set(["dedicated-key"]),
			}),
		).rejects.toMatchObject(NO_CREDENTIAL_ERROR);
	});

	it("does not supersede the env vars for other organizations", async () => {
		await insertManaged({
			id: "dedicated-key",
			dedicatedOrganizationIds: [DEDICATED_ORG],
		});

		const previousEnvKey = process.env.LLM_OPENAI_API_KEY;
		process.env.LLM_OPENAI_API_KEY = "sk-from-env";
		try {
			expect(await hasManagedProviderCredential("openai", OTHER_ORG)).toBe(
				false,
			);
			expect(await hasManagedProviderCredential("openai", DEDICATED_ORG)).toBe(
				true,
			);
			const other = await resolveFor(OTHER_ORG);
			expect(other.managedKey).toBeUndefined();
			expect(other.envVarName).toBe("LLM_OPENAI_API_KEY");
			expect((await resolveFor(DEDICATED_ORG)).managedKey?.id).toBe(
				"dedicated-key",
			);
		} finally {
			if (previousEnvKey === undefined) {
				delete process.env.LLM_OPENAI_API_KEY;
			} else {
				process.env.LLM_OPENAI_API_KEY = previousEnvKey;
			}
		}
	});

	it("routes the provider only for its organizations", async () => {
		await insertManaged({
			id: "dedicated-key",
			dedicatedOrganizationIds: [DEDICATED_ORG],
		});

		const dedicated = await findManagedProviderAvailability(
			undefined,
			undefined,
			undefined,
			undefined,
			DEDICATED_ORG,
		);
		expect(dedicated.configured).toContain("openai");
		expect(dedicated.usable).toContain("openai");

		const other = await findManagedProviderAvailability(
			undefined,
			undefined,
			undefined,
			undefined,
			OTHER_ORG,
		);
		expect(other.configured).not.toContain("openai");
		expect(other.usable).not.toContain("openai");
	});

	it("only lets an organization keep pins to credentials it may use", async () => {
		await insertManaged({ id: "shared-key" });
		await insertManaged({
			id: "dedicated-key",
			dedicatedOrganizationIds: [DEDICATED_ORG],
		});
		const shared = {
			provider: "openai",
			dedicatedOrganizationIds: null,
			trafficScope: "all",
			audience: null,
		} as const;
		const dedicated = {
			provider: "openai",
			dedicatedOrganizationIds: [DEDICATED_ORG],
			trafficScope: "all" as const,
			audience: null,
		};
		const serves = async (key: typeof shared | typeof dedicated, org: string) =>
			await managedKeyServesOrganization(key, org, undefined);

		expect(await serves(shared, OTHER_ORG)).toBe(true);
		expect(await serves(shared, DEDICATED_ORG)).toBe(false);
		expect(await serves(dedicated, DEDICATED_ORG)).toBe(true);
		expect(await serves(dedicated, OTHER_ORG)).toBe(false);
	});

	describe("with dedicatedFallback", () => {
		const withEnvKey = async (run: () => Promise<void>) => {
			const previousEnvKey = process.env.LLM_OPENAI_API_KEY;
			process.env.LLM_OPENAI_API_KEY = "sk-from-env";
			try {
				await run();
			} finally {
				if (previousEnvKey === undefined) {
					delete process.env.LLM_OPENAI_API_KEY;
				} else {
					process.env.LLM_OPENAI_API_KEY = previousEnvKey;
				}
			}
		};

		it("prefers the dedicated credential and falls back to shared ones", async () => {
			await insertManaged({ id: "shared-key", sortOrder: 0 });
			await insertManaged({
				id: "dedicated-key",
				sortOrder: 1,
				dedicatedOrganizationIds: [DEDICATED_ORG],
				dedicatedFallback: true,
			});

			expect((await resolveFor(DEDICATED_ORG)).managedKey?.id).toBe(
				"dedicated-key",
			);
			expect((await resolveFor(OTHER_ORG)).managedKey?.id).toBe("shared-key");
			const failedOver = await resolvePlatformCredential("openai", {
				selectionScope: "gpt-4o-mini",
				model: "gpt-4o-mini",
				variant: undefined,
				organizationId: DEDICATED_ORG,
				region: undefined,
				requiresServiceTier: false,
				excludedProviderKeyIds: new Set(["dedicated-key"]),
			});
			expect(failedOver.managedKey?.id).toBe("shared-key");
			expect(await hasManagedProviderCredential("openai", DEDICATED_ORG)).toBe(
				true,
			);
		});

		it("serves models the dedicated credential lacks from shared ones", async () => {
			await insertManaged({ id: "shared-key" });
			await insertManaged({
				id: "dedicated-key",
				dedicatedOrganizationIds: [DEDICATED_ORG],
				dedicatedFallback: true,
				allowedModels: ["gpt-5.2"],
			});

			expect((await resolveFor(DEDICATED_ORG)).managedKey?.id).toBe(
				"shared-key",
			);
			const availability = await findManagedProviderAvailability(
				undefined,
				"gpt-4o-mini",
				undefined,
				undefined,
				DEDICATED_ORG,
			);
			expect(availability.usable).toContain("openai");
		});

		it("skips an unhealthy dedicated credential while a shared one is healthy", async () => {
			await insertManaged({ id: "shared-key" });
			await insertManaged({
				id: "dedicated-key",
				dedicatedOrganizationIds: [DEDICATED_ORG],
				dedicatedFallback: true,
			});

			reportTrackedKeyError("dedicated-key", 500);
			reportTrackedKeyError("dedicated-key", 500);
			reportTrackedKeyError("dedicated-key", 500);

			expect(
				(
					await findManagedProviderKey("openai", {
						organizationId: DEDICATED_ORG,
					})
				)?.id,
			).toBe("shared-key");
		});

		it("falls back to the env vars when the provider has no shared credential", async () => {
			await insertManaged({
				id: "dedicated-key",
				dedicatedOrganizationIds: [DEDICATED_ORG],
				dedicatedFallback: true,
			});

			await withEnvKey(async () => {
				expect(
					await hasManagedProviderCredential("openai", DEDICATED_ORG),
				).toBe(false);
				expect((await resolveFor(DEDICATED_ORG)).managedKey?.id).toBe(
					"dedicated-key",
				);
				const failedOver = await resolvePlatformCredential("openai", {
					selectionScope: "gpt-4o-mini",
					model: "gpt-4o-mini",
					variant: undefined,
					organizationId: DEDICATED_ORG,
					region: undefined,
					requiresServiceTier: false,
					excludedProviderKeyIds: new Set(["dedicated-key"]),
				});
				expect(failedOver.managedKey).toBeUndefined();
				expect(failedOver.envVarName).toBe("LLM_OPENAI_API_KEY");

				const availability = await findManagedProviderAvailability(
					undefined,
					undefined,
					undefined,
					undefined,
					DEDICATED_ORG,
				);
				expect(availability.configured).not.toContain("openai");
				expect(availability.usable).toContain("openai");
			});
		});

		it("prefers the env vars over an unhealthy dedicated credential without shared ones", async () => {
			await insertManaged({
				id: "dedicated-key",
				dedicatedOrganizationIds: [DEDICATED_ORG],
				dedicatedFallback: true,
			});

			for (let i = 0; i < 3; i++) {
				reportTrackedKeyError("dedicated-key", 500, undefined, "gpt-4o-mini");
			}

			await withEnvKey(async () => {
				const credential = await resolvePlatformCredential("openai", {
					selectionScope: "gpt-4o-mini",
					model: "gpt-4o-mini",
					variant: undefined,
					organizationId: DEDICATED_ORG,
					region: undefined,
					requiresServiceTier: false,
				});
				expect(credential.managedKey).toBeUndefined();
				expect(credential.envVarName).toBe("LLM_OPENAI_API_KEY");
				// Once the env credential is exhausted the dedicated key serves.
				const retry = await resolvePlatformCredential("openai", {
					selectionScope: "gpt-4o-mini",
					model: "gpt-4o-mini",
					variant: undefined,
					organizationId: DEDICATED_ORG,
					region: undefined,
					requiresServiceTier: false,
					excludedEnvIndices: new Set([0]),
				});
				expect(retry.managedKey?.id).toBe("dedicated-key");
			});
			// Without the env vars it is still the last resort.
			const previousEnvKey = process.env.LLM_OPENAI_API_KEY;
			delete process.env.LLM_OPENAI_API_KEY;
			try {
				expect(
					(
						await findManagedProviderKey("openai", {
							organizationId: DEDICATED_ORG,
							selectionScope: "gpt-4o-mini",
						})
					)?.id,
				).toBe("dedicated-key");
			} finally {
				if (previousEnvKey !== undefined) {
					process.env.LLM_OPENAI_API_KEY = previousEnvKey;
				}
			}
		});

		it("stays locked when any dedicated credential is locked", async () => {
			await insertManaged({ id: "shared-key" });
			await insertManaged({
				id: "fallback-key",
				dedicatedOrganizationIds: [DEDICATED_ORG],
				dedicatedFallback: true,
			});
			await insertManaged({
				id: "locked-key",
				dedicatedOrganizationIds: [DEDICATED_ORG],
			});

			await expect(
				resolvePlatformCredential("openai", {
					selectionScope: "gpt-4o-mini",
					model: "gpt-4o-mini",
					variant: undefined,
					organizationId: DEDICATED_ORG,
					region: undefined,
					requiresServiceTier: false,
					excludedProviderKeyIds: new Set(["fallback-key", "locked-key"]),
				}),
			).rejects.toMatchObject(NO_CREDENTIAL_ERROR);
			expect(
				await managedKeyServesOrganization(
					{
						provider: "openai",
						dedicatedOrganizationIds: null,
						trafficScope: "all",
						audience: null,
					},
					DEDICATED_ORG,
					undefined,
				),
			).toBe(false);
		});

		it("lets the organization keep pins to shared credentials", async () => {
			await insertManaged({ id: "shared-key" });
			await insertManaged({
				id: "dedicated-key",
				dedicatedOrganizationIds: [DEDICATED_ORG],
				dedicatedFallback: true,
			});

			expect(
				await managedKeyServesOrganization(
					{
						provider: "openai",
						dedicatedOrganizationIds: null,
						trafficScope: "all",
						audience: null,
					},
					DEDICATED_ORG,
					undefined,
				),
			).toBe(true);
		});
	});
});

describe("managed credential cache invalidation", () => {
	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await redisClient.flushdb();
	});

	afterEach(async () => {
		await db.delete(providerKey);
	});

	it("sees a credential written through cdb without a cache flush", async () => {
		// Prime the cache with the empty answer.
		expect(await findManagedProviderKey("openai")).toBeUndefined();
		expect((await findManagedProviderAvailability()).usable).not.toContain(
			"openai",
		);

		await cdb.insert(providerKey).values({
			id: "cdb-written-key",
			provider: "openai",
			managed: true,
			organizationId: null,
			...encryptProviderKeyForStorage(
				"sk-written-through-cdb",
				"cdb-written-key",
				null,
			),
		});
		await waitForSwrMirrorWrites();

		expect((await findManagedProviderKey("openai"))?.id).toBe(
			"cdb-written-key",
		);
		expect((await findManagedProviderAvailability()).usable).toContain(
			"openai",
		);
		const stored = await findManagedProviderKeyById("cdb-written-key");
		expect(stored && readProviderKey(stored)).toBe("sk-written-through-cdb");
	});

	it("stops serving a credential deactivated through cdb", async () => {
		await cdb.insert(providerKey).values({
			id: "to-deactivate",
			provider: "openai",
			managed: true,
			organizationId: null,
			...encryptProviderKeyForStorage(
				"sk-deactivate-me",
				"to-deactivate",
				null,
			),
		});
		await waitForSwrMirrorWrites();
		expect((await findManagedProviderKey("openai"))?.id).toBe("to-deactivate");

		await cdb
			.update(providerKey)
			.set({ status: "inactive" })
			.where(eq(providerKey.id, "to-deactivate"));
		await waitForSwrMirrorWrites();

		expect(await findManagedProviderKey("openai")).toBeUndefined();
		expect((await findManagedProviderAvailability()).usable).not.toContain(
			"openai",
		);
	});
});

/**
 * Managed credentials are selected the same way BYOK keys are — index 0 of the
 * ordered array is the primary — so the admin's chosen order has to reach the
 * gateway, including through the variant and region narrowing that BYOK keys
 * never go through.
 */
describe("findManagedProviderKey - manual order", () => {
	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await redisClient.flushdb();
	});

	afterEach(async () => {
		await db.delete(providerKey);
	});

	async function setOrder(entries: Record<string, number | null>) {
		for (const [id, value] of Object.entries(entries)) {
			await cdb
				.update(providerKey)
				.set({ sortOrder: value })
				.where(eq(providerKey.id, id));
		}
	}

	it("prefers the manually ordered credential over the older one", async () => {
		await insertManaged({ id: "older" });
		await insertManaged({ id: "newer" });
		await setOrder({ newer: 0, older: 1 });

		expect((await findManagedProviderKey("openai"))?.id).toBe("newer");
	});

	it("falls back to createdAt order when nothing is positioned", async () => {
		await insertManaged({ id: "first-created" });
		await insertManaged({ id: "second-created" });

		expect((await findManagedProviderKey("openai"))?.id).toBe("first-created");
	});

	it("sorts an unpositioned credential after every positioned one", async () => {
		await insertManaged({ id: "positioned-a" });
		await insertManaged({ id: "positioned-b" });
		await insertManaged({ id: "unpositioned" });
		// Deliberately give the unpositioned credential the position that a
		// `default(0)` column would have handed it — it must still rank last.
		await setOrder({ "positioned-a": 0, "positioned-b": 1 });

		expect((await findManagedProviderKey("openai"))?.id).toBe("positioned-a");
		expect(
			(
				await findManagedProviderKey("openai", {
					excludedKeyIds: new Set(["positioned-a", "positioned-b"]),
				})
			)?.id,
		).toBe("unpositioned");
	});

	it("orders within the variant bucket a request resolves to", async () => {
		await insertManaged({ id: "ent-a", variant: "enterprise" });
		await insertManaged({ id: "ent-b", variant: "enterprise" });
		await insertManaged({ id: "def-a", variant: "default" });
		await setOrder({ "ent-b": 0, "def-a": 1, "ent-a": 2 });

		// Narrowing is order-preserving, so the enterprise request takes the
		// highest-ranked credential *it is allowed to use*, not the global first.
		expect(
			(await findManagedProviderKey("openai", { variant: "enterprise" }))?.id,
		).toBe("ent-b");
		expect((await findManagedProviderKey("openai"))?.id).toBe("def-a");
	});

	it("orders within the region bucket a request resolves to", async () => {
		await insertManaged({ id: "eu-a", region: "eu-central-1" });
		await insertManaged({ id: "eu-b", region: "eu-central-1" });
		await insertManaged({ id: "any-region" });
		await setOrder({ "eu-b": 0, "any-region": 1, "eu-a": 2 });

		expect(
			(await findManagedProviderKey("openai", { region: "eu-central-1" }))?.id,
		).toBe("eu-b");
		// A request with no region only ever sees the region-agnostic credential.
		expect((await findManagedProviderKey("openai"))?.id).toBe("any-region");
	});

	it("still fails over when the manual primary is unhealthy", async () => {
		await insertManaged({ id: "manual-primary" });
		await insertManaged({ id: "backup" });
		await setOrder({ "manual-primary": 0, backup: 1 });

		reportTrackedKeyError("manual-primary", 500);
		reportTrackedKeyError("manual-primary", 500);
		reportTrackedKeyError("manual-primary", 500);

		expect((await findManagedProviderKey("openai"))?.id).toBe("backup");
	});

	it("still fails over when a later credential has materially better uptime", async () => {
		// The uptime override is a product decision: manual order picks the
		// primary, health still wins.
		await insertManaged({ id: "flaky-primary" });
		await insertManaged({ id: "healthy-backup" });
		await setOrder({ "flaky-primary": 0, "healthy-backup": 1 });

		reportTrackedKeySuccess("flaky-primary");
		reportTrackedKeyError("flaky-primary", 500);
		reportTrackedKeySuccess("flaky-primary");
		reportTrackedKeyError("flaky-primary", 500);
		for (let i = 0; i < 4; i++) {
			reportTrackedKeySuccess("healthy-backup");
		}

		expect((await findManagedProviderKey("openai"))?.id).toBe("healthy-backup");
	});

	it("sees a reorder written through cdb with no cache flush", async () => {
		await insertManaged({ id: "was-primary" });
		await insertManaged({ id: "was-second" });

		// Prime the cache with the pre-reorder answer.
		expect((await findManagedProviderKey("openai"))?.id).toBe("was-primary");

		await setOrder({ "was-second": 0, "was-primary": 1 });
		await waitForSwrMirrorWrites();

		// Written through cdb, so the gateway picks up the new primary rather
		// than serving the cached one until the TTL expires.
		expect((await findManagedProviderKey("openai"))?.id).toBe("was-second");
	});
});

describe("managed credential per-model rate limits", () => {
	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await redisClient.flushdb();
	});

	afterEach(async () => {
		await db.delete(providerKey);
	});

	async function fillModelWindow(id: string, model: string) {
		await redisClient.zadd(
			`rate_limit:provider_key_model:rpm:${id}:${model}`,
			Date.now(),
			"seed",
		);
	}

	it("skips a credential at its cap for the model and keeps it for others", async () => {
		await insertManaged({
			id: "model-capped",
			sortOrder: 0,
			modelRateLimits: { "gpt-5.2": { maxRpm: 1 } },
		});
		await insertManaged({ id: "model-free", sortOrder: 1 });
		await fillModelWindow("model-capped", "gpt-5.2");

		expect(
			(await findManagedProviderKey("openai", { model: "gpt-5.2" }))?.id,
		).toBe("model-free");
		expect(
			(await findManagedProviderKey("openai", { model: "gpt-4o-mini" }))?.id,
		).toBe("model-capped");
	});

	it("advertises the provider only for models a credential can still serve", async () => {
		await insertManaged({
			id: "only-key",
			modelRateLimits: { "gpt-5.2": { maxRpm: 1 } },
		});
		await fillModelWindow("only-key", "gpt-5.2");

		expect(
			(await findManagedProviderAvailability(undefined, "gpt-5.2")).usable,
		).not.toContain("openai");
		expect(
			(await findManagedProviderAvailability(undefined, "gpt-4o-mini")).usable,
		).toContain("openai");

		// The key-wide read shared across models adds each model's caps.
		const keyWide = await findRateLimitedManagedKeyIds();
		expect(keyWide.size).toBe(0);
		expect(
			await withModelRateLimitedManagedKeyIds(keyWide, "gpt-5.2"),
		).toContain("only-key");
		expect(
			(await withModelRateLimitedManagedKeyIds(keyWide, "gpt-4o-mini")).size,
		).toBe(0);
	});

	it("does not advertise a capped variant as served by the default one", async () => {
		await insertManaged({
			id: "enterprise-key",
			variant: "enterprise",
			modelRateLimits: { "gpt-5.2": { maxRpm: 1 } },
		});
		await insertManaged({ id: "default-key" });
		await fillModelWindow("enterprise-key", "gpt-5.2");

		// Selection stays on the enterprise variant, so neither may count it usable.
		expect(
			(await findManagedProviderAvailability("enterprise", "gpt-5.2")).usable,
		).not.toContain("openai");
		expect(
			await findManagedProviderKey("openai", {
				variant: "enterprise",
				model: "gpt-5.2",
			}),
		).toBeUndefined();
	});

	it("answers 429 when caps alone exhaust the credentials for the model", async () => {
		await insertManaged({
			id: "only-key",
			modelRateLimits: { "gpt-5.2": { maxRpm: 1 } },
		});
		await fillModelWindow("only-key", "gpt-5.2");

		await expect(
			resolvePlatformCredential("openai", {
				selectionScope: "gpt-5.2",
				model: "gpt-5.2",
				variant: undefined,
				organizationId: undefined,
				region: undefined,
				requiresServiceTier: false,
			}),
		).rejects.toMatchObject({ status: 429 });
	});
});
