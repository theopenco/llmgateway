import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
	convertManagedKeyKinds,
	describeManagedKeySelection,
	type ManagedKeyFixture,
	seedManagedKeys,
} from "@/test-utils/managed-key-kinds-conversion.js";

import { redisClient, waitForSwrMirrorWrites } from "@llmgateway/cache";
import { db, eq, organization, providerKey } from "@llmgateway/db";

import { resetKeyHealth } from "./api-key-health.js";

const ALL_KINDS = ["default", "enterprise", "plans"];
const DEDICATED = { dedicatedOrganizationIds: ["org-a"] };
const NOT_ENTERPRISE: ManagedKeyFixture["audience"] = ["default", "plans"];

/** Shaped like a real deployment; every id, organization and model is made up. */
const DEPLOYMENT: ManagedKeyFixture[] = [
	// Most providers: one shared credential for everything.
	...["cerebras", "deepseek", "groq", "mistral", "typesafe", "xai"].map(
		(provider) => ({ id: `${provider}-main`, provider }),
	),
	{ id: "carrier-main", provider: "made-up-carrier", carrierSubmitted: true },
	{ id: "carrier-off", provider: "made-up-carrier-2", status: "inactive" },
	// One credential per region, and a provider with only a pinned one.
	{ id: "alibaba-any", provider: "alibaba" },
	...["us-virginia", "cn-beijing", "eu-frankfurt", "cn-hongkong"].map(
		(region) => ({ id: `alibaba-${region}`, provider: "alibaba", region }),
	),
	{ id: "vertex-openai", provider: "vertex-openai", region: "global" },
	// Dedicated credentials in front of shared ones.
	...["a", "b", "c"].map((name, sortOrder) => ({
		id: `openai-dedicated-${name}`,
		provider: "openai",
		sortOrder,
		allowedModels: ["model-1", `model-${name}`],
		...DEDICATED,
	})),
	{ id: "openai-first", provider: "openai", sortOrder: 3 },
	{ id: "openai-second", provider: "openai", sortOrder: 4 },
	{ id: "quartz-dedicated", provider: "quartz", ...DEDICATED },
	{ id: "bytedance-main", provider: "bytedance" },
	{
		id: "bytedance-dedicated",
		provider: "bytedance",
		dedicatedOrganizationIds: ["org-b"],
		dedicatedFallback: true,
		allowedModels: ["model-1"],
	},
	// Many credentials that each allow some models.
	{
		id: "azure-big",
		provider: "azure",
		sortOrder: 0,
		allowedModels: ["model-1", "model-2", "model-3"],
	},
	{
		id: "azure-mid",
		provider: "azure",
		sortOrder: 1,
		allowedModels: ["model-2", "model-3"],
	},
	{
		id: "azure-image-1",
		provider: "azure",
		sortOrder: 2,
		allowedModels: ["model-4"],
	},
	{ id: "azure-all", provider: "azure", sortOrder: 3 },
	{
		id: "azure-image-2",
		provider: "azure",
		sortOrder: 4,
		allowedModels: ["model-4"],
	},
	// Switched-off credentials next to active ones, unordered ones last.
	{ id: "meta-off-1", provider: "meta", sortOrder: 0, status: "inactive" },
	{ id: "meta-off-2", provider: "meta", sortOrder: 1, status: "inactive" },
	{ id: "meta-1", provider: "meta" },
	{ id: "meta-2", provider: "meta" },
	// Switched-off or removed credentials that already have a list.
	{ id: "anthropic-main", provider: "anthropic", sortOrder: 3 },
	{
		id: "anthropic-off",
		provider: "anthropic",
		status: "inactive",
		audience: NOT_ENTERPRISE,
		allowedModels: ["model-1"],
	},
	{ id: "bedrock-main", provider: "aws-bedrock", sortOrder: 3 },
	{
		id: "bedrock-off",
		provider: "aws-bedrock",
		status: "inactive",
		audience: NOT_ENTERPRISE,
		allowedModels: ["model-1"],
	},
	{ id: "google-vertex-main", provider: "google-vertex", sortOrder: 2 },
	{
		id: "google-vertex-gone",
		provider: "google-vertex",
		status: "pending_deletion",
		audience: NOT_ENTERPRISE,
	},
	// Pools, and credentials split between customers and internal checks.
	{ id: "novita-1", provider: "novita", selectionStrategy: "round_robin" },
	{ id: "novita-2", provider: "novita" },
	{ id: "novita-3", provider: "novita", selectionStrategy: "round_robin" },
	{
		id: "perplexity-customer",
		provider: "perplexity",
		trafficScope: "customer",
	},
	{
		id: "perplexity-internal",
		provider: "perplexity",
		trafficScope: "internal",
	},
	{ id: "minimax-customer", provider: "minimax", trafficScope: "customer" },
];

/** Deployments that used a single-kind option, where the fallback is per request. */
const SINGLE_KIND_PROVIDERS: ManagedKeyFixture[] = [
	{ id: "openai-shared", provider: "openai" },
	{ id: "openai-shared-off", provider: "openai", status: "inactive" },
	{
		id: "openai-ent",
		provider: "openai",
		variant: "enterprise",
		allowedModels: ["model-1"],
	},
	{ id: "mistral-shared", provider: "mistral" },
	{ id: "mistral-plans", provider: "mistral", variant: "plans" },
	// At its spend limit: the shared one takes over until it is raised.
	{ id: "xai-shared", provider: "xai" },
	{
		id: "xai-ent-off",
		provider: "xai",
		variant: "enterprise",
		status: "inactive",
	},
	// The shared one runs the checks for enterprise.
	{ id: "typesafe-shared", provider: "typesafe" },
	{
		id: "typesafe-ent",
		provider: "typesafe",
		variant: "enterprise",
		trafficScope: "customer",
	},
	{ id: "groq-shared", provider: "groq" },
	{
		id: "groq-listed",
		provider: "groq",
		audience: NOT_ENTERPRISE,
		allowedModels: ["model-1"],
	},
	{ id: "alibaba-shared", provider: "alibaba" },
	{
		id: "alibaba-ent",
		provider: "alibaba",
		variant: "enterprise",
		region: "us-virginia",
	},
];

describe("conversion of managed credentials to a list of kinds", () => {
	beforeEach(async () => {
		resetKeyHealth();
		await waitForSwrMirrorWrites();
		await db.delete(providerKey);
		await db.delete(organization);
		await redisClient.flushdb();
		for (const name of Object.keys(process.env)) {
			if (name.startsWith("LLM_")) {
				vi.stubEnv(name, "");
			}
		}
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await db.delete(providerKey);
		await db.delete(organization);
		await redisClient.flushdb();
	});

	const audiences = async () =>
		Object.fromEntries(
			(await db.select().from(providerKey)).map((key) => [
				key.id,
				key.audience,
			]),
		);

	it("changes no selection, order, routing, pin or check of a deployment", async () => {
		await seedManagedKeys(DEPLOYMENT);
		const before = await describeManagedKeySelection(DEPLOYMENT);
		await convertManagedKeyKinds();
		const converted = await audiences();
		expect(await describeManagedKeySelection(DEPLOYMENT)).toEqual(before);

		for (const key of DEPLOYMENT) {
			expect(converted[key.id], key.id).toEqual(
				key.audience ??
					(key.dedicatedOrganizationIds || key.trafficScope === "internal"
						? null
						: ALL_KINDS),
			);
		}
		// The comparison saw real selections, not empty ones.
		expect(
			before["customer: openai / enterprise / model-1 / no region / any"],
		).toEqual({
			candidates: ["openai-first", "openai-second"],
			order: ["openai-first", "openai-second"],
			pool: "default",
		});
		expect(before["checks: openai / enterprise"]).toEqual({
			covered: true,
			keys: ["openai-first", "openai-second"],
		});

		await convertManagedKeyKinds();
		expect(await audiences()).toEqual(converted);
	});

	it("never takes a kind from the shared credentials because of an active listed one", async () => {
		const keys: ManagedKeyFixture[] = [
			{ id: "shared", provider: "anthropic", sortOrder: 3 },
			{
				id: "listed",
				provider: "anthropic",
				audience: NOT_ENTERPRISE,
				allowedModels: ["model-1"],
			},
		];
		await seedManagedKeys(keys);
		const before = await describeManagedKeySelection(keys);
		const plansOrder = (selection: Record<string, unknown>, model: string) =>
			(
				selection[
					`customer: anthropic / plans / ${model} / no region / any`
				] as { order: string[] }
			).order;
		expect(plansOrder(before, "model-1")).toEqual(["listed"]);
		expect(plansOrder(before, "unlisted-model")).toEqual(["shared"]);

		await convertManagedKeyKinds();
		expect(await audiences()).toEqual({
			shared: null,
			listed: NOT_ENTERPRISE,
		});
		expect(await describeManagedKeySelection(keys)).toEqual(before);

		// Switched off again, every kind is back on the shared one.
		await db
			.update(providerKey)
			.set({ status: "inactive" })
			.where(eq(providerKey.id, "listed"));
		await redisClient.flushdb();
		const after = await describeManagedKeySelection(keys);
		for (const kind of ALL_KINDS) {
			expect(
				after[`customer: anthropic / ${kind} / model-1 / no region / any`],
			).toMatchObject({ order: ["shared"] });
		}
		await convertManagedKeyKinds();
		expect((await audiences()).shared).toEqual(ALL_KINDS);
		expect(await describeManagedKeySelection(keys)).toEqual(after);
	});

	it("serves a stray credential's region again once it lists every kind", async () => {
		const regions = ["us-virginia", "cn-beijing", "eu-frankfurt"];
		const keys = regions.map((region) => ({
			id: region,
			provider: "alibaba",
			region,
		}));
		const orders = async () => {
			const selection = await describeManagedKeySelection(keys);
			return Object.fromEntries(
				ALL_KINDS.map((kind) => [
					kind,
					regions.map(
						(region) =>
							(
								selection[
									`customer: alibaba / ${kind} / unlisted-model / ${region} / any`
								] as { order: string[] }
							).order[0],
					),
				]),
			);
		};
		const setAudience = async (audience: ManagedKeyFixture["audience"]) => {
			await db
				.update(providerKey)
				.set({ audience })
				.where(eq(providerKey.id, "eu-frankfurt"));
			await redisClient.flushdb();
		};
		const everywhere = Object.fromEntries(
			ALL_KINDS.map((kind) => [kind, regions]),
		);
		await seedManagedKeys(keys);
		await convertManagedKeyKinds();
		expect(await orders()).toEqual(everywhere);

		// Saved through the previous release, which drops the list.
		await setAudience(null);
		const lost = ["us-virginia", "cn-beijing", undefined];
		const stray = { default: regions, enterprise: lost, plans: lost };
		expect(await orders()).toEqual(stray);
		await convertManagedKeyKinds();
		expect(await orders()).toEqual(stray);

		await setAudience(["default", "enterprise", "plans"]);
		expect(await orders()).toEqual(everywhere);
	});

	it("leaves providers with a credential for a single kind on the old rule", async () => {
		await seedManagedKeys(SINGLE_KIND_PROVIDERS);
		const before = await describeManagedKeySelection(SINGLE_KIND_PROVIDERS);
		const stored = await audiences();
		await convertManagedKeyKinds();
		expect(await audiences()).toEqual(stored);
		expect(await describeManagedKeySelection(SINGLE_KIND_PROVIDERS)).toEqual(
			before,
		);
		// What no list could express: per model, and for the checks.
		expect(
			before["customer: openai / enterprise / model-1 / no region / any"],
		).toMatchObject({ order: ["openai-ent"] });
		expect(
			before[
				"customer: openai / enterprise / unlisted-model / no region / any"
			],
		).toMatchObject({ order: ["openai-shared"] });
		expect(before["checks: typesafe / enterprise"]).toEqual({
			covered: true,
			keys: ["typesafe-shared"],
		});
	});
});
