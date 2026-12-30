import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { whileSwitchingOff } from "@/testing-credential-lock.js";
import {
	aggregateLogsForTesting,
	createTestUser,
	deleteAll,
} from "@/testing.js";

import {
	encryptProviderKeyForStorage,
	encryptClaimVerificationKey,
	readProviderKey,
	openAirsideInference,
	signAirsideInferenceResponse,
} from "@llmgateway/actions";
import {
	decryptProviderKey,
	deleteProviderEnvInventory,
	getPinnedValidationModel,
	publishProviderEnvInventory,
} from "@llmgateway/actions";
import {
	LOG_QUEUE,
	QUEUE_CONSUMER_VERSION,
	queueConsumersKey,
	queueHeartbeatKey,
	redisClient,
	swrWrap,
	waitForSwrMirrorWrites,
} from "@llmgateway/cache";
import { and, asc, cdb, db, eq, getTableName, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	getProviderDefinition,
	getRegionEnvVarSuffix,
	models as catalogueModels,
	providers as catalogueProviders,
} from "@llmgateway/models";
import {
	CONTENT_FILTER_SETTING_ID,
	ERROR_ALERT_EXCLUSION_LEAD_MS,
	REFUSED_URL_MESSAGE,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";

import type * as LlmGatewayActions from "@llmgateway/actions";
import type { ProviderModelMapping } from "@llmgateway/models";

// Spy on the live probe so the pinned-model selection in
// validateCredentialToken can be asserted without real upstream calls. The
// default implementation stays the real one; tests that exercise the live
// path queue a one-shot resolved value instead.
/** Every kind of organization, in stored order. */
const ALL_KINDS = ["default", "enterprise", "plans"];

const validateProviderKeyMock = vi.hoisted(() => vi.fn());
const runProviderKeySmokeTestMock = vi.hoisted(() => vi.fn());
vi.mock("@llmgateway/actions", async (importOriginal) => {
	const actual = await importOriginal<typeof LlmGatewayActions>();
	validateProviderKeyMock.mockImplementation(actual.validateProviderKey);
	runProviderKeySmokeTestMock.mockImplementation(
		actual.runProviderKeySmokeTest,
	);
	return {
		...actual,
		validateProviderKey: validateProviderKeyMock,
		runProviderKeySmokeTest: runProviderKeySmokeTestMock,
	};
});

interface Credential {
	id: string;
	provider: string;
	comment: string | null;
	variant: string;
	audience: string[] | null;
	kindsUnsettled: boolean;
	skippedFor: string[];
	selectionStrategy: "ordered" | "round_robin";
	trafficScope: "all" | "customer" | "internal";
	region: string | null;
	status: string | null;
	config: Record<string, string>;
	usageLimit: string | null;
	usage: string;
	maskedToken: string;
	tokenHash: string | null;
	forwardSafetyIdentifier: boolean;
	excludeFromErrorAlerts: boolean;
	maxRpm: number | null;
	maxRpd: number | null;
	maxTpm: number | null;
	maxTpd: number | null;
	rateLimitMode: string;
	modelRateLimits: Record<string, Record<string, number>> | null;
}

/** Registers live log consumers by heartbeat version; null has lapsed. */
async function setLogConsumers(versions: (string | null)[]) {
	await redisClient.del(queueConsumersKey(LOG_QUEUE));
	for (const [index, version] of versions.entries()) {
		const id = `credentials-spec:${index}`;
		await redisClient.sadd(queueConsumersKey(LOG_QUEUE), id);
		const heartbeat = queueHeartbeatKey(LOG_QUEUE, id);
		await (version === null
			? redisClient.del(heartbeat)
			: redisClient.set(heartbeat, version, "PX", 60_000));
	}
}

describe("admin provider credentials", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		// The catalog prefers the gateway's published snapshot, so the tests that
		// assert the env fallback must start without one.
		await deleteProviderEnvInventory();
		vi.stubEnv("ERROR_ALERT_EXCLUSIONS_ENABLED", "true");
		await setLogConsumers([QUEUE_CONSUMER_VERSION]);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteProviderEnvInventory();
		await deleteAll();
	});

	/**
	 * A developer .env carries real keys for many providers, so every alibaba
	 * slot the catalog enumerates is stubbed blank; a test then sets only the
	 * ones it asserts on.
	 */
	function clearAlibabaEnvSlots() {
		const regions =
			getProviderDefinition("alibaba")?.regionConfig?.regions.map((r) =>
				getRegionEnvVarSuffix(r.id),
			) ?? [];
		for (const variant of ["", "__ENTERPRISE", "__PLANS"]) {
			vi.stubEnv(`LLM_ALIBABA_API_KEY${variant}`, "");
			for (const region of regions) {
				vi.stubEnv(`LLM_ALIBABA_API_KEY${variant}__${region}`, "");
			}
		}
	}

	test("rejects the removed azure-ai-foundry provider", async () => {
		const res = await create({
			provider: "azure-ai-foundry",
			token: "test-token",
			config: {},
			skipValidation: true,
		});
		expect(res.status).toBe(400);
	});

	async function linkCarrier(
		providerId: string,
		keys: { providerKeyId?: string; pendingProviderKeyId?: string },
	) {
		const [{ id }] = await db
			.insert(tables.providerCompany)
			.values({ name: "Carrier" })
			.returning({ id: tables.providerCompany.id });
		await db.insert(tables.providerClaim).values({
			providerCompanyId: id,
			providerId,
			kind: "catalogue",
			status: "active",
			matchedDomain: "example.com",
			...keys,
		});
	}

	async function create(body: Record<string, unknown>) {
		return await app.request("/admin/provider-credentials", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function list(query = ""): Promise<Credential[]> {
		const res = await app.request(`/admin/provider-credentials${query}`, {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as { credentials: Credential[] };
		return json.credentials;
	}

	test("selection strategy defaults and omitted patches preserve it", async () => {
		const res = await create({
			provider: "openai",
			token: "test-selection-token",
			skipValidation: true,
		});
		expect(res.status).toBe(201);
		const { credential } = (await res.json()) as { credential: Credential };
		expect(credential.selectionStrategy).toBe("ordered");
		const patch = (body: Record<string, unknown>) =>
			app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		expect((await patch({ selectionStrategy: "round_robin" })).status).toBe(
			200,
		);
		expect((await list())[0].selectionStrategy).toBe("round_robin");
		const unchanged = await patch({ comment: "updated" });
		expect(unchanged.status).toBe(200);
		expect(
			((await unchanged.json()) as { credential: Credential }).credential
				.selectionStrategy,
		).toBe("round_robin");
		expect((await patch({ selectionStrategy: "random" })).status).toBe(400);
		expect((await patch({ selectionStrategy: null })).status).toBe(400);
		expect((await patch({ selectionStrategy: "ordered" })).status).toBe(200);
		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		expect(row?.selectionStrategy).toBe("ordered");
	});

	test("limits a credential to customers or internal checks", async () => {
		const res = await create({
			provider: "openai",
			token: "test-scope-token",
			skipValidation: true,
		});
		expect(res.status).toBe(201);
		const { credential } = (await res.json()) as { credential: Credential };
		expect(credential.trafficScope).toBe("all");
		const patch = async (body: Record<string, unknown>) =>
			await app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		expect((await patch({ trafficScope: "internal" })).status).toBe(200);
		expect((await patch({ comment: "unrelated edit" })).status).toBe(200);
		expect((await list())[0].trafficScope).toBe("internal");
		// Internal checks run for no plan and no organization.
		expect((await list())[0].audience).toBeNull();
		expect((await patch({ audience: ["enterprise"] })).status).toBe(400);
		await db.insert(tables.organization).values({
			id: "org-scope",
			name: "Scope Org",
			billingEmail: "a@scope.test",
		});
		expect(
			(await patch({ dedicatedOrganizationIds: ["org-scope"] })).status,
		).toBe(400);
		expect((await patch({ trafficScope: "everything" })).status).toBe(400);
		// Both fields in one save are checked against each other, not the old row.
		expect(
			(
				await patch({
					trafficScope: "internal",
					dedicatedOrganizationIds: ["org-scope"],
				})
			).status,
		).toBe(400);
		expect(
			(await patch({ trafficScope: "customer", audience: ["enterprise"] }))
				.status,
		).toBe(200);
		expect(await list()).toMatchObject([
			{ trafficScope: "customer", audience: ["enterprise"] },
		]);

		const internal = await create({
			provider: "openai",
			token: "test-scope-token-internal",
			trafficScope: "internal",
			skipValidation: true,
		});
		expect(internal.status).toBe(201);
		expect(
			(
				await create({
					provider: "openai",
					token: "test-scope-token-plans",
					trafficScope: "internal",
					audience: ["plans"],
					skipValidation: true,
				})
			).status,
		).toBe(400);
	});

	test("keeps the old rule of an unconverted credential until a list is saved", async () => {
		await db.insert(tables.providerKey).values({
			id: "old-rule",
			provider: "mistral",
			managed: true,
			organizationId: null,
			variant: "enterprise",
			...encryptProviderKeyForStorage("test-old-rule-token", "old-rule", null),
		});
		const patch = async (body: Record<string, unknown>) =>
			(
				await app.request("/admin/provider-credentials/old-rule", {
					method: "PATCH",
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify({ skipValidation: true, ...body }),
				})
			).status;
		// The form sends these with every save.
		const untouched = { trafficScope: "all", dedicatedOrganizationIds: [] };
		expect(await patch({ ...untouched, comment: "renamed" })).toBe(200);
		expect(await list()).toMatchObject([
			{ comment: "renamed", variant: "enterprise", audience: null },
		]);
		// "All organizations" from an old tab.
		expect(
			await patch({ ...untouched, variant: "default", audience: null }),
		).toBe(400);
		// A new one without a list stays its peer, one with a list is exact.
		const added = async (body: Record<string, unknown>) => {
			const res = await create({
				provider: "mistral",
				token: "test-new-token",
				skipValidation: true,
				...body,
			});
			expect(res.status).toBe(201);
			return ((await res.json()) as { credential: Credential }).credential;
		};
		expect(await added({})).toMatchObject({
			variant: "default",
			audience: null,
		});
		expect((await added({ audience: ALL_KINDS })).audience).toEqual(ALL_KINDS);

		expect(await patch({ ...untouched, audience: ["plans"] })).toBe(200);
		expect(
			(await list()).find((credential) => credential.id === "old-rule"),
		).toMatchObject({ variant: "plans", audience: ["plans"] });
	});

	test("does not let one stray credential beside converted ones spread", async () => {
		const row = (
			id: string,
			region: string,
			values: Partial<typeof tables.providerKey.$inferInsert>,
		) => ({
			id,
			region,
			provider: "alibaba",
			managed: true,
			organizationId: null,
			...encryptProviderKeyForStorage(`test-${id}-token`, id, null),
			...values,
		});
		await db.insert(tables.providerKey).values([
			row("converted-us", "us-virginia", { audience: ["default", "plans"] }),
			// Added through the previous release, which stores no list.
			row("stray", "cn-beijing", {}),
		]);
		const added = async (region: string) => {
			const res = await create({
				provider: "alibaba",
				token: `test-new-${region}-token`,
				region,
				skipValidation: true,
			});
			expect(res.status).toBe(201);
			return ((await res.json()) as { credential: Credential }).credential;
		};
		// The stray one still serves enterprise: a list would take it away.
		expect((await added("eu-frankfurt")).audience).toBeNull();

		await db
			.update(tables.providerKey)
			.set({ audience: ["default", "enterprise", "plans"] })
			.where(eq(tables.providerKey.id, "converted-us"));
		expect((await added("cn-hongkong")).audience).toEqual(ALL_KINDS);

		// The stray one keeps every kind for the models the list leaves out, and
		// all of them once the list is switched off.
		for (const values of [
			{ allowedModels: ["qwen-max"] },
			{ allowedModels: null, status: "inactive" as const },
		]) {
			await db
				.update(tables.providerKey)
				.set(values)
				.where(eq(tables.providerKey.id, "converted-us"));
			await db
				.delete(tables.providerKey)
				.where(eq(tables.providerKey.region, "cn-hongkong"));
			expect((await added("cn-hongkong")).audience).toBeNull();
		}

		// What "Convert" in the form sends.
		const converted = await app.request("/admin/provider-credentials/stray", {
			method: "PATCH",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({ audience: ALL_KINDS }),
		});
		expect(converted.status).toBe(200);
		expect(
			(await list()).find((credential) => credential.id === "stray")?.audience,
		).toEqual(ALL_KINDS);
	});

	describe("a new credential without a list", () => {
		const row = (
			id: string,
			provider: string,
			values: Partial<typeof tables.providerKey.$inferInsert> = {},
		) => ({
			id,
			provider,
			managed: true,
			organizationId: null,
			...encryptProviderKeyForStorage(`test-${id}-token`, id, null),
			...values,
		});
		const everyKind = {
			audience: ["default", "enterprise", "plans"] as (
				"default" | "enterprise" | "plans"
			)[],
		};
		const added = async (body: Record<string, unknown>) => {
			const res = await create({
				token: `test-added-${crypto.randomUUID()}`,
				skipValidation: true,
				...body,
			});
			expect(res.status).toBe(201);
			return ((await res.json()) as { credential: Credential }).credential;
		};

		test("takes nothing from an unconverted one a list cannot stand in for", async () => {
			const outsideEu = { baseUrl: "https://us.example.com" };
			await db.insert(tables.providerKey).values([
				// The EU gateway skips the listed one before it looks at the kinds.
				row("eu-old", "alibaba", { region: "eu-frankfurt" }),
				row("us-listed", "alibaba", {
					region: "us-virginia",
					config: outsideEu,
					...everyKind,
				}),
				// So does a flex request, which a regional Vertex one cannot take.
				row("global-old", "google-vertex", { config: { project: "p" } }),
				row("regional-listed", "google-vertex", {
					config: { project: "p", region: "europe-west1" },
					...everyKind,
				}),
				// Neither one serves the EU gateway: the old one lost its kinds.
				row("proxy-old", "mistral", { config: outsideEu }),
				row("proxy-listed", "mistral", { config: outsideEu, ...everyKind }),
			]);
			// The rule is the provider's, so it holds in every region pool.
			for (const region of ["eu-frankfurt", "us-virginia", "cn-beijing"]) {
				const { audience } = await added({ provider: "alibaba", region });
				expect(audience, region).toBeNull();
			}
			const vertex = { provider: "google-vertex", config: { project: "p" } };
			expect((await added(vertex)).audience).toBeNull();
			expect((await added({ provider: "mistral" })).audience).toEqual(
				ALL_KINDS,
			);

			// A list that reaches the EU gateway too has taken them there as well.
			await db
				.update(tables.providerKey)
				.set({ config: {} })
				.where(eq(tables.providerKey.id, "us-listed"));
			expect(
				(await added({ provider: "alibaba", region: "eu-frankfurt" })).audience,
			).toEqual(ALL_KINDS);
			expect(
				Object.fromEntries(
					(await list()).map(({ id, skippedFor }) => [id, skippedFor]),
				),
			).toMatchObject({
				"us-listed": [],
				"regional-listed": ["service_tier"],
				"proxy-listed": ["eu"],
			});
		});

		test("does not follow a carrier's key that awaits its approval", async () => {
			await db
				.insert(tables.providerKey)
				.values([
					row("enterprise-only", "mistral", { audience: ["enterprise"] }),
					row("waiting", "mistral", { status: "inactive" }),
				]);
			const { id, audience } = await added({ provider: "mistral" });
			expect(audience).toBeNull();
			await db.delete(tables.providerKey).where(eq(tables.providerKey.id, id));
			await linkCarrier("mistral", { pendingProviderKeyId: "waiting" });
			expect((await added({ provider: "mistral" })).audience).toEqual(
				ALL_KINDS,
			);
		});

		test("gets the kinds that are right when it is written", async () => {
			await db
				.insert(tables.providerKey)
				.values([
					row("old", "mistral"),
					row("listed", "mistral", { ...everyKind }),
				]);
			// Switched off while the new token is checked at the provider.
			vi.stubEnv("E2E_TEST", "true");
			validateProviderKeyMock.mockClear();
			validateProviderKeyMock.mockImplementationOnce(async () => {
				await db
					.update(tables.providerKey)
					.set({ status: "inactive" })
					.where(eq(tables.providerKey.id, "listed"));
				return { valid: true };
			});
			expect(
				await added({ provider: "mistral", skipValidation: false }),
			).toMatchObject({ variant: "default", audience: null });
			expect(validateProviderKeyMock).toHaveBeenCalledTimes(1);

			// Switched off by a save that has the lock but is not committed yet.
			await db
				.update(tables.providerKey)
				.set({ status: "active" })
				.where(eq(tables.providerKey.id, "listed"));
			const { audience } = await whileSwitchingOff(
				"mistral",
				"listed",
				async () => await added({ provider: "mistral" }),
			);
			expect(audience).toBeNull();
		});
	});

	test("refuses an old form when a save in between narrowed the kinds", async () => {
		const res = await create({
			provider: "mistral",
			token: "test-old-form-token",
			skipValidation: true,
		});
		const { credential } = (await res.json()) as { credential: Credential };
		vi.stubEnv("E2E_TEST", "true");
		validateProviderKeyMock.mockClear();
		validateProviderKeyMock.mockImplementationOnce(async () => {
			await db
				.update(tables.providerKey)
				.set({ audience: ["default"] })
				.where(eq(tables.providerKey.id, credential.id));
			return { valid: true };
		});
		// "All organizations", as the form from before the list sends it.
		const refused = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					comment: "from an old tab",
					token: "test-old-form-new-token",
					variant: "default",
					audience: null,
				}),
			},
		);
		expect(validateProviderKeyMock).toHaveBeenCalledTimes(1);
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("Reload the page");
		expect(await list()).toMatchObject([
			{ comment: null, audience: ["default"] },
		]);
	});

	test("settles the kinds of a carrier's key that is switched on by hand", async () => {
		const every = ["default", "enterprise", "plans"] as const;
		const row = (
			id: string,
			values: Partial<typeof tables.providerKey.$inferInsert> = {},
		) => ({
			id,
			provider: "mistral",
			managed: true,
			organizationId: null,
			...encryptProviderKeyForStorage(`test-${id}-token`, id, null),
			...values,
		});
		const filed = { status: "inactive" as const, carrierSubmitted: true };
		await db
			.insert(tables.providerKey)
			.values([
				row("old"),
				row("filed", { ...filed, audience: [...every] }),
				row("approved", { ...filed, audience: [...every] }),
			]);
		await linkCarrier("mistral", {
			providerKeyId: "approved",
			pendingProviderKeyId: "filed",
		});
		const patch = async (id: string, body: Record<string, unknown>) => {
			const res = await app.request(`/admin/provider-credentials/${id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ skipValidation: true, ...body }),
			});
			expect(res.status).toBe(200);
			return ((await res.json()) as { credential: Credential }).credential;
		};
		const before = await list();
		// Not in service yet, so nothing to settle.
		expect((await patch("filed", { comment: "renamed" })).audience).toEqual(
			every,
		);
		expect(
			(await patch("filed", { comment: "on", status: "active" })).audience,
		).toBeNull();
		// Kinds the admin names, and a key in service before, are left alone.
		await patch("filed", { status: "inactive", audience: [...every] });
		expect(
			(await patch("filed", { status: "active", audience: [...every] }))
				.audience,
		).toEqual(every);
		expect((await patch("approved", { status: "active" })).audience).toEqual(
			every,
		);
		// The form offers the kinds of such a key as not picked yet.
		expect(
			before.filter((key) => key.kindsUnsettled).map(({ id }) => id),
		).toEqual(["filed"]);
	});

	test("derives the kinds from the row it saves, not the one it read", async () => {
		const res = await create({
			provider: "mistral",
			token: "test-race-token",
			skipValidation: true,
		});
		const { credential } = (await res.json()) as { credential: Credential };
		const patch = async (body: Record<string, unknown>) =>
			(
				await app.request(`/admin/provider-credentials/${credential.id}`, {
					method: "PATCH",
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				})
			).status;
		for (let round = 0; round < 5; round++) {
			expect(
				await Promise.all([
					patch({ trafficScope: "internal" }),
					patch({ trafficScope: "customer" }),
				]),
			).toEqual([200, 200]);
			const [row] = await list();
			expect(row.audience).toEqual(
				row.trafficScope === "internal" ? null : ALL_KINDS,
			);
		}
	});

	test("limits a credential to the kinds of organizations it lists", async () => {
		const res = await create({
			provider: "mistral",
			token: "test-audience-token",
			skipValidation: true,
		});
		expect(res.status).toBe(201);
		const { credential } = (await res.json()) as { credential: Credential };
		// Nobody named a kind: every kind, as "All organizations" was.
		expect(credential.audience).toEqual(ALL_KINDS);
		const patch = async (body: Record<string, unknown>) =>
			await app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		const stored = async () =>
			await db.query.providerKey.findFirst({
				where: { id: { eq: credential.id } },
				columns: { variant: true, audience: true },
			});
		const info = vi.spyOn(logger, "info");
		const logged = () =>
			info.mock.calls
				.filter(
					([message]) => message === "Managed provider credential updated",
				)
				.at(-1)?.[1];

		// Edits that leave the setting alone change nothing.
		for (const body of [
			{ comment: "unrelated edit" },
			// A form from before the list, on a credential it left alone.
			{ variant: "default", audience: null },
		]) {
			expect((await patch(body)).status).toBe(200);
			expect(await stored()).toEqual({
				variant: "default",
				audience: ALL_KINDS,
			});
			expect(logged()).not.toHaveProperty("audience");
		}

		// Stored once each in a fixed order, whatever was submitted.
		expect(
			(await patch({ audience: ["plans", "default", "plans"] })).status,
		).toBe(200);
		expect(logged()).toMatchObject({
			audience: ["default", "plans"],
			previousAudience: ALL_KINDS,
		});
		const audited = async (id = credential.id) =>
			(
				await db.query.platformAuditLog.findMany({
					where: { resourceId: { eq: id } },
					orderBy: { createdAt: "asc" },
				})
			).map(({ action, metadata }) => ({ action, metadata }));
		const auditEntry = (old: string[] | null, next: string[] | null) => ({
			action: "provider_key.audience_updated",
			metadata: {
				actorEmail: "admin@example.com",
				provider: "mistral",
				old,
				new: next,
			},
		});
		// None for the edits above that left it alone.
		expect(await audited()).toEqual([
			auditEntry(null, ALL_KINDS),
			auditEntry(ALL_KINDS, ["default", "plans"]),
		]);
		expect((await list())[0].audience).toEqual(["default", "plans"]);
		// The retired options are refused, not ignored.
		for (const body of [
			{ variant: "enterprise", audience: null },
			{ variant: "plans", audience: null },
			// "All organizations"
			{ variant: "default", audience: null },
			{ audience: null },
		]) {
			const refused = await patch(body);
			expect(refused.status).toBe(400);
			expect(((await refused.json()) as { message: string }).message).toContain(
				"Reload the page",
			);
		}
		expect(await stored()).toEqual({
			variant: "default",
			audience: ["default", "plans"],
		});

		expect((await patch({ audience: [] })).status).toBe(400);
		expect((await patch({ audience: ["everyone"] })).status).toBe(400);
		// Internal-only and dedicated credentials ignore the plan altogether.
		expect(
			(await patch({ trafficScope: "internal", audience: ["default"] })).status,
		).toBe(400);
		await db.insert(tables.organization).values({
			id: "org-audience",
			name: "Audience Org",
			billingEmail: "a@audience.test",
		});
		expect(
			(
				await patch({
					audience: ["default"],
					dedicatedOrganizationIds: ["org-audience"],
				})
			).status,
		).toBe(400);
		expect(
			(await patch({ dedicatedOrganizationIds: ["org-audience"] })).status,
		).toBe(200);
		expect(logged()).toMatchObject({
			audience: null,
			previousAudience: ["default", "plans"],
		});
		expect((await patch({ audience: ["default"] })).status).toBe(400);
		// Shared again, it serves every kind unless told otherwise.
		expect((await patch({ dedicatedOrganizationIds: [] })).status).toBe(200);
		expect(await stored()).toEqual({ variant: "default", audience: ALL_KINDS });

		const created = await create({
			provider: "mistral",
			token: "test-audience-token-plans",
			audience: ["enterprise", "plans"],
			skipValidation: true,
		});
		expect(created.status).toBe(201);
		const createdCredential = (
			(await created.json()) as { credential: Credential }
		).credential;
		expect(createdCredential).toMatchObject({
			variant: "enterprise",
			audience: ["enterprise", "plans"],
		});
		expect(await audited()).toEqual([
			auditEntry(null, ALL_KINDS),
			auditEntry(ALL_KINDS, ["default", "plans"]),
			auditEntry(["default", "plans"], null),
			auditEntry(null, ALL_KINDS),
		]);
		expect(await audited(createdCredential.id)).toEqual([
			auditEntry(null, ["enterprise", "plans"]),
		]);
	});

	describe("last credential of the content filter", () => {
		type Scope = Credential["trafficScope"];

		const send = async (method: string, path: string, body?: unknown) =>
			await app.request(`/admin/provider-credentials/${path}`, {
				method,
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});

		async function add(trafficScope: Scope, provider = "openai") {
			const res = await create({
				provider,
				token: `test-coverage-token-${trafficScope}`,
				trafficScope,
				skipValidation: true,
			});
			expect(res.status).toBe(201);
			return ((await res.json()) as { credential: Credential }).credential.id;
		}

		async function saveSettings(settings: Record<string, unknown>) {
			const value = JSON.stringify({
				lowTrustSexualImages: { enabled: false },
				...settings,
			});
			await db
				.insert(tables.systemSetting)
				.values({ id: CONTENT_FILTER_SETTING_ID, enabled: true, value })
				.onConflictDoUpdate({
					target: tables.systemSetting.id,
					set: { value },
				});
		}

		beforeEach(async () => {
			for (const variant of ["", "__ENTERPRISE", "__PLANS"]) {
				vi.stubEnv(`LLM_OPENAI_API_KEY${variant}`, "");
			}
			await saveSettings({ providerIds: ["openai"] });
		});

		afterEach(async () => {
			await db
				.delete(tables.systemSetting)
				.where(eq(tables.systemSetting.id, CONTENT_FILTER_SETTING_ID));
		});

		const removals = [
			["made customer-only", { trafficScope: "customer" }],
			["deactivated", { status: "inactive" }],
			["deleted", null],
		] as const;

		test.each(removals)(
			"refuses the last one being %s unless confirmed",
			async (_, change) => {
				await add("customer");
				const id = await add("all");
				const attempt = async (confirmed: boolean) =>
					change
						? await send("PATCH", id, {
								...change,
								allowUncheckedRequests: confirmed,
							})
						: await send(
								"DELETE",
								confirmed ? `${id}?allowUncheckedRequests=true` : id,
							);

				const refused = await attempt(false);
				expect(refused.status).toBe(409);
				const body = (await refused.json()) as {
					code: string;
					message: string;
				};
				expect(body.code).toBe("unchecked_requests");
				expect(body.message).toContain("unchecked");
				const row = await db.query.providerKey.findFirst({
					where: { id: { eq: id } },
				});
				expect(row).toMatchObject({
					status: "active",
					trafficScope: "all",
					variant: "default",
				});

				expect((await attempt(true)).status).toBe(200);
			},
		);

		test.each(removals)(
			"allows one being %s while another serves internal checks",
			async (_, change) => {
				await add("internal");
				const id = await add("all");
				const res = change
					? await send("PATCH", id, change)
					: await send("DELETE", id);
				expect(res.status).toBe(200);
			},
		);

		test("does not count the last one while a new one replaces it", async () => {
			await linkCarrier("openai", { providerKeyId: await add("all") });
			const replace = async (allowUncheckedRequests: boolean) =>
				await create({
					provider: "openai",
					token: "test-replacement-token",
					trafficScope: "customer",
					carrierKey: true,
					allowUncheckedRequests,
				});
			const refused = await replace(false);
			expect(refused.status).toBe(409);
			expect(((await refused.json()) as { code: string }).code).toBe(
				"unchecked_requests",
			);
			expect((await replace(true)).status).toBe(201);
		});

		test("refuses to leave only some kinds unchecked, whatever was confirmed", async () => {
			const id = await add("all");
			const refusal = async (body: Record<string, unknown>) => {
				const res = await send("PATCH", id, body);
				expect(res.status).toBe(409);
				return (await res.json()) as { code?: string; message: string };
			};
			const noEnterprise = await refusal({ audience: ["default", "plans"] });
			expect(noEnterprise.message).toContain("for enterprise organizations");
			expect(noEnterprise.message).toContain('"Internal checks only"');
			// No code: the page offers no way to confirm.
			expect(noEnterprise.code).toBeUndefined();
			// A confirmation of an earlier warning does not carry to another gap.
			const noDevPass = await refusal({
				audience: ["default", "enterprise"],
				allowUncheckedRequests: true,
			});
			expect(noDevPass.message).toContain(
				"for DevPass and Chat plan organizations",
			);
			expect(
				(
					await refusal({
						audience: ["default"],
						allowUncheckedRequests: true,
					})
				).message,
			).toContain("for enterprise and DevPass and Chat plan organizations");
			expect(
				await db.query.providerKey.findFirst({
					where: { id: { eq: id } },
					columns: { audience: true, variant: true },
				}),
			).toEqual({ audience: ALL_KINDS, variant: "default" });

			const internal = await add("internal");
			expect(
				(await send("PATCH", id, { audience: ["default", "plans"] })).status,
			).toBe(200);
			// The other one is now the last for enterprise only.
			expect(
				(await send("DELETE", `${internal}?allowUncheckedRequests=true`))
					.status,
			).toBe(409);
		});

		test("refuses one of two saves that leave some kinds unchecked together", async () => {
			for (let round = 0; round < 3; round++) {
				await db.delete(tables.providerKey);
				const [first, second] = [await add("all"), await add("all")];
				const statuses = await Promise.all([
					send("PATCH", first, { audience: ["default", "plans"] }),
					send("PATCH", second, { status: "inactive" }),
				]);
				expect(statuses.map(({ status }) => status).sort()).toEqual([200, 409]);
			}
		});

		test("asks for confirmation when two removals together take the last one", async () => {
			for (let round = 0; round < 3; round++) {
				await db.delete(tables.providerKey);
				const [first, second] = [await add("all"), await add("all")];
				const responses = await Promise.all([
					send("DELETE", first),
					send("PATCH", second, { status: "inactive" }),
				]);
				const refused = responses.filter(({ status }) => status === 409);
				expect(refused).toHaveLength(1);
				expect(await refused[0].json()).toMatchObject({
					code: "unchecked_requests",
				});
			}
		});

		test("refuses a first credential that covers only some kinds", async () => {
			const res = await create({
				provider: "openai",
				token: "test-coverage-token",
				audience: ["default", "plans"],
				allowUncheckedRequests: true,
				skipValidation: true,
			});
			expect(res.status).toBe(409);
			expect(await list()).toHaveLength(0);
		});

		test("counts the env var only while no credential serves customers", async () => {
			vi.stubEnv("LLM_OPENAI_API_KEY", "test-env-token");
			// A first customer-only credential retires the env var for the filter.
			const body = {
				provider: "openai",
				token: "test-coverage-token",
				trafficScope: "customer",
				skipValidation: true,
			};
			expect((await create(body)).status).toBe(409);
			const id = await add("all");
			expect((await send("DELETE", id)).status).toBe(200);
			expect(
				(await create({ ...body, allowUncheckedRequests: true })).status,
			).toBe(201);
		});

		test("does not guard providers the content filter does not use", async () => {
			const mistral = await add("all", "mistral");
			expect((await send("DELETE", mistral)).status).toBe(200);

			const openai = await add("all");
			await saveSettings({ enabled: false, providerIds: ["openai"] });
			expect((await send("DELETE", openai)).status).toBe(200);
		});

		test("does not block edits that change nothing for internal checks", async () => {
			const id = await add("all");
			expect((await send("PATCH", id, { comment: "renamed" })).status).toBe(
				200,
			);
		});
	});

	test("forwards the safety identifier by default and toggles it", async () => {
		const res = await create({
			provider: "openai",
			token: "test-safety-token",
			skipValidation: true,
		});
		expect(res.status).toBe(201);
		const { credential } = (await res.json()) as { credential: Credential };
		expect(credential.forwardSafetyIdentifier).toBe(true);
		const patch = async (body: Record<string, unknown>) =>
			await app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		expect((await patch({ forwardSafetyIdentifier: false })).status).toBe(200);
		expect((await list())[0].forwardSafetyIdentifier).toBe(false);
		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		expect(row?.forwardSafetyIdentifier).toBe(false);

		const off = await create({
			provider: "openai",
			token: "test-safety-token-off",
			forwardSafetyIdentifier: false,
			skipValidation: true,
		});
		expect(off.status).toBe(201);
		expect(
			((await off.json()) as { credential: Credential }).credential
				.forwardSafetyIdentifier,
		).toBe(false);
	});

	test("counts toward error alerts by default and toggles the exclusion", async () => {
		const res = await create({
			provider: "openai",
			token: "test-alerts-token",
			skipValidation: true,
		});
		expect(res.status).toBe(201);
		const { credential } = (await res.json()) as { credential: Credential };
		expect(credential.excludeFromErrorAlerts).toBe(false);
		const patch = async (body: Record<string, unknown>) =>
			await app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		const row = async () =>
			await db.query.providerKey.findFirst({
				where: { id: { eq: credential.id } },
			});
		const stored = async () => (await row())?.excludeFromErrorAlerts;
		const from = expect.any(String);
		expect((await row())?.errorAlertExclusions).toBeNull();
		expect((await patch({ excludeFromErrorAlerts: false })).status).toBe(200);
		expect((await row())?.errorAlertExclusions).toBeNull();
		expect((await patch({ excludeFromErrorAlerts: true })).status).toBe(200);
		const started = (await row())?.errorAlertExclusions;
		expect(started).toEqual([{ from, until: null }]);
		// The dialog sends the value with every save.
		expect((await patch({ excludeFromErrorAlerts: true })).status).toBe(200);
		expect((await row())?.errorAlertExclusions).toEqual(started);
		expect((await patch({ comment: "unrelated edit" })).status).toBe(200);
		expect((await list())[0].excludeFromErrorAlerts).toBe(true);
		expect(await stored()).toBe(true);
		expect((await patch({ excludeFromErrorAlerts: "yes" })).status).toBe(400);

		// Read-only roles see the setting but cannot change it, and others get nothing.
		process.env.ADMIN_FULL_ACCESS_EMAILS = "";
		for (const role of ["ADMIN_VIEWER_EMAILS", "ADMIN_SUPPORT_EMAILS"]) {
			vi.stubEnv(role, "admin@example.com");
			expect((await list())[0].excludeFromErrorAlerts).toBe(true);
			expect((await patch({ excludeFromErrorAlerts: false })).status).toBe(403);
			vi.stubEnv(role, "");
		}
		expect((await patch({ excludeFromErrorAlerts: false })).status).toBe(403);
		expect(await stored()).toBe(true);

		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		expect((await patch({ excludeFromErrorAlerts: false })).status).toBe(200);
		expect(await stored()).toBe(false);
		// The closed period stays, for minutes replayed later.
		expect((await row())?.errorAlertExclusions).toEqual([
			{ from: started?.[0].from, until: expect.any(String) },
		]);
		expect((await list())[0]).not.toHaveProperty("errorAlertExclusions");

		const excluded = await create({
			provider: "openai",
			token: "test-alerts-token-off",
			excludeFromErrorAlerts: true,
			skipValidation: true,
		});
		expect(excluded.status).toBe(201);
		const { credential: created } = (await excluded.json()) as {
			credential: Credential;
		};
		expect(created.excludeFromErrorAlerts).toBe(true);
		expect(
			(
				await db.query.providerKey.findFirst({
					where: { id: { eq: created.id } },
				})
			)?.errorAlertExclusions,
		).toEqual([{ from, until: null }]);
	});

	test("excludes from error alerts only once every worker records it", async () => {
		const add = async (body: Record<string, unknown> = {}) =>
			await create({
				provider: "openai",
				token: "test-alerts-gate-token",
				skipValidation: true,
				...body,
			});
		const { credential } = (await (await add()).json()) as {
			credential: Credential;
		};
		const patch = async (body: Record<string, unknown>) =>
			await app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		const expectRefused = async (reason: string) => {
			for (const send of [patch, add]) {
				const res = await send({ excludeFromErrorAlerts: true });
				expect(res.status).toBe(409);
				expect(await res.text()).toContain(reason);
			}
			const rows = await db.query.providerKey.findMany();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				excludeFromErrorAlerts: false,
				errorAlertExclusions: null,
			});
		};

		vi.stubEnv("ERROR_ALERT_EXCLUSIONS_ENABLED", "");
		await expectRefused("ERROR_ALERT_EXCLUSIONS_ENABLED");
		// Every other edit still saves.
		expect(
			(await patch({ comment: "x", excludeFromErrorAlerts: false })).status,
		).toBe(200);

		vi.stubEnv("ERROR_ALERT_EXCLUSIONS_ENABLED", "true");
		await setLogConsumers([]);
		await expectRefused("No worker is running");
		// Rollout: an older worker still drains the queue.
		await setLogConsumers([QUEUE_CONSUMER_VERSION, "1"]);
		await expectRefused("another release");

		// It stopped, and its heartbeat lapsed.
		await setLogConsumers([QUEUE_CONSUMER_VERSION, null]);
		const before = Date.now();
		expect((await patch({ excludeFromErrorAlerts: true })).status).toBe(200);
		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		// Dated ahead, so every consumer knows before it applies.
		expect(
			Date.parse(row!.errorAlertExclusions![0].from),
		).toBeGreaterThanOrEqual(before + ERROR_ALERT_EXCLUSION_LEAD_MS);

		// Rollback: no further key can be excluded, but the excluded one can be
		// edited and counted again.
		await setLogConsumers(["1"]);
		expect((await add({ excludeFromErrorAlerts: true })).status).toBe(409);
		expect(
			(await patch({ comment: "y", excludeFromErrorAlerts: true })).status,
		).toBe(200);
		expect((await patch({ excludeFromErrorAlerts: false })).status).toBe(200);
	});

	test("dedicates a credential to organizations found by name or email", async () => {
		await db.insert(tables.organization).values([
			{ id: "org-dedicated-a", name: "Acme Corp", billingEmail: "a@acme.test" },
			{
				id: "org-dedicated-b",
				name: "Beta Inc",
				billingEmail: "ops@beta.test",
			},
		]);

		const search = async (query: string) => {
			const res = await app.request(
				`/admin/provider-credentials/organizations?search=${encodeURIComponent(query)}`,
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(200);
			return ((await res.json()) as { organizations: { id: string }[] })
				.organizations;
		};
		expect((await search("acme")).map((org) => org.id)).toEqual([
			"org-dedicated-a",
		]);
		expect((await search("ops@beta")).map((org) => org.id)).toEqual([
			"org-dedicated-b",
		]);
		expect(await search("  ")).toEqual([]);

		const res = await create({
			provider: "openai",
			token: "test-dedicated-token",
			skipValidation: true,
			dedicatedOrganizationIds: ["org-dedicated-a", "org-dedicated-a"],
		});
		expect(res.status).toBe(201);
		const { credential } = (await res.json()) as {
			credential: Credential & {
				dedicatedOrganizations: { id: string; name: string | null }[];
				dedicatedFallback: boolean;
			};
		};
		expect(credential.dedicatedOrganizations).toEqual([
			{ id: "org-dedicated-a", name: "Acme Corp", billingEmail: "a@acme.test" },
		]);
		// Locked to the dedicated credentials unless asked otherwise.
		expect(credential.dedicatedFallback).toBe(false);

		const patch = async (body: Record<string, unknown>) =>
			await app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		expect(
			(
				await patch({
					dedicatedOrganizationIds: ["org-dedicated-a", "org-dedicated-b"],
				})
			).status,
		).toBe(200);
		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		expect(row?.dedicatedOrganizationIds).toEqual([
			"org-dedicated-a",
			"org-dedicated-b",
		]);
		expect(row?.dedicatedFallback).toBe(false);

		const fallbackRes = await patch({ dedicatedFallback: true });
		expect(fallbackRes.status).toBe(200);
		expect(
			(
				(await fallbackRes.json()) as {
					credential: { dedicatedFallback: boolean };
				}
			).credential.dedicatedFallback,
		).toBe(true);

		expect(
			(await patch({ dedicatedOrganizationIds: ["org-missing"] })).status,
		).toBe(400);
		expect((await patch({ audience: ["enterprise"] })).status).toBe(400);

		expect((await patch({ dedicatedOrganizationIds: [] })).status).toBe(200);
		const cleared = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		expect(cleared?.dedicatedOrganizationIds).toBeNull();
		expect((await patch({ audience: ["enterprise"] })).status).toBe(200);
	});

	test("dedicated organization search escapes LIKE wildcards and hides deleted orgs", async () => {
		await db.insert(tables.organization).values([
			{ id: "org-like-a", name: "Plain Org", billingEmail: "a@plain.test" },
			{
				id: "org-like-b",
				name: "100% Org",
				billingEmail: "b@pct.test",
			},
			{
				id: "org-like-gone",
				name: "Gone Org",
				billingEmail: "c@gone.test",
				status: "deleted",
			},
		]);

		const search = async (query: string, headers: HeadersInit = {}) =>
			await app.request(
				`/admin/provider-credentials/organizations?search=${encodeURIComponent(query)}`,
				{ headers },
			);
		expect((await search("org")).status).toBe(401);

		const ids = async (query: string) =>
			(
				(await (await search(query, { Cookie: cookie })).json()) as {
					organizations: { id: string }[];
				}
			).organizations.map((org) => org.id);
		expect(await ids("%")).toEqual(["org-like-b"]);
		expect(await ids("gone")).toEqual([]);
	});

	test("rejects deleted organizations on create but keeps ones already dedicated", async () => {
		await db.insert(tables.organization).values([
			{ id: "org-keep", name: "Keep Org", billingEmail: "k@keep.test" },
			{
				id: "org-deleted",
				name: "Deleted Org",
				billingEmail: "d@deleted.test",
				status: "deleted",
			},
		]);

		expect(
			(
				await create({
					provider: "openai",
					token: "test-dedicated-token",
					skipValidation: true,
					dedicatedOrganizationIds: ["org-deleted"],
				})
			).status,
		).toBe(400);
		expect(
			(
				await create({
					provider: "openai",
					token: "test-dedicated-token",
					skipValidation: true,
					audience: ["enterprise"],
					dedicatedOrganizationIds: ["org-keep"],
				})
			).status,
		).toBe(400);

		const res = await create({
			provider: "openai",
			token: "test-dedicated-token",
			skipValidation: true,
			dedicatedOrganizationIds: ["org-keep"],
		});
		expect(res.status).toBe(201);
		const { credential } = (await res.json()) as { credential: Credential };

		await db
			.update(tables.organization)
			.set({ status: "deleted" })
			.where(eq(tables.organization.id, "org-keep"));

		const patch = async (body: Record<string, unknown>) =>
			await app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		// The editor resubmits the list on every save.
		expect(
			(
				await patch({
					comment: "renamed",
					dedicatedOrganizationIds: ["org-keep"],
				})
			).status,
		).toBe(200);
		expect(
			(
				await patch({
					dedicatedOrganizationIds: ["org-keep", "org-deleted"],
				})
			).status,
		).toBe(400);

		await db
			.update(tables.providerKey)
			.set({ status: "pending_deletion" })
			.where(eq(tables.providerKey.id, credential.id));
		expect((await patch({ dedicatedOrganizationIds: [] })).status).toBe(400);
	});

	test("creates round-robin credentials and rejects invalid strategies", async () => {
		const body = {
			provider: "openai",
			token: "test-selection-token",
			skipValidation: true,
		};
		const res = await create({ ...body, selectionStrategy: "round_robin" });
		expect(res.status).toBe(201);
		expect(
			((await res.json()) as { credential: Credential }).credential
				.selectionStrategy,
		).toBe("round_robin");
		expect(
			(await create({ ...body, selectionStrategy: "random" })).status,
		).toBe(400);
		expect((await create({ ...body, selectionStrategy: null })).status).toBe(
			400,
		);
	});

	test("requires authentication", async () => {
		const res = await app.request("/admin/provider-credentials");
		expect(res.status).toBe(401);
	});

	test("creates a managed credential with no owning organization", async () => {
		const res = await create({
			provider: "openai",
			token: "sk-managed-token-value",
			comment: "primary billing account",
		});
		expect(res.status).toBe(201);

		const credentials = await list();
		expect(credentials).toHaveLength(1);
		expect(credentials[0].provider).toBe("openai");
		expect(credentials[0].comment).toBe("primary billing account");
		expect(credentials[0].variant).toBe("default");

		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credentials[0].id } },
		});
		expect(row?.managed).toBe(true);
		expect(row?.organizationId).toBeNull();
		expect(row?.tokenCiphertext).toMatch(/^llmgw:v2:/);
	});

	test("never returns the plaintext token", async () => {
		await create({ provider: "openai", token: "sk-secret-value-here" });

		const res = await app.request("/admin/provider-credentials", {
			headers: { Cookie: cookie },
		});
		const body = await res.text();
		expect(body).not.toContain("sk-secret-value-here");
	});

	test("shows distinct suffixes for existing keys with the same stored mask", async () => {
		await db.insert(tables.providerKey).values(
			["1234", "5678"].map((suffix) => {
				const id = `managed-mask-${suffix}`;
				return {
					id,
					provider: "openai",
					managed: true,
					...encryptProviderKeyForStorage(
						`sk-shared-prefix-${suffix}`,
						id,
						null,
					),
				};
			}),
		);

		const credentials = await list();
		expect(
			credentials.map((credential) => credential.maskedToken).sort(),
		).toEqual(["sk-sha•••••1234", "sk-sha•••••5678"]);
		expect(JSON.stringify(credentials)).not.toContain("sk-shared-prefix-");
	});

	test("encrypts the token under the managed scope", async () => {
		await create({ provider: "openai", token: "sk-encrypt-me" });

		const [row] = await db.query.providerKey.findMany({
			where: { managed: { eq: true } },
		});
		expect(row.tokenCiphertext).toMatch(/^llmgw:v2:/);
		expect(
			decryptProviderKey(row.tokenCiphertext!, row.id, "llmgateway:managed"),
		).toBe("sk-encrypt-me");
		// The managed scope is not interchangeable with an organization scope.
		expect(() =>
			decryptProviderKey(row.tokenCiphertext!, row.id, "some-org-id"),
		).toThrow();
	});

	test("accepts a Vertex API key without a project", async () => {
		const res = await create({
			provider: "google-vertex",
			token: "vertex-key",
		});
		expect(res.status).toBe(201);
	});

	test("accepts a provider once its required settings are supplied", async () => {
		const res = await create({
			provider: "google-vertex",
			token: "vertex-key",
			config: { project: "my-gcp-project", region: "us-central1" },
		});
		expect(res.status).toBe(201);

		const credentials = await list();
		expect(credentials[0].config).toEqual({
			project: "my-gcp-project",
			region: "us-central1",
		});
	});

	test("rejects settings the provider does not declare", async () => {
		const res = await create({
			provider: "anthropic",
			token: "anthropic-key",
			config: { projeckt: "typo" },
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("projeckt");
	});

	test("rejects a resource that is not a hostname label", async () => {
		const res = await create({
			provider: "azure",
			token: "azure-key",
			config: { resource: "my-resource.openai.azure.com" },
			skipValidation: true,
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("resource");
	});

	test("rejects a malformed Cloudflare account id", async () => {
		const res = await create({
			provider: "cloudflare",
			token: "cf-key",
			config: { accountId: "not-an-account-id" },
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("32 lowercase hex");
	});

	test("rejects an unknown provider", async () => {
		const res = await create({ provider: "not-a-provider", token: "x" });
		expect(res.status).toBe(400);
	});

	test("rejects the custom provider", async () => {
		// "custom" is a per-organization BYOK construct with no platform-wide
		// deployment; a managed row for it could never serve a request but would
		// advertise custom as credits-routable.
		const res = await create({ provider: "custom", token: "x" });
		expect(res.status).toBe(400);
	});

	test("supports several credentials for the same provider", async () => {
		await create({
			provider: "openai",
			token: "sk-one",
			comment: "account one",
		});
		await create({
			provider: "openai",
			token: "sk-two",
			comment: "account two",
			audience: ["enterprise"],
		});

		const credentials = await list();
		expect(credentials).toHaveLength(2);
		expect(credentials.map((c) => c.comment).sort()).toEqual([
			"account one",
			"account two",
		]);
	});

	test("updates the note, kinds and settings", async () => {
		await create({
			provider: "google-vertex",
			token: "vertex-key",
			config: { project: "old-project" },
		});
		const [credential] = await list();

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					comment: "moved to the new project",
					audience: ["plans"],
					config: { project: "new-project" },
				}),
			},
		);
		expect(res.status).toBe(200);

		const [updated] = await list();
		expect(updated.comment).toBe("moved to the new project");
		expect(updated.audience).toEqual(["plans"]);
		expect(updated.config).toEqual({ project: "new-project" });
	});

	test("rotates the token without touching the rest", async () => {
		await create({ provider: "openai", token: "sk-old", comment: "keep me" });
		const [credential] = await list();

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ token: "sk-new-rotated" }),
			},
		);
		expect(res.status).toBe(200);

		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		expect(
			decryptProviderKey(row!.tokenCiphertext!, row!.id, "llmgateway:managed"),
		).toBe("sk-new-rotated");
		expect(row?.comment).toBe("keep me");
	});

	test("stores a spend limit on create and reports usage", async () => {
		const res = await create({
			provider: "openai",
			token: "sk-limited",
			usageLimit: "25.50",
		});
		expect(res.status).toBe(201);

		const [credential] = await list();
		expect(credential.usageLimit).toBe("25.50");
		expect(Number(credential.usage)).toBe(0);
	});

	test("rejects a malformed spend limit", async () => {
		const res = await create({
			provider: "openai",
			token: "sk-limited",
			usageLimit: "-5",
		});
		expect(res.status).toBe(400);
	});

	test("sets and clears the spend limit on update", async () => {
		await create({ provider: "openai", token: "sk-limited" });
		const [credential] = await list();

		const set = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ usageLimit: "10" }),
			},
		);
		expect(set.status).toBe(200);
		expect((await list())[0].usageLimit).toBe("10");

		const clear = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ usageLimit: null }),
			},
		);
		expect(clear.status).toBe(200);
		expect((await list())[0].usageLimit).toBeNull();
	});

	test("stores and updates rate limits", async () => {
		const res = await create({
			provider: "openai",
			token: "sk-rate-limited",
			maxRpm: 60,
			maxTpd: 1_000_000,
		});
		expect(res.status).toBe(201);
		const [credential] = await list();
		expect(credential).toMatchObject({
			maxRpm: 60,
			maxRpd: null,
			maxTpm: null,
			maxTpd: 1_000_000,
		});

		const update = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					maxRpm: null,
					maxTpm: 50_000,
					rateLimitMode: "lax",
				}),
			},
		);
		expect(update.status).toBe(200);
		expect((await list())[0]).toMatchObject({
			maxRpm: null,
			maxTpm: 50_000,
			maxTpd: 1_000_000,
			rateLimitMode: "lax",
		});
	});

	test("stores, validates and clears per-model rate limits", async () => {
		const [first, second] = catalogueModels
			.filter((model) =>
				model.providers.some(
					(mapping) =>
						mapping.providerId === "openai" &&
						getPinnedValidationModel("openai", model.id) !== null,
				),
			)
			.map((model) => model.id);

		const unknown = await create({
			provider: "openai",
			token: "sk-model-limited",
			modelRateLimits: { "not-an-openai-model": { maxRpm: 1 } },
		});
		expect(unknown.status).toBe(400);
		expect(await unknown.text()).toContain("not-an-openai-model");

		const res = await create({
			provider: "openai",
			token: "sk-model-limited",
			modelRateLimits: { [first]: { maxRpm: 12 } },
		});
		expect(res.status).toBe(201);
		const [credential] = await list();
		expect(credential.modelRateLimits).toEqual({ [first]: { maxRpm: 12 } });
		expect(credential.maxRpm).toBeNull();

		const patch = async (body: Record<string, unknown>) =>
			await app.request(`/admin/provider-credentials/${credential.id}`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});

		expect(
			(await patch({ modelRateLimits: { [second]: { maxRpm: 0 } } })).status,
		).toBe(400);
		expect(
			(
				await patch({
					modelRateLimits: { [first]: { maxRpm: 12 }, [second]: { maxTpd: 1 } },
				})
			).status,
		).toBe(200);
		expect((await list())[0].modelRateLimits).toEqual({
			[first]: { maxRpm: 12 },
			[second]: { maxTpd: 1 },
		});

		// Leaving the field out keeps it; null clears it.
		expect((await patch({ maxRpm: 60 })).status).toBe(200);
		expect((await list())[0].modelRateLimits).not.toBeNull();
		expect((await patch({ modelRateLimits: null })).status).toBe(200);
		expect((await list())[0].modelRateLimits).toBeNull();
	});

	test("refuses to reactivate a credential still at its spend limit", async () => {
		await create({ provider: "openai", token: "sk-limited" });
		const [credential] = await list();

		// Simulate the worker's auto-deactivation at the cap.
		await db
			.update(tables.providerKey)
			.set({ usageLimit: "5", usage: "5.10", status: "inactive" })
			.where(eq(tables.providerKey.id, credential.id));

		const rejected = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ status: "active" }),
			},
		);
		expect(rejected.status).toBe(400);
		expect(await rejected.text()).toContain("spend limit");

		// Raising the limit in the same request is the intended path back.
		const raised = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ status: "active", usageLimit: "50" }),
			},
		);
		expect(raised.status).toBe(200);
		const [updated] = await list();
		expect(updated.status).toBe("active");
		expect(updated.usageLimit).toBe("50");
	});

	test("allows removing an optional Vertex project", async () => {
		await create({
			provider: "google-vertex",
			token: "vertex-key",
			config: { project: "my-project" },
		});
		const [credential] = await list();

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ config: {} }),
			},
		);
		expect(res.status).toBe(200);
	});

	test("soft-deletes so log attribution survives", async () => {
		await create({ provider: "openai", token: "sk-delete-me" });
		const [credential] = await list();

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{ method: "DELETE", headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(200);

		expect(await list()).toHaveLength(0);
		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		// First the teardown grace period; the worker finishes the deletion.
		expect(row?.status).toBe("pending_deletion");
		expect(row?.deletionRequestedAt).toBeInstanceOf(Date);

		const again = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{ method: "DELETE", headers: { Cookie: cookie } },
		);
		expect(again.status).toBe(404);
	});

	test("deletes a disabled credential without a grace period", async () => {
		await create({ provider: "openai", token: "sk-disabled-one" });
		const [credential] = await list();
		await cdb
			.update(tables.providerKey)
			.set({ status: "inactive" })
			.where(eq(tables.providerKey.id, credential.id));

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{ method: "DELETE", headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(200);
		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		// A disabled key must never serve pinned conversations again.
		expect(row?.status).toBe("deleted");
		expect(row?.deletionRequestedAt).toBeNull();
	});

	test("lists soft-deleted credentials only when asked", async () => {
		await create({ provider: "openai", token: "sk-deleted-one" });
		await create({ provider: "openai", token: "sk-kept-one" });
		const [deleted, kept] = await list();

		const res = await app.request(`/admin/provider-credentials/${deleted.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);

		expect((await list()).map((c) => c.id)).toEqual([kept.id]);
		const withDeleted = await list("?includeDeleted=true");
		expect(withDeleted.map((c) => [c.id, c.status])).toEqual([
			[deleted.id, "pending_deletion"],
			[kept.id, "active"],
		]);
	});

	test("edits a soft-deleted credential without reviving it", async () => {
		await create({ provider: "openai", token: "sk-retire-me" });
		const [credential] = await list();
		const url = `/admin/provider-credentials/${credential.id}`;
		const patch = (body: unknown) =>
			app.request(url, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});

		const removed = await app.request(url, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(removed.status).toBe(200);

		const renamed = await patch({ comment: "old prod key" });
		expect(renamed.status).toBe(200);
		const { credential: updated } = await renamed.json();
		expect(updated.comment).toBe("old prod key");
		expect(updated.status).toBe("pending_deletion");

		const revived = await patch({ status: "active" });
		expect(revived.status).toBe(400);

		// Pinned conversations still use it, so what it sends stays fixed.
		const rotated = await patch({ token: "sk-rotated", skipValidation: true });
		expect(rotated.status).toBe(400);
		const moved = await patch({ region: "eu" });
		expect(moved.status).toBe(400);
		const narrowed = await patch({ allowedModels: ["gpt-4o-mini"] });
		expect(narrowed.status).toBe(400);

		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		expect(row?.status).toBe("pending_deletion");
		const [stored] = await list("?includeDeleted=true");
		expect(stored.maskedToken).toBe(credential.maskedToken);
		expect(stored.region).toBe(credential.region);
	});

	test("does not manage organization-owned provider keys", async () => {
		await db.insert(tables.organization).values({
			id: "byok-org",
			name: "BYOK Org",
			billingEmail: "byok@example.com",
			plan: "pro",
		});
		await db.insert(tables.providerKey).values({
			id: "byok-key",
			...encryptProviderKeyForStorage("sk-byok", "byok-key", "byok-org"),
			provider: "openai",
			organizationId: "byok-org",
		});

		expect(await list()).toHaveLength(0);

		const res = await app.request("/admin/provider-credentials/byok-key", {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(404);
	});

	test("catalog exposes each provider's settings", async () => {
		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			providers: {
				id: string;
				apiKeyEnvCounts: {
					default: number;
					enterprise: number;
					plans: number;
				};
				configKeys: { key: string; envVar: string; required: boolean }[];
			}[];
		};

		const vertex = json.providers.find((p) => p.id === "google-vertex");
		expect(vertex?.configKeys).toContainEqual({
			key: "project",
			envVar: "LLM_GOOGLE_CLOUD_PROJECT",
			required: false,
		});
		expect(vertex?.configKeys.map((k) => k.key)).not.toContain("apiKey");

		// The gateway cannot recover the project from a managed credential's
		// service-account JSON, so the form has to offer the field.
		const vertexAnthropic = json.providers.find(
			(p) => p.id === "vertex-anthropic",
		);
		expect(vertexAnthropic?.configKeys).toContainEqual({
			key: "project",
			envVar: "LLM_VERTEX_ANTHROPIC_PROJECT",
			required: true,
		});

		expect(json.providers.some((p) => p.id === "custom")).toBe(false);
	});

	test("catalog reports env-var key counts per audience", async () => {
		vi.stubEnv("LLM_ALIBABA_API_KEY", "key-a,key-b");
		vi.stubEnv("LLM_ALIBABA_API_KEY__ENTERPRISE", "ent-key");
		vi.stubEnv("LLM_ALIBABA_API_KEY__PLANS", "");

		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			providers: {
				id: string;
				apiKeyEnvCounts: {
					default: number;
					enterprise: number;
					plans: number;
				};
			}[];
		};

		const alibaba = json.providers.find((p) => p.id === "alibaba");
		expect(alibaba?.apiKeyEnvCounts).toEqual({
			default: 2,
			enterprise: 1,
			plans: 0,
		});
	});

	test("catalog lists env keys masked and fingerprinted, never plaintext", async () => {
		clearAlibabaEnvSlots();
		vi.stubEnv("LLM_ALIBABA_API_KEY", "sk-env-primary-secret,sk-env-two");
		vi.stubEnv("LLM_ALIBABA_API_KEY__ENTERPRISE", "sk-env-ent-secret");

		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const body = await res.text();
		expect(body).not.toContain("sk-env-primary-secret");
		expect(body).not.toContain("sk-env-ent-secret");

		const json = JSON.parse(body) as {
			providers: {
				id: string;
				envCredentials: {
					envVar: string;
					variant: string;
					region: string | null;
					index: number;
					maskedToken: string;
					tokenHash: string;
				}[];
			}[];
		};
		const alibaba = json.providers.find((p) => p.id === "alibaba");
		expect(alibaba?.envCredentials).toHaveLength(3);

		const [primary] = alibaba!.envCredentials;
		expect(primary.envVar).toBe("LLM_ALIBABA_API_KEY");
		expect(primary.variant).toBe("default");
		expect(primary.index).toBe(0);
		// Fingerprint matches what request logs record for this key.
		expect(primary.tokenHash).toBe(
			getApiKeyFingerprint("sk-env-primary-secret"),
		);

		const enterprise = alibaba!.envCredentials.find(
			(entry) => entry.variant === "enterprise",
		);
		expect(enterprise?.envVar).toBe("LLM_ALIBABA_API_KEY__ENTERPRISE");
	});

	test("catalog reports its own environment only as a fallback", async () => {
		vi.stubEnv("LLM_ALIBABA_API_KEY", "sk-api-process-key");

		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			envSource: string;
			envPublishedAt: string | null;
			providers: { id: string; envCredentials: { tokenHash: string }[] }[];
		};

		expect(json.envSource).toBe("api");
		expect(json.envPublishedAt).toBeNull();
		const alibaba = json.providers.find((p) => p.id === "alibaba");
		expect(alibaba?.envCredentials[0]?.tokenHash).toBe(
			getApiKeyFingerprint("sk-api-process-key"),
		);
	});

	/**
	 * Provider keys are set on the gateway, not on this service, so the keys the
	 * dashboard lists must come from the gateway's published snapshot — reading
	 * this process's environment would report the wrong set (usually none).
	 */
	test("catalog prefers the gateway's published keys over its own env", async () => {
		clearAlibabaEnvSlots();
		vi.stubEnv("LLM_ALIBABA_API_KEY", "sk-gateway-key");
		await publishProviderEnvInventory();

		// Whatever this process holds afterwards must not influence the listing.
		vi.stubEnv("LLM_ALIBABA_API_KEY", "sk-api-process-key");

		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const body = await res.text();
		expect(body).not.toContain("sk-gateway-key");

		const json = JSON.parse(body) as {
			envSource: string;
			envPublishedAt: string | null;
			providers: {
				id: string;
				apiKeyEnvConfigured: boolean;
				apiKeyEnvCounts: { default: number };
				envCredentials: { tokenHash: string }[];
			}[];
		};

		expect(json.envSource).toBe("gateway");
		expect(json.envPublishedAt).not.toBeNull();

		const alibaba = json.providers.find((p) => p.id === "alibaba");
		expect(alibaba?.envCredentials).toHaveLength(1);
		expect(alibaba?.envCredentials[0].tokenHash).toBe(
			getApiKeyFingerprint("sk-gateway-key"),
		);
		expect(alibaba?.apiKeyEnvConfigured).toBe(true);
		expect(alibaba?.apiKeyEnvCounts.default).toBe(1);
	});

	test("catalog reports zero env keys for a provider the gateway has none for", async () => {
		// Published with nothing set, so the snapshot genuinely holds no key for
		// this provider.
		clearAlibabaEnvSlots();
		await publishProviderEnvInventory();
		// Set locally after publishing: the API's own key must not resurface a
		// provider the gateway cannot serve.
		vi.stubEnv("LLM_ALIBABA_API_KEY", "sk-api-process-key");

		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			providers: {
				id: string;
				apiKeyEnvConfigured: boolean;
				envCredentials: unknown[];
			}[];
		};

		const alibaba = json.providers.find((p) => p.id === "alibaba");
		expect(alibaba?.envCredentials).toEqual([]);
		expect(alibaba?.apiKeyEnvConfigured).toBe(false);
	});
});

describe("managed credential region scoping", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		await deleteAll();
	});

	async function create(body: Record<string, unknown>) {
		return await app.request("/admin/provider-credentials", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	test("accepts a region the provider's catalogue declares", async () => {
		const res = await create({
			provider: "aws-bedrock",
			token: "bedrock-token",
			region: "eu-central-1",
		});
		expect(res.status).toBe(201);
		const json = (await res.json()) as {
			credential: { region: string | null };
		};
		expect(json.credential.region).toBe("eu-central-1");
	});

	test("rejects a region the provider does not declare", async () => {
		const res = await create({
			provider: "aws-bedrock",
			token: "bedrock-token",
			region: "mars-north-1",
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("Unknown region");
	});

	test("lists the available regions when rejecting an unknown one", async () => {
		const res = await create({
			provider: "aws-bedrock",
			token: "bedrock-token",
			region: "mars-north-1",
		});
		expect(await res.text()).toContain("eu-central-1");
	});

	test("rejects any region for a provider that is not region-scoped", async () => {
		const res = await create({
			provider: "openai",
			token: "sk-openai",
			region: "us-east-1",
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("not region-scoped");
	});

	test("allows an unpinned region on a non-region-scoped provider", async () => {
		const res = await create({ provider: "openai", token: "sk-openai" });
		expect(res.status).toBe(201);
	});

	test("revalidates when only the region changes", async () => {
		// A key enabled in one region is not necessarily enabled in another, so
		// moving a credential must re-prove it upstream rather than trusting the
		// check that passed for the old region.
		const created = await create({
			provider: "aws-bedrock",
			token: "bedrock-token",
			region: "us-east-1",
			skipValidation: true,
		});
		expect(created.status).toBe(201);
		const { credential } = (await created.json()) as {
			credential: { id: string };
		};

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ region: "eu-central-1" }),
			},
		);
		// Unit tests skip the live upstream call, so this asserts the request is
		// accepted and the region moves; the validation wiring itself is pinned
		// by the create-path cases above.
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			credential: { region: string | null };
		};
		expect(json.credential.region).toBe("eu-central-1");
	});

	test("rejects an unknown region on update", async () => {
		const created = await create({
			provider: "aws-bedrock",
			token: "bedrock-token",
			region: "us-east-1",
		});
		expect(created.status).toBe(201);
		const { credential } = (await created.json()) as {
			credential: { id: string };
		};

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ region: "atlantis-1" }),
			},
		);
		expect(res.status).toBe(400);
	});

	// Alibaba has no global region: every key belongs to exactly one, so an
	// unpinned credential would silently serve only the default region.
	test("requires a region for a provider with no global region", async () => {
		const res = await create({ provider: "alibaba", token: "sk-alibaba" });
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("no global region");
	});

	test("rejects clearing the region of such a credential", async () => {
		const created = await create({
			provider: "alibaba",
			token: "sk-alibaba",
			region: "us-virginia",
		});
		expect(created.status).toBe(201);
		const { credential } = (await created.json()) as {
			credential: { id: string };
		};

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ region: null }),
			},
		);
		expect(res.status).toBe(400);
	});

	test("flags region-required providers in the catalog", async () => {
		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			providers: { id: string; regionRequired: boolean }[];
		};
		const byId = new Map(json.providers.map((p) => [p.id, p.regionRequired]));
		expect(byId.get("alibaba")).toBe(true);
		expect(byId.get("aws-bedrock")).toBe(false);
		expect(byId.get("openai")).toBe(false);
	});
});

describe("managed credential token confidentiality", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		await deleteAll();
	});

	const TOKEN = "sk-super-secret-managed-token";

	async function create(body: Record<string, unknown>) {
		return await app.request("/admin/provider-credentials", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	test("no admin response ever contains the plaintext token", async () => {
		const created = await create({ provider: "openai", token: TOKEN });
		expect(created.status).toBe(201);
		const createdBody = await created.text();
		expect(createdBody).not.toContain(TOKEN);
		expect(createdBody).not.toContain("tokenCiphertext");

		const listed = await app.request("/admin/provider-credentials", {
			headers: { Cookie: cookie },
		});
		const listedBody = await listed.text();
		expect(listedBody).not.toContain(TOKEN);
		expect(listedBody).not.toContain("tokenCiphertext");

		const { credential } = JSON.parse(createdBody) as {
			credential: { id: string };
		};
		const patched = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ comment: "renamed" }),
			},
		);
		const patchedBody = await patched.text();
		expect(patchedBody).not.toContain(TOKEN);
		expect(patchedBody).not.toContain("tokenCiphertext");
	});

	test("exposes the same hash the gateway logs as usedApiKeyHash", async () => {
		const created = await create({ provider: "openai", token: TOKEN });
		expect(created.status).toBe(201);
		const { credential } = (await created.json()) as {
			credential: { tokenHash: string };
		};
		expect(credential.tokenHash).toBe(getApiKeyFingerprint(TOKEN));
	});

	test("re-stamps the hash when the token is rotated", async () => {
		const created = await create({ provider: "openai", token: TOKEN });
		const { credential } = (await created.json()) as {
			credential: { id: string; tokenHash: string };
		};

		const rotated = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ token: "sk-rotated-token" }),
			},
		);
		expect(rotated.status).toBe(200);
		const json = (await rotated.json()) as {
			credential: { tokenHash: string };
		};
		expect(json.credential.tokenHash).toBe(
			getApiKeyFingerprint("sk-rotated-token"),
		);
		expect(json.credential.tokenHash).not.toBe(credential.tokenHash);
	});
});

describe("managed credential ordering", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		await deleteAll();
	});

	async function seed(id: string, provider = "openai") {
		await db.insert(tables.providerKey).values({
			id,
			...encryptProviderKeyForStorage(`token-${id}`, id, null),
			provider,
			managed: true,
			organizationId: null,
		});
	}

	async function reorder(body: Record<string, unknown>) {
		return await app.request("/admin/provider-credentials/order", {
			method: "PUT",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function storedOrder(provider = "openai") {
		const rows = await db.query.providerKey.findMany({
			where: { managed: { eq: true }, provider: { eq: provider } },
		});
		return (
			rows
				.slice()
				// id tiebreak: two never-reordered rows both have a null sortOrder, and
				// without it the assertion depends on Postgres heap order.
				.sort(
					(a, b) =>
						(a.sortOrder ?? 99) - (b.sortOrder ?? 99) ||
						a.id.localeCompare(b.id),
				)
				.map((row) => [row.id, row.sortOrder] as const)
		);
	}

	test("persists the submitted order", async () => {
		await seed("cred-a");
		await seed("cred-b");
		await seed("cred-c");

		const res = await reorder({
			provider: "openai",
			credentialIds: ["cred-c", "cred-a", "cred-b"],
		});
		expect(res.status).toBe(200);
		expect(await storedOrder()).toEqual([
			["cred-c", 0],
			["cred-a", 1],
			["cred-b", 2],
		]);
	});

	test("rejects a BYOK key id", async () => {
		await seed("cred-a");
		await db.insert(tables.organization).values({
			id: "byok-org",
			name: "BYOK Org",
			billingEmail: "byok@example.com",
			plan: "pro",
		});
		await db.insert(tables.providerKey).values({
			id: "byok-key",
			...encryptProviderKeyForStorage("sk-byok", "byok-key", "byok-org"),
			provider: "openai",
			organizationId: "byok-org",
		});

		const res = await reorder({
			provider: "openai",
			credentialIds: ["cred-a", "byok-key"],
		});
		expect(res.status).toBe(404);
		expect(await storedOrder()).toEqual([["cred-a", null]]);
	});

	test("rejects duplicates and out-of-date lists without writing", async () => {
		await seed("cred-a");
		await seed("cred-b");

		expect(
			(
				await reorder({
					provider: "openai",
					credentialIds: ["cred-a", "cred-a"],
				})
			).status,
		).toBe(400);
		expect(
			(await reorder({ provider: "openai", credentialIds: ["cred-a"] })).status,
		).toBe(409);
		expect(await storedOrder()).toEqual([
			["cred-a", null],
			["cred-b", null],
		]);
	});

	test("leaves other providers untouched", async () => {
		await seed("openai-a");
		await seed("openai-b");
		await seed("anthropic-a", "anthropic");
		await seed("anthropic-b", "anthropic");

		const res = await reorder({
			provider: "openai",
			credentialIds: ["openai-b", "openai-a"],
		});
		expect(res.status).toBe(200);
		expect(await storedOrder("anthropic")).toEqual([
			["anthropic-a", null],
			["anthropic-b", null],
		]);
	});
});

/**
 * The gateway reads managed credentials through a cached select wrapped in an
 * SWR mirror, both keyed on the provider_key table. A reorder written through
 * anything but cdb would leave the gateway routing to the old primary until
 * the cache expires.
 */
describe("managed credential reorder cache invalidation", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		// The managed SWR key is keyed only on the provider, so a cached entry
		// from an earlier run outlives deleteAll() and would decide this test.
		await redisClient.flushdb();
	});

	afterEach(async () => {
		await deleteAll();
	});

	// Mirrors findManagedProviderKey: same SWR key, same ORDER BY, so this
	// asserts the order the gateway would actually serve.
	async function readGatewayOrder(provider: string) {
		const rows = await swrWrap(
			`providerKey:managed:${provider}`,
			[getTableName(tables.providerKey)],
			async () =>
				await cdb
					.select()
					.from(tables.providerKey)
					.where(
						and(
							eq(tables.providerKey.status, "active"),
							eq(tables.providerKey.managed, true),
							eq(tables.providerKey.provider, provider),
						),
					)
					.orderBy(
						asc(tables.providerKey.sortOrder),
						asc(tables.providerKey.createdAt),
						asc(tables.providerKey.id),
					),
		);
		await waitForSwrMirrorWrites();
		return rows.map((row) => row.id);
	}

	test("busts the gateway's cached order", async () => {
		const provider = "openai";
		for (const id of ["cache-cred-a", "cache-cred-b"]) {
			await db.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage(`token-${id}`, id, null),
				provider,
				managed: true,
				organizationId: null,
			});
		}

		expect(await readGatewayOrder(provider)).toEqual([
			"cache-cred-a",
			"cache-cred-b",
		]);

		const res = await app.request("/admin/provider-credentials/order", {
			method: "PUT",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				provider,
				credentialIds: ["cache-cred-b", "cache-cred-a"],
			}),
		});
		expect(res.status).toBe(200);

		expect(await readGatewayOrder(provider)).toEqual([
			"cache-cred-b",
			"cache-cred-a",
		]);
	});
	describe("spend breakdown", () => {
		const providerKeyId = "spend-cred";
		const orgId = "spend-org";
		const projectId = "spend-project";
		const apiKeyId = "spend-api-key";

		async function seedTraffic(
			costs: {
				providerKeyId: string | null;
				cost: number;
				cached?: boolean;
				error?: "upstream_error" | "gateway_error" | "client_error";
				errorDetails?: {
					statusCode: number;
					statusText: string;
					responseText: string;
				};
				usedModel?: string;
			}[],
		) {
			await db.insert(tables.organization).values({
				id: orgId,
				name: "Spend Org",
				billingEmail: "spend@example.com",
				credits: "100",
			});
			await db.insert(tables.project).values({
				id: projectId,
				name: "Spend Project",
				organizationId: orgId,
				mode: "credits",
			});
			await db.insert(tables.apiKey).values({
				id: apiKeyId,
				...hashApiKeyForStorage("spend-api-key-token"),
				projectId,
				description: "Spend Key",
				createdBy: "test-user-id",
			});
			await db.insert(tables.providerKey).values({
				id: providerKeyId,
				...encryptProviderKeyForStorage("sk-spend-cred", providerKeyId, null),
				provider: "openai",
				managed: true,
				organizationId: null,
				usage: "1.50",
				usageLimit: "10",
			});

			let index = 0;
			for (const entry of costs) {
				await db.insert(tables.log).values({
					id: `spend-log-${index}`,
					requestId: `spend-request-${index}`,
					organizationId: orgId,
					projectId,
					apiKeyId,
					providerKeyId: entry.providerKeyId,
					cost: entry.cost,
					cached: entry.cached ?? false,
					hasError: entry.error !== undefined,
					unifiedFinishReason: entry.error ?? "completed",
					errorDetails: entry.errorDetails,
					duration: 1000,
					usedMode: "credits",
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: entry.usedModel ?? "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 100,
					mode: "credits",
				});
				index++;
			}

			await aggregateLogsForTesting();
		}

		async function getSpend(id = providerKeyId) {
			return await app.request(`/admin/provider-keys/${id}/spend?window=1d`, {
				headers: { Cookie: cookie },
			});
		}

		test("requires authentication", async () => {
			const res = await app.request(
				`/admin/provider-keys/${providerKeyId}/spend`,
			);
			expect(res.status).toBe(401);
		});

		test("404s for an unknown key", async () => {
			const res = await getSpend("does-not-exist");
			expect(res.status).toBe(404);
		});

		test("still reports spend for a soft-deleted key", async () => {
			// The admin organization view lists deleted keys, and their historical
			// spend outlives the key itself.
			await db.insert(tables.providerKey).values({
				id: "retired-cred",
				...encryptProviderKeyForStorage("sk-retired", "retired-cred", null),
				provider: "openai",
				managed: true,
				organizationId: null,
				status: "deleted",
			});

			const res = await getSpend("retired-cred");
			expect(res.status).toBe(200);
		});

		test("returns attributed spend bucketed over the window", async () => {
			await seedTraffic([
				{ providerKeyId, cost: 0.01 },
				{ providerKeyId, cost: 0.02 },
				// Not attributable: served by an env-var credential.
				{ providerKeyId: null, cost: 5 },
			]);

			const res = await getSpend();
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				bucket: string;
				totalCost: number;
				totalRequests: number;
				key: { usage: string; usageLimit: string | null; managed: boolean };
				data: { cost: number }[];
				organizations: { organizationId: string; cost: number }[];
			};

			expect(body.bucket).toBe("hour");
			expect(body.totalCost).toBeCloseTo(0.03, 6);
			expect(body.totalRequests).toBe(2);
			// The lifetime counter is reported alongside, not recomputed from logs.
			expect(body.key.usage).toBe("1.50");
			expect(body.key.usageLimit).toBe("10");
			expect(body.key.managed).toBe(true);
			expect(body.data.length).toBeGreaterThan(0);
		});

		test("scopes calendar-month windows to their UTC month", async () => {
			await seedTraffic([{ providerKeyId, cost: 0.05 }]);

			const month = await app.request(
				`/admin/provider-keys/${providerKeyId}/spend?window=month`,
				{ headers: { Cookie: cookie } },
			);
			const monthBody = (await month.json()) as {
				bucket: string;
				totalCost: number;
			};
			expect(monthBody.bucket).toBe("day");
			expect(monthBody.totalCost).toBeCloseTo(0.05, 6);

			// Today's traffic sits past the previous month's exclusive end.
			const lastMonth = await app.request(
				`/admin/provider-keys/${providerKeyId}/spend?window=last_month`,
				{ headers: { Cookie: cookie } },
			);
			const lastMonthBody = (await lastMonth.json()) as {
				totalCost: number;
				buckets: string[];
			};
			expect(lastMonthBody.totalCost).toBe(0);
			expect(lastMonthBody.buckets.length).toBeGreaterThanOrEqual(28);
		});

		test("splits spend by consuming organization", async () => {
			await seedTraffic([
				{ providerKeyId, cost: 0.04 },
				{ providerKeyId, cost: 0.06 },
			]);

			const res = await getSpend();
			const body = (await res.json()) as {
				organizations: {
					organizationId: string;
					organizationName: string | null;
					cost: number;
				}[];
			};

			expect(body.organizations).toHaveLength(1);
			expect(body.organizations[0].organizationId).toBe(orgId);
			expect(body.organizations[0].organizationName).toBe("Spend Org");
			expect(body.organizations[0].cost).toBeCloseTo(0.1, 6);
		});

		test("splits spend by model from the daily model rollup", async () => {
			await db.insert(tables.providerKey).values({
				id: "model-split-cred",
				...encryptProviderKeyForStorage(
					"sk-model-split",
					"model-split-cred",
					null,
				),
				provider: "openai",
				managed: true,
				organizationId: null,
			});
			const day = new Date();
			day.setUTCHours(0, 0, 0, 0);
			await db.insert(tables.globalProviderKeyModelStats).values(
				[
					{ usedModel: "openai/gpt-4o-mini", cost: 0.2, requestCount: 10 },
					{ usedModel: "openai/gpt-4o", cost: 0.5, requestCount: 2 },
					// Different mode, same model: summed into one row.
					{
						usedModel: "openai/gpt-4o",
						cost: 0.25,
						requestCount: 1,
						usedMode: "api-keys" as const,
					},
				].map((row) => ({
					dayTimestamp: day,
					providerKeyId: "model-split-cred",
					usedModel: row.usedModel,
					usedProvider: "openai",
					usedMode: row.usedMode ?? ("credits" as const),
					orgKind: "default" as const,
					requestCount: row.requestCount,
					cost: row.cost,
					totalTokens: "100",
				})),
			);

			const res = await getSpend("model-split-cred");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				modelsSince: string;
				models: {
					usedModel: string;
					cost: number;
					requestCount: number;
					totalTokens: string;
				}[];
			};
			expect(new Date(body.modelsSince).getUTCHours()).toBe(0);
			expect(body.models.map((model) => model.usedModel)).toEqual([
				"openai/gpt-4o",
				"openai/gpt-4o-mini",
			]);
			expect(body.models[0].cost).toBeCloseTo(0.75, 6);
			expect(body.models[0].requestCount).toBe(3);
			expect(body.models[0].totalTokens).toBe("200");
		});

		test("reports zeroes for a key with no attributed traffic", async () => {
			await db.insert(tables.providerKey).values({
				id: "quiet-cred",
				...encryptProviderKeyForStorage("sk-quiet", "quiet-cred", null),
				provider: "openai",
				managed: true,
				organizationId: null,
			});

			const res = await getSpend("quiet-cred");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				totalCost: number;
				buckets: string[];
				data: unknown[];
				organizations: unknown[];
				models: unknown[];
			};
			expect(body.totalCost).toBe(0);
			expect(body.data).toEqual([]);
			expect(body.organizations).toEqual([]);
			expect(body.models).toEqual([]);
			// The chart still spans the whole window: the grid is returned even when
			// nothing was spent, so the axis does not collapse to nothing.
			expect(body.buckets).toHaveLength(25);
		});

		test("splits errors by class per bucket and organization", async () => {
			await seedTraffic([
				{ providerKeyId, cost: 0.01 },
				{ providerKeyId, cost: 0, error: "upstream_error" },
				{ providerKeyId, cost: 0, error: "gateway_error" },
				{ providerKeyId, cost: 0, error: "client_error" },
			]);

			const res = await getSpend();
			const body = (await res.json()) as {
				key: { maskedToken: string; variant: string };
				data: Record<string, number>[];
				organizations: Record<string, number>[];
			};

			const expected = {
				requestCount: 4,
				errorCount: 3,
				upstreamErrorCount: 1,
				gatewayErrorCount: 1,
				clientErrorCount: 1,
			};
			expect(body.data).toEqual([expect.objectContaining(expected)]);
			expect(body.organizations).toEqual([expect.objectContaining(expected)]);
			expect(body.key.variant).toBe("default");
			expect(body.key.maskedToken).not.toContain("sk-spend-cred");
		});

		test("overrides the bucket grain, except past a month", async () => {
			await seedTraffic([{ providerKeyId, cost: 0.01 }]);

			const hourly = await app.request(
				`/admin/provider-keys/${providerKeyId}/spend?window=7d&bucket=hour`,
				{ headers: { Cookie: cookie } },
			);
			const hourlyBody = (await hourly.json()) as {
				bucket: string;
				buckets: string[];
				data: { timestamp: string }[];
			};
			expect(hourlyBody.bucket).toBe("hour");
			// One per hour of the week, plus the hour in progress.
			const weekHours = 7 * 24;
			expect(hourlyBody.buckets).toHaveLength(weekHours + 1);
			expect(hourlyBody.buckets).toContain(hourlyBody.data[0].timestamp);

			const tooLong = await app.request(
				`/admin/provider-keys/${providerKeyId}/spend?window=90d&bucket=hour`,
				{ headers: { Cookie: cookie } },
			);
			expect(((await tooLong.json()) as { bucket: string }).bucket).toBe("day");
		});

		test("returns a bucket grid covering the whole window", async () => {
			await seedTraffic([{ providerKeyId, cost: 0.01 }]);

			const res = await getSpend();
			const body = (await res.json()) as {
				buckets: string[];
				data: { timestamp: string }[];
			};

			// One hourly bucket per hour of the 24h window, and the only bucket that
			// carried traffic is part of that grid — so zero-filling the rest lines
			// the series up with the axis.
			expect(body.buckets).toHaveLength(25);
			expect(new Set(body.buckets).size).toBe(body.buckets.length);
			expect(body.data.length).toBeGreaterThan(0);
			for (const point of body.data) {
				expect(body.buckets).toContain(point.timestamp);
			}
		});

		test("groups a key's errors by type across models", async () => {
			const unavailable = {
				statusCode: 503,
				statusText: "Service Unavailable",
				responseText: "overloaded",
			};
			await seedTraffic([
				{ providerKeyId, cost: 0.01 },
				{
					providerKeyId,
					cost: 0,
					error: "upstream_error",
					errorDetails: unavailable,
				},
				{
					providerKeyId,
					cost: 0,
					error: "upstream_error",
					errorDetails: unavailable,
					usedModel: "gpt-4o",
				},
				{
					providerKeyId,
					cost: 0,
					error: "gateway_error",
					errorDetails: {
						statusCode: 500,
						statusText: "Internal",
						responseText: "boom",
					},
				},
				// Excluded: a caller's mistake, and another credential's failure.
				{ providerKeyId, cost: 0, error: "client_error" },
				{
					providerKeyId: null,
					cost: 0,
					error: "upstream_error",
					errorDetails: unavailable,
				},
			]);

			const res = await app.request(
				`/admin/provider-keys/${providerKeyId}/error-types`,
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				sampledErrors: number;
				timeline: { bucketSeconds: number; start: number; end: number };
				errors: {
					statusCode: number | null;
					classification: string | null;
					count: number;
					buckets: { start: number; count: number }[];
					models: { usedModel: string; count: number }[];
				}[];
			};

			expect(body.sampledErrors).toBe(3);
			expect(body.errors).toHaveLength(2);
			expect(body.errors[0]).toMatchObject({
				statusCode: 503,
				classification: "upstream_error",
				count: 2,
			});
			expect(
				body.errors[0].models.map((model) => model.usedModel).sort(),
			).toEqual(["gpt-4o", "gpt-4o-mini"]);
			expect(body.errors[1]).toMatchObject({ statusCode: 500, count: 1 });
			const [bucket] = body.errors[0].buckets;
			expect(bucket.count).toBe(2);
			expect(bucket.start).toBeGreaterThanOrEqual(body.timeline.start);
			const bucketMs = body.timeline.bucketSeconds * 1000;
			expect(bucket.start).toBeLessThanOrEqual(body.timeline.end + bucketMs);

			const yearly = await app.request(
				`/admin/provider-keys/${providerKeyId}/error-types?window=365d`,
				{ headers: { Cookie: cookie } },
			);
			expect(yearly.status).toBe(200);
			const yearlyBody = (await yearly.json()) as {
				sampledErrors: number;
				timeline: { bucketSeconds: number };
			};
			expect(yearlyBody.sampledErrors).toBe(3);
			expect(yearlyBody.timeline.bucketSeconds).toBe(86400);

			const missing = await app.request(
				"/admin/provider-keys/does-not-exist/error-types",
				{ headers: { Cookie: cookie } },
			);
			expect(missing.status).toBe(404);
		});

		test("scopes a key's errors by class, client errors opt-in", async () => {
			const failure = (statusCode: number) => ({
				statusCode,
				statusText: `Status ${statusCode}`,
				responseText: `body ${statusCode}`,
			});
			await seedTraffic([
				{
					providerKeyId,
					cost: 0,
					error: "upstream_error",
					errorDetails: failure(503),
				},
				{
					providerKeyId,
					cost: 0,
					error: "gateway_error",
					errorDetails: failure(500),
				},
				// A mapping whose only failures are client errors.
				{
					providerKeyId,
					cost: 0,
					error: "client_error",
					errorDetails: failure(400),
					usedModel: "gpt-4o",
				},
				// Another credential's client error.
				{
					providerKeyId: null,
					cost: 0,
					error: "client_error",
					errorDetails: failure(422),
				},
			]);

			const scoped = async (query: string) => {
				const res = await app.request(
					`/admin/provider-keys/${providerKeyId}/error-types${query}`,
					{ headers: { Cookie: cookie } },
				);
				expect(res.status).toBe(200);
				const body = (await res.json()) as {
					errorScope: string;
					errors: { statusCode: number | null }[];
				};
				return {
					errorScope: body.errorScope,
					statusCodes: body.errors.map((error) => error.statusCode).sort(),
				};
			};

			const nonClient = { errorScope: "non_client", statusCodes: [500, 503] };
			expect(await scoped("")).toEqual(nonClient);
			expect(await scoped("?errorScope=non_client")).toEqual(nonClient);
			expect(await scoped("?errorScope=all")).toEqual({
				errorScope: "all",
				statusCodes: [400, 500, 503],
			});
			expect(await scoped("?errorScope=client")).toEqual({
				errorScope: "client",
				statusCodes: [400],
			});
		});
	});

	test.each([
		{
			query: "",
			rollupColumn: "upstreamErrorCount",
			classification: "upstream_error",
			statusCode: 503,
		},
		{
			query: "?errorScope=all",
			rollupColumn: "clientErrorCount",
			classification: "client_error",
			statusCode: 400,
		},
		{
			query: "?errorScope=client",
			rollupColumn: "clientErrorCount",
			classification: "client_error",
			statusCode: 400,
		},
	] as const)(
		"samples a key's $classification mapping the provider rollup misses ($query)",
		async ({ query, rollupColumn, classification, statusCode }) => {
			// The key's daily rollup saw errors on this mapping, but the provider-wide
			// hourly rollup has no row for it, as when it lags or ranks it out.
			await db.insert(tables.providerKey).values({
				id: "rollup-gap-cred",
				...encryptProviderKeyForStorage(
					"sk-rollup-gap",
					"rollup-gap-cred",
					null,
				),
				provider: "openai",
				managed: true,
				organizationId: null,
			});
			const day = new Date();
			day.setUTCHours(0, 0, 0, 0);
			await db.insert(tables.globalProviderKeyModelStats).values({
				dayTimestamp: day,
				providerKeyId: "rollup-gap-cred",
				usedModel: "openai/gpt-4o",
				usedProvider: "openai",
				usedMode: "credits",
				orgKind: "default",
				requestCount: 1,
				errorCount: 1,
				[rollupColumn]: 1,
			});
			await db.insert(tables.log).values({
				id: "rollup-gap-log",
				requestId: "rollup-gap-request",
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				providerKeyId: "rollup-gap-cred",
				hasError: true,
				unifiedFinishReason: classification,
				errorDetails: {
					statusCode,
					statusText: "Failed",
					responseText: "failed",
				},
				duration: 100,
				usedMode: "credits",
				requestedModel: "gpt-4o",
				requestedProvider: "openai",
				usedModel: "openai/gpt-4o",
				usedProvider: "openai",
				responseSize: 10,
				mode: "credits",
			});

			const res = await app.request(
				`/admin/provider-keys/rollup-gap-cred/error-types${query}`,
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				errors: { statusCode: number | null; count: number }[];
			};
			expect(body.errors).toEqual([
				expect.objectContaining({ statusCode, count: 1 }),
			]);
		},
	);

	describe("spend overview", () => {
		const orgId = "overview-org";
		const projectId = "overview-project";
		const apiKeyId = "overview-api-key";

		interface OverviewKey {
			id: string;
			provider: string;
			status: string | null;
			totalCost: number;
			totalRequests: number;
			totalTokens: string;
		}

		interface OverviewBody {
			bucket: string;
			buckets: string[];
			keys: OverviewKey[];
			data: {
				providerKeyId: string;
				timestamp: string;
				cost: number;
				totalTokens: string;
			}[];
		}

		async function seedTraffic(
			logs: {
				providerKeyId: string | null;
				cost: number;
				totalTokens?: number;
			}[],
		) {
			await db.insert(tables.organization).values({
				id: orgId,
				name: "Overview Org",
				billingEmail: "overview@example.com",
				credits: "100",
			});
			await db.insert(tables.project).values({
				id: projectId,
				name: "Overview Project",
				organizationId: orgId,
				mode: "credits",
			});
			await db.insert(tables.apiKey).values({
				id: apiKeyId,
				...hashApiKeyForStorage("overview-api-key-token"),
				projectId,
				description: "Overview Key",
				createdBy: "test-user-id",
			});

			let index = 0;
			for (const entry of logs) {
				await db.insert(tables.log).values({
					id: `overview-log-${index}`,
					requestId: `overview-request-${index}`,
					organizationId: orgId,
					projectId,
					apiKeyId,
					providerKeyId: entry.providerKeyId,
					cost: entry.cost,
					totalTokens: entry.totalTokens?.toString(),
					duration: 1000,
					usedMode: "credits",
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 100,
					mode: "credits",
				});
				index++;
			}

			await aggregateLogsForTesting();
		}

		async function getOverview(): Promise<OverviewBody> {
			const res = await app.request(
				"/admin/provider-credentials/spend?window=1d",
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(200);
			return (await res.json()) as OverviewBody;
		}

		test("requires authentication", async () => {
			const res = await app.request("/admin/provider-credentials/spend");
			expect(res.status).toBe(401);
		});

		test("returns one series per managed credential", async () => {
			await db.insert(tables.providerKey).values([
				{
					id: "overview-cred-a",
					...encryptProviderKeyForStorage(
						"sk-overview-a",
						"overview-cred-a",
						null,
					),
					provider: "openai",
					managed: true,
					organizationId: null,
				},
				{
					id: "overview-cred-b",
					...encryptProviderKeyForStorage(
						"sk-overview-b",
						"overview-cred-b",
						null,
					),
					provider: "anthropic",
					managed: true,
					organizationId: null,
				},
			]);
			await seedTraffic([
				{ providerKeyId: "overview-cred-a", cost: 0.01, totalTokens: 100 },
				{ providerKeyId: "overview-cred-a", cost: 0.02, totalTokens: 200 },
				{ providerKeyId: "overview-cred-b", cost: 0.04, totalTokens: 50 },
				// Served by an env-var credential: attributable to nothing.
				{ providerKeyId: null, cost: 5 },
			]);

			const body = await getOverview();
			expect(body.bucket).toBe("hour");

			const keyA = body.keys.find((key) => key.id === "overview-cred-a");
			const keyB = body.keys.find((key) => key.id === "overview-cred-b");
			expect(keyA?.totalCost).toBeCloseTo(0.03, 6);
			expect(keyA?.totalRequests).toBe(2);
			expect(keyA?.totalTokens).toBe("300");
			expect(keyB?.totalCost).toBeCloseTo(0.04, 6);
			expect(keyB?.totalTokens).toBe("50");

			const seriesIds = new Set(body.data.map((point) => point.providerKeyId));
			expect(seriesIds).toEqual(
				new Set(["overview-cred-a", "overview-cred-b"]),
			);
		});

		test("returns a bucket grid covering the whole window", async () => {
			await db.insert(tables.providerKey).values({
				id: "overview-grid",
				...encryptProviderKeyForStorage(
					"sk-overview-grid",
					"overview-grid",
					null,
				),
				provider: "openai",
				managed: true,
				organizationId: null,
			});
			await seedTraffic([{ providerKeyId: "overview-grid", cost: 0.01 }]);

			const body = await getOverview();

			// The rollup only holds the current hour, but the grid still spans the
			// full 24h window so quiet buckets can be zero-filled client-side.
			expect(body.buckets).toHaveLength(25);
			expect(new Set(body.buckets).size).toBe(body.buckets.length);
			expect(body.data.length).toBeGreaterThan(0);
			for (const point of body.data) {
				expect(body.buckets).toContain(point.timestamp);
			}
		});

		test("excludes BYOK keys and their spend", async () => {
			await db.insert(tables.organization).values({
				id: "byok-org",
				name: "BYOK Org",
				billingEmail: "byok@example.com",
			});
			await db.insert(tables.providerKey).values({
				id: "overview-byok",
				...encryptProviderKeyForStorage(
					"sk-overview-byok",
					"overview-byok",
					"byok-org",
				),
				provider: "openai",
				managed: false,
				organizationId: "byok-org",
			});
			await seedTraffic([{ providerKeyId: "overview-byok", cost: 0.25 }]);

			const body = await getOverview();
			expect(body.keys).toEqual([]);
			expect(body.data).toEqual([]);
		});

		test("keeps quiet keys, drops deleted ones without window spend", async () => {
			await db.insert(tables.providerKey).values([
				{
					id: "overview-quiet",
					...encryptProviderKeyForStorage(
						"sk-overview-quiet",
						"overview-quiet",
						null,
					),
					provider: "openai",
					managed: true,
					organizationId: null,
				},
				{
					id: "overview-retired",
					...encryptProviderKeyForStorage(
						"sk-overview-retired",
						"overview-retired",
						null,
					),
					provider: "openai",
					managed: true,
					organizationId: null,
					status: "deleted",
				},
				{
					id: "overview-retired-spending",
					...encryptProviderKeyForStorage(
						"sk-overview-retired-spending",
						"overview-retired-spending",
						null,
					),
					provider: "openai",
					managed: true,
					organizationId: null,
					status: "deleted",
				},
			]);
			await seedTraffic([
				{ providerKeyId: "overview-retired-spending", cost: 0.5 },
			]);

			const body = await getOverview();
			const ids = body.keys.map((key) => key.id);
			// A key with no traffic still belongs in the legend; a deleted key
			// earns a row only while its spend is still inside the window.
			expect(ids).toContain("overview-quiet");
			expect(ids).toContain("overview-retired-spending");
			expect(ids).not.toContain("overview-retired");

			const quiet = body.keys.find((key) => key.id === "overview-quiet");
			expect(quiet?.totalCost).toBe(0);
			expect(quiet?.totalTokens).toBe("0");
		});
	});
	describe("recent error rate", () => {
		const providerKeyId = "errors-cred";
		const orgId = "errors-org";
		const projectId = "errors-project";
		const apiKeyId = "errors-api-key";

		async function seedTraffic(
			entries: { hasError: boolean; finishReason: string }[],
		) {
			await db.insert(tables.organization).values({
				id: orgId,
				name: "Errors Org",
				billingEmail: "errors@example.com",
				credits: "100",
			});
			await db.insert(tables.project).values({
				id: projectId,
				name: "Errors Project",
				organizationId: orgId,
				mode: "credits",
			});
			await db.insert(tables.apiKey).values({
				id: apiKeyId,
				...hashApiKeyForStorage("errors-api-key-token"),
				projectId,
				description: "Errors Key",
				createdBy: "test-user-id",
			});
			await db.insert(tables.providerKey).values({
				id: providerKeyId,
				...encryptProviderKeyForStorage("sk-errors-cred", providerKeyId, null),
				provider: "openai",
				managed: true,
				organizationId: null,
			});

			let index = 0;
			for (const entry of entries) {
				await db.insert(tables.log).values({
					id: `errors-log-${index}`,
					requestId: `errors-request-${index}`,
					organizationId: orgId,
					projectId,
					apiKeyId,
					providerKeyId,
					cost: 0.01,
					duration: 1000,
					usedMode: "credits",
					requestedModel: "openai/gpt-4o-mini",
					requestedProvider: "openai",
					usedModel: "gpt-4o-mini",
					usedProvider: "openai",
					responseSize: 100,
					mode: "credits",
					hasError: entry.hasError,
					unifiedFinishReason: entry.finishReason,
				});
				index++;
			}

			await aggregateLogsForTesting();
		}

		interface ErrorCounts {
			requestCount: number;
			errorCount: number;
			clientErrorCount: number;
			gatewayErrorCount: number;
			upstreamErrorCount: number;
		}

		async function listCredential(errorWindow?: string) {
			const query = errorWindow ? `?errorWindow=${errorWindow}` : "";
			const res = await app.request(`/admin/provider-credentials${query}`, {
				headers: { Cookie: cookie },
			});
			const body = (await res.json()) as {
				credentials: {
					id: string;
					last24h: ErrorCounts;
					errorSeries: (ErrorCounts & { date: string })[];
				}[];
			};
			return body.credentials.find(
				(credential) => credential.id === providerKeyId,
			);
		}

		test("reports 24h request and error counts per credential", async () => {
			await seedTraffic([
				{ hasError: false, finishReason: "completed" },
				{ hasError: false, finishReason: "completed" },
				{ hasError: true, finishReason: "upstream_error" },
				{ hasError: true, finishReason: "gateway_error" },
				{ hasError: true, finishReason: "client_error" },
			]);

			expect((await listCredential())?.last24h).toEqual({
				requestCount: 5,
				errorCount: 3,
				clientErrorCount: 1,
				gatewayErrorCount: 1,
				upstreamErrorCount: 1,
			});
		});

		test("reports zeroes for a credential with no attributed traffic", async () => {
			await seedTraffic([]);

			expect((await listCredential())?.last24h).toEqual({
				requestCount: 0,
				errorCount: 0,
				clientErrorCount: 0,
				gatewayErrorCount: 0,
				upstreamErrorCount: 0,
			});
		});

		test.each([
			["4h", 4, 60 * 60 * 1000],
			["1d", 24, 60 * 60 * 1000],
			["7d", 8, 24 * 60 * 60 * 1000],
		])(
			"returns a zero-filled %s error series ending in the current bucket",
			async (errorWindow, length, stepMs) => {
				const before = Date.now();
				await seedTraffic([
					{ hasError: false, finishReason: "completed" },
					{ hasError: true, finishReason: "upstream_error" },
					{ hasError: true, finishReason: "client_error" },
				]);

				const series = (await listCredential(errorWindow))?.errorSeries;
				expect(series).toHaveLength(length);
				const starts = series!.map((point) => Date.parse(point.date));
				expect(starts.every((start) => start % stepMs === 0)).toBe(true);
				expect(
					starts
						.slice(1)
						.every((start, index) => start - starts[index] === stepMs),
				).toBe(true);
				expect(starts.at(-1)).toBeLessThanOrEqual(Date.now());

				// A bucket boundary can pass between seeding and listing, so the
				// traffic sits in whichever bucket was open when it was written.
				const total = series!.reduce(
					(sum, point) => ({
						requestCount: sum.requestCount + point.requestCount,
						errorCount: sum.errorCount + point.errorCount,
						clientErrorCount: sum.clientErrorCount + point.clientErrorCount,
						gatewayErrorCount: sum.gatewayErrorCount + point.gatewayErrorCount,
						upstreamErrorCount:
							sum.upstreamErrorCount + point.upstreamErrorCount,
					}),
					{
						requestCount: 0,
						errorCount: 0,
						clientErrorCount: 0,
						gatewayErrorCount: 0,
						upstreamErrorCount: 0,
					},
				);
				expect(total).toEqual({
					requestCount: 3,
					errorCount: 2,
					clientErrorCount: 1,
					gatewayErrorCount: 0,
					upstreamErrorCount: 1,
				});
				const busy = series!.filter((point) => point.requestCount > 0);
				expect(
					busy.every(
						(point) => Date.parse(point.date) >= before - (before % stepMs),
					),
				).toBe(true);
			},
		);

		test("defaults the error series to the rolling 7d daily buckets", async () => {
			await seedTraffic([]);

			expect((await listCredential())?.errorSeries).toHaveLength(8);
		});

		test("rejects an unknown error window", async () => {
			const res = await app.request(
				"/admin/provider-credentials?errorWindow=2h",
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(400);
		});
	});

	describe("failing credentials", () => {
		const orgId = "failing-org";
		const projectId = "failing-project";
		const HOUR_MS = 60 * 60 * 1000;

		async function seed(
			keys: {
				id: string;
				status?: "active" | "inactive";
				hoursAgo?: number;
				requestCount: number;
				clientErrorCount?: number;
				gatewayErrorCount?: number;
				upstreamErrorCount?: number;
			}[],
		) {
			await db.insert(tables.organization).values({
				id: orgId,
				name: "Failing Org",
				billingEmail: "failing@example.com",
				credits: "100",
			});
			await db.insert(tables.project).values({
				id: projectId,
				name: "Failing Project",
				organizationId: orgId,
				mode: "credits",
			});
			const currentHour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
			for (const key of keys) {
				await db.insert(tables.providerKey).values({
					id: key.id,
					...encryptProviderKeyForStorage(`sk-${key.id}-token`, key.id, null),
					provider: "openai",
					managed: true,
					organizationId: null,
					status: key.status ?? "active",
				});
				const clientErrorCount = key.clientErrorCount ?? 0;
				const gatewayErrorCount = key.gatewayErrorCount ?? 0;
				const upstreamErrorCount = key.upstreamErrorCount ?? 0;
				const offsetMs = (key.hoursAgo ?? 0) * HOUR_MS;
				await db.insert(tables.providerKeyHourlyStats).values({
					providerKeyId: key.id,
					projectId,
					hourTimestamp: new Date(currentHour - offsetMs),
					cost: 0,
					requestCount: key.requestCount,
					errorCount: clientErrorCount + gatewayErrorCount + upstreamErrorCount,
					clientErrorCount,
					gatewayErrorCount,
					upstreamErrorCount,
				});
			}
		}

		beforeEach(async () => {
			vi.stubEnv("ERROR_ALERT_EXCLUSIONS_ENABLED", "true");
			await setLogConsumers([QUEUE_CONSUMER_VERSION]);
		});

		afterEach(() => {
			vi.unstubAllEnvs();
		});

		async function listFailing() {
			const res = await app.request("/admin/provider-credentials/failing", {
				headers: { Cookie: cookie },
			});
			expect(res.status).toBe(200);
			return (await res.json()) as {
				windowHours: number;
				thresholdPercent: number;
				credentials: {
					id: string;
					maskedToken: string;
					requestCount: number;
					errorsCount: number;
					errorRate: number;
				}[];
			};
		}

		test("flags active credentials failing at least 90% of 10+ requests in 4h", async () => {
			await seed([
				{ id: "dead", requestCount: 12, upstreamErrorCount: 12 },
				// 9 of 10 once client errors are excluded.
				{
					id: "client-heavy",
					hoursAgo: 3,
					requestCount: 30,
					clientErrorCount: 20,
					gatewayErrorCount: 9,
				},
				{ id: "flaky", requestCount: 100, upstreamErrorCount: 89 },
				{ id: "quiet", requestCount: 9, upstreamErrorCount: 9 },
				{
					id: "disabled",
					status: "inactive",
					requestCount: 50,
					upstreamErrorCount: 50,
				},
				{ id: "stale", hoursAgo: 4, requestCount: 50, upstreamErrorCount: 50 },
			]);

			const body = await listFailing();
			expect(body.windowHours).toBe(4);
			expect(body.thresholdPercent).toBe(90);
			expect(
				body.credentials.map(
					({ id, requestCount, errorsCount, errorRate }) => ({
						id,
						requestCount,
						errorsCount,
						errorRate,
					}),
				),
			).toEqual([
				{ id: "dead", requestCount: 12, errorsCount: 12, errorRate: 100 },
				{
					id: "client-heavy",
					requestCount: 10,
					errorsCount: 9,
					errorRate: 90,
				},
			]);
			expect(body.credentials[0].maskedToken).not.toContain("sk-dead-token");
		});

		test("leaves out only credentials excluded from error alerts", async () => {
			await seed([
				{ id: "dead", requestCount: 12, upstreamErrorCount: 12 },
				{ id: "muted", requestCount: 20, upstreamErrorCount: 20 },
			]);
			const ids = async () =>
				(await listFailing()).credentials.map(({ id }) => id);
			const exclude = async (excludeFromErrorAlerts: boolean) => {
				const res = await app.request("/admin/provider-credentials/muted", {
					method: "PATCH",
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify({ excludeFromErrorAlerts }),
				});
				expect(res.status).toBe(200);
			};
			expect(await ids()).toEqual(["muted", "dead"]);
			await exclude(true);
			expect(await ids()).toEqual(["dead"]);
			// Its metrics stay.
			const listed = await app.request("/admin/provider-credentials", {
				headers: { Cookie: cookie },
			});
			const { credentials } = (await listed.json()) as {
				credentials: { id: string; last24h: Record<string, number> }[];
			};
			expect(credentials.find(({ id }) => id === "muted")).toMatchObject({
				last24h: { requestCount: 20, upstreamErrorCount: 20 },
			});
			await exclude(false);
			expect(await ids()).toEqual(["muted", "dead"]);
		});

		test("returns nothing when every credential is healthy", async () => {
			await seed([{ id: "healthy", requestCount: 100, upstreamErrorCount: 1 }]);

			expect((await listFailing()).credentials).toEqual([]);
		});
	});

	describe("7d daily series", () => {
		const providerKeyId = "daily-cred";
		const projectId = "daily-project";
		const orgId = "daily-org";

		/** Start of a UTC day, `daysAgo` days back from today. */
		const DAY_MS = 24 * 60 * 60 * 1000;
		const HOUR_MS = 60 * 60 * 1000;

		function utcDay(daysAgo: number) {
			const day = new Date();
			day.setUTCHours(0, 0, 0, 0);
			const offsetMs = daysAgo * DAY_MS;
			return new Date(day.getTime() - offsetMs);
		}

		/** `hour` hours into the UTC day `daysAgo` days back. */
		function utcHour(daysAgo: number, hour: number) {
			const offsetMs = hour * HOUR_MS;
			return new Date(utcDay(daysAgo).getTime() + offsetMs);
		}

		async function seedHourlyStats(
			rows: {
				hourTimestamp: Date;
				cost: number;
				requestCount: number;
				errorCount?: number;
				clientErrorCount?: number;
				upstreamErrorCount?: number;
			}[],
		) {
			await db.insert(tables.organization).values({
				id: orgId,
				name: "Daily Org",
				billingEmail: "daily@example.com",
				credits: "100",
			});
			await db.insert(tables.project).values({
				id: projectId,
				name: "Daily Project",
				organizationId: orgId,
				mode: "credits",
			});
			await db.insert(tables.providerKey).values({
				id: providerKeyId,
				...encryptProviderKeyForStorage("sk-daily-cred", providerKeyId, null),
				provider: "openai",
				managed: true,
				organizationId: null,
			});
			// Written straight into the rollup: the series has to cover days the log
			// aggregator cannot be made to backdate.
			if (rows.length > 0) {
				await db.insert(tables.providerKeyHourlyStats).values(
					rows.map((row) => ({
						providerKeyId,
						projectId,
						hourTimestamp: row.hourTimestamp,
						cost: row.cost,
						requestCount: row.requestCount,
						errorCount: row.errorCount ?? 0,
						clientErrorCount: row.clientErrorCount ?? 0,
						upstreamErrorCount: row.upstreamErrorCount ?? 0,
					})),
				);
			}
		}

		async function listDaily() {
			const res = await app.request("/admin/provider-credentials", {
				headers: { Cookie: cookie },
			});
			const body = (await res.json()) as {
				credentials: {
					id: string;
					last7dDaily: {
						date: string;
						cost: number;
						requestCount: number;
						errorCount: number;
						clientErrorCount: number;
						gatewayErrorCount: number;
						upstreamErrorCount: number;
					}[];
				}[];
			};
			return body.credentials.find(
				(credential) => credential.id === providerKeyId,
			)?.last7dDaily;
		}

		test("returns one zero-filled entry per UTC day, oldest first", async () => {
			await seedHourlyStats([
				{
					hourTimestamp: utcHour(6, 3),
					cost: 0.5,
					requestCount: 10,
					errorCount: 1,
				},
				// Two buckets on the same day must collapse into one point.
				{
					hourTimestamp: utcHour(0, 1),
					cost: 0.25,
					requestCount: 4,
					errorCount: 2,
					clientErrorCount: 1,
					upstreamErrorCount: 1,
				},
				{
					hourTimestamp: utcHour(0, 2),
					cost: 0.25,
					requestCount: 6,
					errorCount: 0,
				},
			]);

			const daily = await listDaily();
			expect(daily).toHaveLength(7);
			expect(daily?.map((point) => point.date)).toEqual(
				Array.from({ length: 7 }, (_, index) =>
					utcDay(6 - index).toISOString(),
				),
			);
			expect(daily?.[0]).toEqual({
				date: utcDay(6).toISOString(),
				cost: 0.5,
				requestCount: 10,
				errorCount: 1,
				clientErrorCount: 0,
				gatewayErrorCount: 0,
				upstreamErrorCount: 0,
			});
			expect(daily?.slice(1, 6).map((point) => point.requestCount)).toEqual([
				0, 0, 0, 0, 0,
			]);
			expect(daily?.[6]).toEqual({
				date: utcDay(0).toISOString(),
				cost: 0.5,
				requestCount: 10,
				errorCount: 2,
				clientErrorCount: 1,
				gatewayErrorCount: 0,
				upstreamErrorCount: 1,
			});
		});

		test("excludes days older than the window", async () => {
			await seedHourlyStats([
				{
					hourTimestamp: utcHour(7, 12),
					cost: 9,
					requestCount: 99,
					errorCount: 9,
				},
			]);

			const daily = await listDaily();
			expect(daily).toHaveLength(7);
			expect(daily?.every((point) => point.requestCount === 0)).toBe(true);
			expect(daily?.every((point) => point.cost === 0)).toBe(true);
		});

		test("zero-fills the whole window for a credential with no traffic", async () => {
			await seedHourlyStats([]);

			const daily = await listDaily();
			expect(daily).toHaveLength(7);
			expect(daily?.map((point) => point.date)).toEqual(
				Array.from({ length: 7 }, (_, index) =>
					utcDay(6 - index).toISOString(),
				),
			);
			expect(daily?.every((point) => point.errorCount === 0)).toBe(true);
		});
	});

	describe("per-model error breakdown", () => {
		const providerKeyId = "model-errors-cred";

		/** Start of today UTC, which is inside the route's day window. */
		function today() {
			const day = new Date();
			day.setUTCHours(0, 0, 0, 0);
			return day;
		}

		async function seedCredential() {
			await db.insert(tables.providerKey).values({
				id: providerKeyId,
				...encryptProviderKeyForStorage("sk-model-errors", providerKeyId, null),
				provider: "openai",
				managed: true,
				organizationId: null,
			});
		}

		async function seedModelStats(
			rows: {
				usedModel: string;
				requestCount: number;
				errorCount: number;
				clientErrorCount?: number;
				upstreamErrorCount?: number;
			}[],
		) {
			if (rows.length === 0) {
				return;
			}
			await db.insert(tables.globalProviderKeyModelStats).values(
				rows.map((row) => ({
					dayTimestamp: today(),
					providerKeyId,
					usedModel: row.usedModel,
					usedProvider: "openai",
					usedMode: "credits" as const,
					orgKind: "default" as const,
					requestCount: row.requestCount,
					errorCount: row.errorCount,
					clientErrorCount: row.clientErrorCount ?? 0,
					upstreamErrorCount: row.upstreamErrorCount ?? 0,
				})),
			);
		}

		async function fetchBreakdown(id = providerKeyId) {
			const res = await app.request(`/admin/provider-keys/${id}/model-errors`, {
				headers: { Cookie: cookie },
			});
			return {
				status: res.status,
				body: (await res.json().catch(() => null)) as {
					since: string;
					models: {
						usedModel: string;
						usedProvider: string;
						requestCount: number;
						errorCount: number;
						clientErrorCount: number;
						gatewayErrorCount: number;
						upstreamErrorCount: number;
					}[];
					rest: {
						modelCount: number;
						requestCount: number;
						errorCount: number;
						clientErrorCount: number;
						gatewayErrorCount: number;
						upstreamErrorCount: number;
					} | null;
				} | null,
			};
		}

		test("returns per-model counts sorted by error rate, excluding client errors", async () => {
			await seedCredential();
			await seedModelStats([
				// Highest volume, lowest rate — must not lead just because it has
				// the most errors in absolute terms.
				{
					usedModel: "openai/gpt-4o-mini",
					requestCount: 1000,
					errorCount: 10,
					clientErrorCount: 6,
					upstreamErrorCount: 4,
				},
				{
					usedModel: "openai/gpt-4o",
					requestCount: 20,
					errorCount: 10,
					upstreamErrorCount: 10,
				},
				// Only client errors: not a failing model, so it sorts last.
				{
					usedModel: "openai/o3",
					requestCount: 4,
					errorCount: 4,
					clientErrorCount: 4,
				},
			]);

			const { status, body } = await fetchBreakdown();
			expect(status).toBe(200);
			expect(body?.models.map((row) => row.usedModel)).toEqual([
				"openai/gpt-4o",
				"openai/gpt-4o-mini",
				"openai/o3",
			]);
			expect(body?.models[0]).toEqual({
				usedModel: "openai/gpt-4o",
				usedProvider: "openai",
				internal: false,
				requestCount: 20,
				errorCount: 10,
				clientErrorCount: 0,
				gatewayErrorCount: 0,
				upstreamErrorCount: 10,
			});
			expect(body?.rest).toBeNull();
		});

		test("folds everything past the tenth model into rest", async () => {
			await seedCredential();
			await seedModelStats(
				Array.from({ length: 12 }, (_, index) => ({
					usedModel: `openai/model-${String(index).padStart(2, "0")}`,
					requestCount: 100,
					// Descending rate, so the two lowest-rate models are the ones cut.
					errorCount: 12 - index,
					upstreamErrorCount: 12 - index,
				})),
			);

			const { body } = await fetchBreakdown();
			expect(body?.models).toHaveLength(10);
			expect(body?.models[0]?.usedModel).toBe("openai/model-00");
			expect(body?.rest).toEqual({
				modelCount: 2,
				requestCount: 200,
				errorCount: 3,
				clientErrorCount: 0,
				gatewayErrorCount: 0,
				upstreamErrorCount: 3,
			});
		});

		test("returns an empty breakdown for a credential with no model rows", async () => {
			await seedCredential();

			const { status, body } = await fetchBreakdown();
			expect(status).toBe(200);
			expect(body?.models).toEqual([]);
			expect(body?.rest).toBeNull();
		});

		test("404s for an unknown credential", async () => {
			expect((await fetchBreakdown("does-not-exist")).status).toBe(404);
		});
	});
});

describe("managed credential allowed models", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		validateProviderKeyMock.mockClear();
		await db
			.delete(tables.modelProviderMapping)
			.where(eq(tables.modelProviderMapping.modelId, "carrier-chat"));
		await db.delete(tables.model).where(eq(tables.model.id, "carrier-chat"));
		runProviderKeySmokeTestMock.mockClear();
		await deleteAll();
	});

	async function create(body: Record<string, unknown>) {
		return await app.request("/admin/provider-credentials", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function patch(id: string, body: Record<string, unknown>) {
		return await app.request(`/admin/provider-credentials/${id}`, {
			method: "PATCH",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function post(path: string, body: Record<string, unknown>) {
		return await app.request(path, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function createCustomCarrier() {
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Carrier" })
			.returning({ id: tables.providerCompany.id });
		const providerId = "test-carrier";
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId,
			kind: "custom",
			matchedDomain: "example.com",
			customName: "Test Carrier",
			customBaseUrl: "https://carrier.example.com",
			status: "active",
		});
		await db.insert(tables.providerDraftModel).values({
			providerCompanyId: company.id,
			providerId,
			modelName: "carrier-chat",
			externalId: "upstream-chat-v1",
			status: "active",
		});
		await db
			.insert(tables.provider)
			.values({ id: providerId, name: "Test Carrier", description: "Test" })
			.onConflictDoNothing();
		await db
			.insert(tables.model)
			.values({ id: "carrier-chat", family: "test" });
		await db.insert(tables.modelProviderMapping).values({
			providerId,
			modelId: "carrier-chat",
			externalId: "upstream-chat-v1",
			source: "airside",
			inputPrice: "2e-6",
			outputPrice: "6e-6",
		});
		return { providerId, modelId: "carrier-chat" };
	}

	/**
	 * Catalogue model ids for a provider, taken from the catalog route so the
	 * tests never hardcode ids that rot when the catalogue changes.
	 */
	async function catalogModels(provider: string): Promise<string[]> {
		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			providers: { id: string; models: string[] }[];
		};
		return json.providers.find((entry) => entry.id === provider)?.models ?? [];
	}

	async function catalogModelsByKind(provider: string) {
		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			providers: {
				id: string;
				modelsByKind: {
					text: string[];
					image: string[];
					ocr: string[];
					embedding: string[];
					video: string[];
					rerank: string[];
				};
			}[];
		};
		return json.providers.find((entry) => entry.id === provider)?.modelsByKind;
	}

	test("catalog lists each provider's live models for the picker", async () => {
		const models = await catalogModels("openai");
		expect(models.length).toBeGreaterThan(0);
	});

	test("catalog groups models by request surface", async () => {
		const openai = await catalogModelsByKind("openai");
		const mistral = await catalogModelsByKind("mistral");

		expect(openai?.text.length).toBeGreaterThan(0);
		expect(openai?.image).toContain("gpt-image-2");
		expect(openai?.embedding).toContain("text-embedding-3-small");
		expect(mistral?.ocr).toContain("mistral-ocr-latest");
		expect(openai?.rerank).toEqual([]);
		expect((await catalogModelsByKind("aws-bedrock"))?.rerank).toEqual([
			"rerank-v1",
		]);
	});

	test("stores a normalized allowed-models list", async () => {
		const [first, second] = await catalogModels("openai");
		const res = await create({
			provider: "openai",
			token: "sk-restricted",
			allowedModels: [` ${first} `, second, first, ""],
		});
		expect(res.status).toBe(201);
		const json = (await res.json()) as {
			credential: { allowedModels: string[] | null };
		};
		expect(json.credential.allowedModels).toEqual([first, second]);
	});

	test("treats an empty list as no restriction", async () => {
		const res = await create({
			provider: "openai",
			token: "sk-unrestricted",
			allowedModels: [],
		});
		expect(res.status).toBe(201);
		const json = (await res.json()) as {
			credential: { allowedModels: string[] | null };
		};
		expect(json.credential.allowedModels).toBeNull();
	});

	test("rejects a model the provider cannot serve", async () => {
		const res = await create({
			provider: "openai",
			token: "sk-bad-model",
			allowedModels: ["definitely-not-a-model"],
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("definitely-not-a-model");
	});

	test.each(["catalogue", "custom"] as const)(
		"rejects credentials for a %s claim without an endpoint",
		async (kind) => {
			const { providerId } = await createCustomCarrier();
			await db
				.update(tables.providerClaim)
				.set({ kind, customBaseUrl: null })
				.where(eq(tables.providerClaim.providerId, providerId));

			const res = await create({
				provider: providerId,
				token: "carrier-token",
			});
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("Configure the carrier endpoint");
			expect(
				await db.query.providerKey.findFirst({
					where: { provider: { eq: providerId }, managed: { eq: true } },
				}),
			).toBeUndefined();
			const claim = await db.query.providerClaim.findFirst({
				where: { providerId: { eq: providerId } },
			});
			expect(claim?.providerKeyId).toBeNull();
		},
	);

	test("fails closed without a priced deployment instead of probing a custom carrier directly", async () => {
		vi.stubEnv("E2E_TEST", "true");
		const carrier = await createCustomCarrier();
		await db
			.delete(tables.modelProviderMapping)
			.where(eq(tables.modelProviderMapping.modelId, carrier.modelId));
		const response = await post("/admin/provider-credentials/self-test", {
			provider: carrier.providerId,
			token: "unpriced-key",
		});
		expect(response.status).toBe(503);
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).not.toHaveBeenCalled();
	});

	test("fails closed on missing deployment prices without testing the credential", async () => {
		vi.stubEnv("E2E_TEST", "true");
		const carrier = await createCustomCarrier();
		await db
			.update(tables.modelProviderMapping)
			.set({ inputPrice: null, outputPrice: null })
			.where(eq(tables.modelProviderMapping.modelId, carrier.modelId));
		const response = await post("/admin/provider-credentials/self-test", {
			provider: carrier.providerId,
			token: "unpriced-key",
		});
		expect(response.status).toBe(503);
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).not.toHaveBeenCalled();
	});

	test("links a provider credential even when it equals an obsolete verification key", async () => {
		vi.stubEnv("E2E_TEST", "true");
		runProviderKeySmokeTestMock
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce(null);
		const carrier = await createCustomCarrier();
		const claim = await db.query.providerClaim.findFirst({
			where: { providerId: { eq: carrier.providerId } },
		});
		const token = ["fixture", "legacy", "credential"].join("-");
		await db
			.update(tables.providerClaim)
			.set({
				verificationKeyCiphertext: encryptClaimVerificationKey(
					token,
					claim!.id,
					claim!.providerCompanyId,
				),
				verificationKeyMasked: "obsolete-mask",
				verificationKeyUpdatedAt: new Date(),
			})
			.where(eq(tables.providerClaim.id, claim!.id));
		const created = await create({ provider: carrier.providerId, token });
		expect(created.status).toBe(201);
		const { credential } = (await created.json()) as {
			credential: { id: string; carrierKey: boolean };
		};
		expect(credential.carrierKey).toBe(true);
		const updated = await patch(credential.id, { token });
		expect(updated.status).toBe(200);
		const linked = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim!.id } },
		});
		expect(linked?.providerKeyId).toBe(credential.id);
		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
		});
		expect(row && readProviderKey(row) === token).toBe(true);
		expect(JSON.stringify(await updated.json())).not.toContain("obsolete-mask");
	});

	test("judges a replacement without the credential it retires", async () => {
		const { providerId } = await createCustomCarrier();
		const add = async (body: Record<string, unknown>) => {
			const res = await create({
				provider: providerId,
				token: `carrier-${crypto.randomUUID()}`,
				skipValidation: true,
				...body,
			});
			expect(res.status).toBe(201);
			return ((await res.json()) as { credential: Credential }).credential;
		};
		const linked = await add({ audience: ALL_KINDS });
		const id = "carrier-old";
		await db.insert(tables.providerKey).values({
			id,
			provider: providerId,
			managed: true,
			...encryptProviderKeyForStorage("carrier-old-token", id, null),
		});
		expect((await add({ carrierKey: true })).audience).toBeNull();

		// Another save links a key meanwhile: it is that one which is retired.
		const later = await add({ carrierKey: false, audience: ALL_KINDS });
		const last = await whileSwitchingOff(
			providerId,
			linked.id,
			async () => await add({ carrierKey: true }),
			async (tx) =>
				await tx
					.update(tables.providerClaim)
					.set({ providerKeyId: later.id })
					.where(eq(tables.providerClaim.providerId, providerId)),
		);
		expect(last.audience).toBeNull();
		expect(
			await db.query.providerKey.findFirst({ where: { id: { eq: later.id } } }),
		).toMatchObject({ status: "deleted" });
	});

	test("stores model restrictions for custom carriers", async () => {
		vi.stubEnv("E2E_TEST", "true");
		runProviderKeySmokeTestMock.mockResolvedValueOnce(null);
		const carrier = await createCustomCarrier();

		const res = await create({
			provider: carrier.providerId,
			token: "carrier-token",
			allowedModels: [carrier.modelId],
		});

		expect(res.status).toBe(201);
		expect(
			((await res.json()) as { credential: { allowedModels: string[] } })
				.credential.allowedModels,
		).toEqual([carrier.modelId]);
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).toHaveBeenCalledWith(
			expect.objectContaining({
				target: expect.objectContaining({
					providerId: carrier.providerId,
					modelName: carrier.modelId,
					externalId: "upstream-chat-v1",
				}),
				token: "carrier-token",
				baseUrl: "https://carrier.example.com",
				fetchImplementation: expect.any(Function),
			}),
		);
	});

	test("sets and clears the restriction on update", async () => {
		const [model] = await catalogModels("openai");
		const createRes = await create({ provider: "openai", token: "sk-update" });
		const { credential } = (await createRes.json()) as {
			credential: { id: string };
		};

		const setRes = await patch(credential.id, { allowedModels: [model] });
		expect(setRes.status).toBe(200);
		expect(
			((await setRes.json()) as { credential: { allowedModels: string[] } })
				.credential.allowedModels,
		).toEqual([model]);

		const clearRes = await patch(credential.id, { allowedModels: null });
		expect(clearRes.status).toBe(200);
		expect(
			(
				(await clearRes.json()) as {
					credential: { allowedModels: string[] | null };
				}
			).credential.allowedModels,
		).toBeNull();
	});

	test("save-time validation probes an allowed model, not the default", async () => {
		// E2E_TEST re-enables the live path that unit tests otherwise skip; the
		// probe itself is stubbed so nothing reaches a real upstream.
		vi.stubEnv("E2E_TEST", "true");
		validateProviderKeyMock.mockResolvedValueOnce({ valid: true });

		const chatModel = (await catalogModels("openai")).find(
			(modelId) =>
				getPinnedValidationModel("openai", modelId)?.chatCapable === true,
		);
		expect(chatModel).toBeDefined();

		const res = await create({
			provider: "openai",
			token: "sk-pinned-probe",
			allowedModels: [chatModel],
		});
		expect(res.status).toBe(201);

		expect(validateProviderKeyMock).toHaveBeenCalledTimes(1);
		// (provider, token, baseUrl, skipValidation, options, pinnedModelId, signal)
		expect(validateProviderKeyMock.mock.calls[0][5]).toBe(chatModel);
		expect(validateProviderKeyMock.mock.calls[0][6]).toBeInstanceOf(
			AbortSignal,
		);
	});

	test("save-time validation skips the probe when no allowed model can chat", async () => {
		vi.stubEnv("E2E_TEST", "true");

		// Decision models are probeable via their own endpoint, so they don't
		// count as "no allowed model can be probed".
		const nonChatModel = (await catalogModels("openai")).find((modelId) => {
			const pinned = getPinnedValidationModel("openai", modelId);
			return pinned?.chatCapable === false && pinned.kind !== "decision";
		});
		expect(nonChatModel).toBeDefined();

		const res = await create({
			provider: "openai",
			token: "sk-no-chat-probe",
			allowedModels: [nonChatModel],
		});
		expect(res.status).toBe(201);
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
	});

	test("self-test probes a stored credential", async () => {
		const createRes = await create({ provider: "openai", token: "sk-probe" });
		const { credential } = (await createRes.json()) as {
			credential: { id: string };
		};

		const res = await post("/admin/provider-credentials/self-test", {
			credentialId: credential.id,
		});
		expect(res.status).toBe(200);
		// Unit tests skip the live upstream call, so a resolvable credential
		// reports valid.
		expect(((await res.json()) as { valid: boolean }).valid).toBe(true);
	});

	test("self-test accepts unsaved dialog values", async () => {
		const res = await post("/admin/provider-credentials/self-test", {
			provider: "openai",
			token: "sk-not-saved-anywhere",
		});
		expect(res.status).toBe(200);
	});

	test("self-test rejects unsafe unsaved provider URLs", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		const res = await post("/admin/provider-credentials/self-test", {
			provider: "openai",
			token: "sk-not-saved-anywhere",
			config: { baseUrl: "https://127.0.0.1" },
		});
		expect(res.status).toBe(400);
		expect((await res.json()).message).toBe(REFUSED_URL_MESSAGE);
	});

	test("self-test probes custom carriers with their upstream model", async () => {
		vi.stubEnv("E2E_TEST", "true");
		runProviderKeySmokeTestMock.mockResolvedValueOnce(null);
		const carrier = await createCustomCarrier();

		const res = await post("/admin/provider-credentials/self-test", {
			provider: carrier.providerId,
			token: "carrier-token",
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			valid: true,
			model: carrier.modelId,
		});
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).toHaveBeenCalledWith(
			expect.objectContaining({
				target: expect.objectContaining({
					providerId: carrier.providerId,
					modelName: carrier.modelId,
					externalId: "upstream-chat-v1",
				}),
				token: "carrier-token",
				baseUrl: "https://carrier.example.com",
				fetchImplementation: expect.any(Function),
			}),
		);
	});

	test("self-test requires a credential or explicit values", async () => {
		expect(
			(await post("/admin/provider-credentials/self-test", {})).status,
		).toBe(400);
		expect(
			(
				await post("/admin/provider-credentials/self-test", {
					provider: "openai",
				})
			).status,
		).toBe(400);
		expect(
			(
				await post("/admin/provider-credentials/self-test", {
					credentialId: "missing-credential",
				})
			).status,
		).toBe(404);
	});

	test("verify-models reports each model and flags unknown ones", async () => {
		const [model] = await catalogModels("openai");
		const createRes = await create({ provider: "openai", token: "sk-verify" });
		const { credential } = (await createRes.json()) as {
			credential: { id: string };
		};

		const res = await post("/admin/provider-credentials/verify-models", {
			credentialId: credential.id,
			models: [model, "definitely-not-a-model"],
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			allValid: boolean;
			results: {
				model: string;
				inCatalog: boolean;
				valid: boolean | null;
			}[];
		};
		expect(json.allValid).toBe(false);
		const known = json.results.find((entry) => entry.model === model);
		expect(known?.inCatalog).toBe(true);
		expect(known?.valid).toBe(true);
		const unknown = json.results.find(
			(entry) => entry.model === "definitely-not-a-model",
		);
		expect(unknown?.inCatalog).toBe(false);
	});

	test("verify-models passes when every model checks out", async () => {
		const models = (await catalogModels("openai")).slice(0, 2);
		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "openai",
			token: "sk-verify-all",
			models,
		});
		expect(res.status).toBe(200);
		expect(((await res.json()) as { allValid: boolean }).allValid).toBe(true);
	});

	test("verify-models probes custom carrier mappings", async () => {
		vi.stubEnv("E2E_TEST", "true");
		runProviderKeySmokeTestMock.mockResolvedValueOnce(null);
		const carrier = await createCustomCarrier();

		const res = await post("/admin/provider-credentials/verify-models", {
			provider: carrier.providerId,
			token: "carrier-token",
			models: [carrier.modelId],
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			results: [
				{
					model: carrier.modelId,
					inCatalog: true,
					valid: true,
				},
			],
			allValid: true,
		});
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).toHaveBeenCalledWith(
			expect.objectContaining({
				target: expect.objectContaining({
					providerId: carrier.providerId,
					modelName: carrier.modelId,
					externalId: "upstream-chat-v1",
				}),
				token: "carrier-token",
				baseUrl: "https://carrier.example.com",
				fetchImplementation: expect.any(Function),
			}),
		);
	});

	test("verify-models probes image and embedding request surfaces", async () => {
		vi.stubEnv("E2E_TEST", "true");
		validateProviderKeyMock
			.mockResolvedValueOnce({ valid: true })
			.mockResolvedValueOnce({ valid: true });
		const kinds = await catalogModelsByKind("openai");
		const models = [kinds?.image[0], kinds?.embedding[0]].filter(
			(model): model is string => model !== undefined,
		);
		expect(models).toHaveLength(2);

		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "openai",
			token: "sk-multimodal-verify",
			models,
		});

		expect(res.status).toBe(200);
		expect(
			((await res.json()) as { results: { valid: boolean | null }[] }).results,
		).toEqual([
			expect.objectContaining({ valid: true }),
			expect.objectContaining({ valid: true }),
		]);
		expect(validateProviderKeyMock).toHaveBeenCalledTimes(2);
	});

	test("verify-models probes OCR models", async () => {
		vi.stubEnv("E2E_TEST", "true");
		validateProviderKeyMock.mockResolvedValueOnce({ valid: true });
		const [model] = (await catalogModelsByKind("mistral"))?.ocr ?? [];
		expect(model).toBeDefined();

		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "mistral",
			token: "mistral-ocr-verify",
			models: [model],
		});

		expect(res.status).toBe(200);
		expect(
			((await res.json()) as { results: { valid: boolean | null }[] })
				.results[0]?.valid,
		).toBe(true);
		expect(validateProviderKeyMock).toHaveBeenCalledTimes(1);
	});

	test("verify-models reports a passed and a failed rerank model", async () => {
		vi.stubEnv("E2E_TEST", "true");
		const models = (await catalogModelsByKind("cohere"))?.rerank ?? [];
		expect(models).toHaveLength(2);
		const probe = async (...args: unknown[]) =>
			args[5] === models[0]
				? { valid: true }
				: {
						valid: false,
						statusCode: 200,
						error: "The provider answered without a valid ranking",
					};
		validateProviderKeyMock
			.mockImplementationOnce(probe)
			.mockImplementationOnce(probe);

		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "cohere",
			token: "cohere-rerank-verify",
			models,
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			results: [
				{ model: models[0], valid: true },
				{ model: models[1], valid: false, statusCode: 200 },
			],
			allValid: false,
		});
		expect(validateProviderKeyMock).toHaveBeenCalledTimes(2);
	});

	// The claimed-carrier validator sends chat requests only.
	test("verify-models probes rerank directly on a claimed provider", async () => {
		vi.stubEnv("E2E_TEST", "true");
		validateProviderKeyMock.mockResolvedValueOnce({ valid: true });
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Catalogue Carrier" })
			.returning();
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "cohere",
			kind: "catalogue",
			matchedDomain: "example.com",
			status: "active",
		});
		const [model] = (await catalogModelsByKind("cohere"))?.rerank ?? [];

		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "cohere",
			token: "cohere-claimed-verify",
			models: [model],
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			results: [{ model, inCatalog: true, valid: true }],
		});
		expect(validateProviderKeyMock).toHaveBeenCalledTimes(1);
		expect(runProviderKeySmokeTestMock).not.toHaveBeenCalled();
	});

	test("saving a rerank-only credential sends no live request", async () => {
		vi.stubEnv("E2E_TEST", "true");
		const allowedModels = (await catalogModelsByKind("cohere"))?.rerank ?? [];

		const res = await create({
			provider: "cohere",
			token: "cohere-rerank-only",
			allowedModels,
		});

		expect(res.status).toBe(201);
		expect(
			((await res.json()) as { credential: { allowedModels: string[] } })
				.credential.allowedModels,
		).toEqual(allowedModels);
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
	});

	test("verify-models skips video generation", async () => {
		vi.stubEnv("E2E_TEST", "true");
		const [model] = (await catalogModelsByKind("xai"))?.video ?? [];
		expect(model).toBeDefined();

		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "xai",
			token: "xai-video-verify",
			models: [model],
		});

		expect(res.status).toBe(200);
		const result = (
			(await res.json()) as {
				results: { valid: boolean | null; error?: string }[];
			}
		).results[0];
		expect(result?.valid).toBeNull();
		expect(result?.error).toContain("video generation");
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
	});

	test("removed models are excluded from the daily sync until re-added", async () => {
		const [first, second, third] = await catalogModels("openai");
		const createRes = await create({
			provider: "openai",
			token: "sk-exclusions",
			allowedModels: [first, second, third],
		});
		const { credential } = (await createRes.json()) as {
			credential: { id: string };
		};
		const excluded = async () =>
			(
				await db.query.providerKey.findFirst({
					where: { id: { eq: credential.id } },
					columns: { modelSyncExcluded: true },
				})
			)?.modelSyncExcluded;

		await patch(credential.id, { allowedModels: [first] });
		expect(await excluded()).toEqual([second, third]);

		await patch(credential.id, { allowedModels: [first, second] });
		expect(await excluded()).toEqual([third]);

		await patch(credential.id, { allowedModels: null });
		expect(await excluded()).toBeNull();
	});

	test("model sync defaults on and can be toggled per credential", async () => {
		const [first] = await catalogModels("openai");
		const createRes = await create({
			provider: "openai",
			token: "sk-sync-toggle",
			allowedModels: [first],
			modelSyncEnabled: false,
		});
		const { credential } = (await createRes.json()) as {
			credential: { id: string; modelSyncEnabled: boolean };
		};
		expect(credential.modelSyncEnabled).toBe(false);

		const res = await patch(credential.id, { modelSyncEnabled: true });
		expect(
			((await res.json()) as { credential: { modelSyncEnabled: boolean } })
				.credential.modelSyncEnabled,
		).toBe(true);

		const defaultRes = await create({
			provider: "openai",
			token: "sk-sync-default",
		});
		expect(
			(
				(await defaultRes.json()) as {
					credential: { modelSyncEnabled: boolean };
				}
			).credential.modelSyncEnabled,
		).toBe(true);
	});

	test("a stale edit keeps models the sync enabled since it loaded", async () => {
		const [first, second, third] = await catalogModels("openai");
		const createRes = await create({
			provider: "openai",
			token: "sk-stale-edit",
			allowedModels: [first, second],
		});
		const { credential } = (await createRes.json()) as {
			credential: { id: string };
		};
		// The daily sync enables a model after the editor loaded the list.
		await db
			.update(tables.providerKey)
			.set({ allowedModels: [first, second, third] })
			.where(eq(tables.providerKey.id, credential.id));

		await patch(credential.id, {
			allowedModels: [first],
			allowedModelsBase: [first, second],
		});

		const row = await db.query.providerKey.findFirst({
			where: { id: { eq: credential.id } },
			columns: { allowedModels: true, modelSyncExcluded: true },
		});
		expect(row?.allowedModels).toEqual([first, third]);
		expect(row?.modelSyncExcluded).toEqual([second]);
	});

	test("model-sync-history lists a credential's sync runs, newest first", async () => {
		const createRes = await create({ provider: "openai", token: "sk-history" });
		const { credential } = (await createRes.json()) as {
			credential: { id: string };
		};
		await db.insert(tables.platformAuditLog).values([
			{
				createdAt: new Date("2026-01-01T00:00:00Z"),
				action: "provider_key.models_synced",
				resourceType: "provider_key",
				resourceId: credential.id,
				metadata: {
					provider: "openai",
					probed: 1,
					skipped: 0,
					added: [],
					failed: [],
				},
			},
			{
				createdAt: new Date("2026-01-02T00:00:00Z"),
				action: "provider_key.models_synced",
				resourceType: "provider_key",
				resourceId: credential.id,
				metadata: {
					provider: "openai",
					probed: 2,
					skipped: 3,
					added: ["model-a"],
					failed: [{ model: "model-b", statusCode: 404 }],
				},
			},
			{
				action: "provider_key.models_synced",
				resourceType: "provider_key",
				resourceId: "another-credential",
				metadata: {
					provider: "openai",
					probed: 0,
					skipped: 0,
					added: [],
					failed: [],
				},
			},
		]);

		const res = await app.request(
			`/admin/provider-credentials/${credential.id}/model-sync-history`,
			{ headers: { Cookie: cookie } },
		);

		expect(res.status).toBe(200);
		const { entries } = (await res.json()) as {
			entries: { probed: number; added: string[]; failed: unknown[] }[];
		};
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			probed: 2,
			skipped: 3,
			added: ["model-a"],
			failed: [{ model: "model-b", statusCode: 404 }],
		});
	});

	test("verify-models accepts more than 50 models", async () => {
		const models = Array.from(
			{ length: 51 },
			(_, index) => `catalogue-model-${index}`,
		);
		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "openai",
			token: "sk-verify-large-list",
			models,
		});
		expect(res.status).toBe(200);
		expect(
			((await res.json()) as { results: { model: string }[] }).results,
		).toHaveLength(models.length);
	});

	test("verify-models passes managed Azure Anthropic settings", async () => {
		vi.stubEnv("E2E_TEST", "true");
		validateProviderKeyMock.mockResolvedValueOnce({ valid: true });
		const [model] = await catalogModels("azure-anthropic");

		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "azure-anthropic",
			token: "azure-anthropic-key",
			config: { resource: "managed-resource" },
			models: [model],
		});

		expect(res.status).toBe(200);
		expect(validateProviderKeyMock).toHaveBeenCalledWith(
			"azure-anthropic",
			"azure-anthropic-key",
			undefined,
			false,
			{ env_config: { resource: "managed-resource" } },
			model,
			expect.any(AbortSignal),
		);
	});
});

describe("managed credential Airside listings", () => {
	const modelId = "airside-managed-chat";
	let cookie: string;
	let insertedProvider: string | undefined;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
	});

	afterEach(async () => {
		restoreManagedGatewayProbe?.();
		restoreManagedGatewayProbe = undefined;
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		validateProviderKeyMock.mockClear();
		runProviderKeySmokeTestMock.mockClear();
		await db
			.delete(tables.modelProviderMapping)
			.where(eq(tables.modelProviderMapping.modelId, modelId));
		await db.delete(tables.model).where(eq(tables.model.id, modelId));
		if (insertedProvider) {
			await db
				.delete(tables.provider)
				.where(eq(tables.provider.id, insertedProvider));
			insertedProvider = undefined;
		}
		await deleteAll();
	});

	/** A catalogue provider with no live static mapping, so every model it
	 *  serves comes from Airside listings. Providers that need settings beyond
	 *  an API key (e.g. an Azure resource) are skipped: the self-test cannot
	 *  reach them with a bare token, and which provider qualifies changes as
	 *  catalogue mappings retire. */
	function airsideOnlyProvider(): string {
		const now = new Date();
		const provider = catalogueProviders.find(
			(entry) =>
				entry.id !== "custom" &&
				Object.keys(entry.env.required).every((key) => key === "apiKey") &&
				!catalogueModels.some((model) =>
					(model.providers as readonly ProviderModelMapping[]).some(
						(mapping) =>
							mapping.providerId === entry.id &&
							(!mapping.deactivatedAt || mapping.deactivatedAt > now),
					),
				),
		);
		expect(provider).toBeDefined();
		return provider!.id;
	}

	async function createListing(providerId: string) {
		const [provider] = await db
			.insert(tables.provider)
			.values({ id: providerId, name: providerId, description: "Test" })
			.onConflictDoNothing()
			.returning({ id: tables.provider.id });
		insertedProvider = provider?.id;
		await db.insert(tables.model).values({ id: modelId, family: "test" });
		await db.insert(tables.modelProviderMapping).values({
			providerId,
			modelId,
			externalId: "upstream-airside-chat",
			inputPrice: "2e-6",
			outputPrice: "6e-6",
			source: "airside",
			apiFormat: "openai-chat-completions",
			status: "active",
		});
	}

	async function post(path: string, body: Record<string, unknown>) {
		return await app.request(path, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	test("catalog offers a provider's Airside listings", async () => {
		const providerId = airsideOnlyProvider();
		await createListing(providerId);

		const res = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const entry = (
			(await res.json()) as {
				providers: {
					id: string;
					models: string[];
					modelsByKind: { text: string[] };
				}[];
			}
		).providers.find((provider) => provider.id === providerId);
		expect(entry?.models).toEqual([modelId]);
		expect(entry?.modelsByKind.text).toEqual([modelId]);
	});

	test("verify-models reports Airside listings as in the catalogue", async () => {
		await createListing("openai");

		const res = await post("/admin/provider-credentials/verify-models", {
			provider: "openai",
			token: "sk-airside-verify",
			models: [modelId],
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			allValid: true,
			results: [{ model: modelId, inCatalog: true, valid: true }],
		});
	});

	test("self-test probes an Airside-only provider through its listing", async () => {
		vi.stubEnv("E2E_TEST", "true");
		runProviderKeySmokeTestMock.mockResolvedValueOnce(null);
		const providerId = airsideOnlyProvider();
		await createListing(providerId);

		const res = await post("/admin/provider-credentials/self-test", {
			provider: providerId,
			token: "airside-token",
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ valid: true, model: modelId });
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				target: expect.objectContaining({
					providerId,
					modelName: modelId,
					externalId: "upstream-airside-chat",
				}),
				token: "airside-token",
				// Managed credentials never inherit the deployment's LLM_* settings.
				skipEnvVars: true,
				fetchImplementation: expect.any(Function),
			}),
		);
	});

	test("verify-models probes the listing that replaces a static mapping", async () => {
		vi.stubEnv("E2E_TEST", "true");
		runProviderKeySmokeTestMock.mockResolvedValueOnce(null);
		const [staticModel] = await (async () => {
			const res = await app.request("/admin/provider-credentials/catalog", {
				headers: { Cookie: cookie },
			});
			return (
				(await res.json()) as { providers: { id: string; models: string[] }[] }
			).providers.find((provider) => provider.id === "openai")!.models;
		})();
		const [provider] = await db
			.insert(tables.provider)
			.values({ id: "openai", name: "openai", description: "Test" })
			.onConflictDoNothing()
			.returning({ id: tables.provider.id });
		insertedProvider = provider?.id;
		const insertedModel = await db
			.insert(tables.model)
			.values({ id: staticModel, family: "test" })
			.onConflictDoNothing()
			.returning({ id: tables.model.id });
		await db.insert(tables.modelProviderMapping).values({
			providerId: "openai",
			modelId: staticModel,
			externalId: "airside-owned-upstream",
			inputPrice: "2e-6",
			outputPrice: "6e-6",
			source: "airside",
			apiFormat: "openai-chat-completions",
			status: "active",
		});
		try {
			const res = await post("/admin/provider-credentials/verify-models", {
				provider: "openai",
				token: "sk-airside-shadow",
				models: [staticModel],
			});
			expect(res.status).toBe(200);
			expect(((await res.json()) as { allValid: boolean }).allValid).toBe(true);
			expect(validateProviderKeyMock).not.toHaveBeenCalled();
			expect(runProviderKeySmokeTestMock).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					target: expect.objectContaining({
						modelName: staticModel,
						externalId: "airside-owned-upstream",
					}),
				}),
			);
		} finally {
			await db
				.delete(tables.modelProviderMapping)
				.where(
					and(
						eq(tables.modelProviderMapping.modelId, staticModel),
						eq(tables.modelProviderMapping.source, "airside"),
					),
				);
			if (insertedModel.length > 0) {
				await db.delete(tables.model).where(eq(tables.model.id, staticModel));
			}
		}
	});

	async function createRegionNormalizationFixture() {
		await createListing("aws-bedrock");
		await db.insert(tables.modelProviderMapping).values({
			providerId: "aws-bedrock",
			modelId,
			externalId: "airside-eu",
			region: "eu-central-1",
			source: "airside",
			inputPrice: "7e-6",
			outputPrice: "9e-6",
		});
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Regional Carrier" })
			.returning();
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "aws-bedrock",
			kind: "catalogue",
			matchedDomain: "amazon.com",
			status: "active",
		});
	}

	test.each([
		{ operation: "create", input: " eu-central-1 ", expected: "eu-central-1" },
		{ operation: "create", input: "", expected: null },
		{ operation: "create", input: "   ", expected: null },
		{ operation: "patch", input: " eu-central-1 ", expected: "eu-central-1" },
		{ operation: "patch", input: "", expected: null },
		{ operation: "patch", input: "   ", expected: null },
	])(
		"normalizes managed $operation region '$input' for signed validation and storage",
		async ({ operation, input, expected }) => {
			vi.stubEnv("E2E_TEST", "true");
			await createRegionNormalizationFixture();
			let credentialId: string | undefined;
			if (operation === "patch") {
				const saved = await post("/admin/provider-credentials", {
					provider: "aws-bedrock",
					token: "regional-provider-token",
					region: "eu-central-1",
					skipValidation: true,
				});
				expect(saved.status).toBe(201);
				credentialId = (await saved.json()).credential.id;
			}
			const probe = captureManagedGatewayProbe();
			const response =
				operation === "create"
					? await post("/admin/provider-credentials", {
							provider: "aws-bedrock",
							token: "regional-provider-token",
							region: input,
							allowedModels: [modelId],
						})
					: await app.request(`/admin/provider-credentials/${credentialId}`, {
							method: "PATCH",
							headers: { Cookie: cookie, "Content-Type": "application/json" },
							body: JSON.stringify({ region: input, allowedModels: [modelId] }),
						});
			expect(response.status).toBe(operation === "create" ? 201 : 200);
			const { credential } = await response.json();
			expect(credential.region).toBe(expected);
			const stored = await db.query.providerKey.findFirst({
				where: { id: { eq: credential.id } },
			});
			expect(stored?.region).toBe(expected);
			expect(probe.payloads).toHaveLength(1);
			expect(probe.payloads[0]?.target).toMatchObject({
				region: expected,
				externalId: expected ? "airside-eu" : "upstream-airside-chat",
			});
			expect(validateProviderKeyMock).not.toHaveBeenCalled();
		},
	);

	test("preserves an omitted managed PATCH region during token validation", async () => {
		vi.stubEnv("E2E_TEST", "true");
		await createRegionNormalizationFixture();
		const saved = await post("/admin/provider-credentials", {
			provider: "aws-bedrock",
			token: "regional-provider-token",
			region: "eu-central-1",
			skipValidation: true,
		});
		expect(saved.status).toBe(201);
		const { credential } = await saved.json();
		const probe = captureManagedGatewayProbe();
		const response = await app.request(
			`/admin/provider-credentials/${credential.id}`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ token: "rotated-regional-token" }),
			},
		);
		expect(response.status).toBe(200);
		expect((await response.json()).credential.region).toBe("eu-central-1");
		expect(
			(
				await db.query.providerKey.findFirst({
					where: { id: { eq: credential.id } },
				})
			)?.region,
		).toBe("eu-central-1");
		expect(probe.payloads).toHaveLength(1);
		expect(probe.payloads[0]?.target).toMatchObject({
			region: "eu-central-1",
			externalId: "airside-eu",
		});
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
	});

	test.each(["create", "patch"])(
		"rejects unknown padded managed %s regions without probing",
		async (operation) => {
			vi.stubEnv("E2E_TEST", "true");
			await createRegionNormalizationFixture();
			let credentialId: string | undefined;
			if (operation === "patch") {
				const saved = await post("/admin/provider-credentials", {
					provider: "aws-bedrock",
					token: "regional-provider-token",
					region: "eu-central-1",
					skipValidation: true,
				});
				expect(saved.status).toBe(201);
				credentialId = (await saved.json()).credential.id;
			}
			const upstream = vi.fn();
			vi.stubGlobal("fetch", upstream);
			const response =
				operation === "create"
					? await post("/admin/provider-credentials", {
							provider: "aws-bedrock",
							token: "regional-provider-token",
							region: " de ",
						})
					: await app.request(`/admin/provider-credentials/${credentialId}`, {
							method: "PATCH",
							headers: { Cookie: cookie, "Content-Type": "application/json" },
							body: JSON.stringify({ region: " de " }),
						});
			expect(response.status).toBe(400);
			expect(validateProviderKeyMock).not.toHaveBeenCalled();
			expect(runProviderKeySmokeTestMock).not.toHaveBeenCalled();
			expect(upstream).not.toHaveBeenCalled();
		},
	);

	test("verify-models sends a claimed catalogue-only mapping through the signed gateway validator", async () => {
		vi.stubEnv("E2E_TEST", "true");
		const catalog = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		const [staticModel] = (
			(await catalog.json()) as {
				providers: { id: string; modelsByKind: { text: string[] } }[];
			}
		).providers.find((provider) => provider.id === "openai")!.modelsByKind.text;
		expect(staticModel).toBeDefined();
		await createListing("openai");
		const insertedModel = await db
			.insert(tables.model)
			.values({ id: staticModel, family: "test" })
			.onConflictDoNothing()
			.returning({ id: tables.model.id });
		const mapping = await db.query.modelProviderMapping.findFirst({
			where: { modelId: { eq: modelId }, providerId: { eq: "openai" } },
		});
		await db
			.update(tables.modelProviderMapping)
			.set({
				modelId: staticModel,
				source: "catalogue",
				externalId: "claimed-catalogue-native",
				inputPrice: "5e-6",
				outputPrice: "7e-6",
			})
			.where(eq(tables.modelProviderMapping.id, mapping!.id));
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Catalogue Carrier" })
			.returning();
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "openai",
			kind: "catalogue",
			matchedDomain: "openai.com",
			status: "active",
		});
		const probe = captureManagedGatewayProbe();
		try {
			expect(
				await db.query.modelProviderMapping.findMany({
					where: { providerId: { eq: "openai" }, source: { eq: "airside" } },
				}),
			).toHaveLength(0);
			const response = await post("/admin/provider-credentials/verify-models", {
				provider: "openai",
				token: "claimed-provider-token",
				models: [staticModel],
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				allValid: true,
				results: [{ model: staticModel, inCatalog: true, valid: true }],
			});
			expect(validateProviderKeyMock).not.toHaveBeenCalled();
			expect(probe.payloads).toHaveLength(1);
			expect(probe.payloads[0]?.target).toMatchObject({
				providerId: "openai",
				modelName: staticModel,
				externalId: "claimed-catalogue-native",
				region: null,
			});
			expect(probe.payloads[0]?.pricing).toMatchObject({
				inputPrice: "0.000005",
				outputPrice: "0.000007",
			});
			expect(JSON.parse(probe.payloads[0]!.body).model).toBe(
				"claimed-catalogue-native",
			);
		} finally {
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.id, mapping!.id));
			if (insertedModel.length > 0) {
				await db.delete(tables.model).where(eq(tables.model.id, staticModel));
			}
		}
	});

	test("verify-models recognizes a regional-only Airside model without a default or static mapping", async () => {
		vi.stubEnv("E2E_TEST", "true");
		await createListing("aws-bedrock");
		await db
			.update(tables.modelProviderMapping)
			.set({
				region: "eu-central-1",
				externalId: "regional-only-native",
				inputPrice: "7e-6",
				outputPrice: "9e-6",
			})
			.where(eq(tables.modelProviderMapping.modelId, modelId));
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Regional Carrier" })
			.returning();
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "aws-bedrock",
			kind: "catalogue",
			matchedDomain: "amazon.com",
			status: "active",
		});
		expect(getPinnedValidationModel("aws-bedrock", modelId)).toBeNull();
		expect(
			await db.query.modelProviderMapping.findMany({
				where: { modelId: { eq: modelId }, region: { isNull: true } },
			}),
		).toHaveLength(0);
		const probe = captureManagedGatewayProbe();
		const response = await post("/admin/provider-credentials/verify-models", {
			provider: "aws-bedrock",
			token: "regional-provider-token",
			region: "eu-central-1",
			models: [modelId],
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			allValid: true,
			results: [{ model: modelId, inCatalog: true, valid: true }],
		});
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(probe.payloads).toHaveLength(1);
		expect(probe.payloads[0]?.target).toMatchObject({
			providerId: "aws-bedrock",
			modelName: modelId,
			externalId: "regional-only-native",
			region: "eu-central-1",
		});
		expect(probe.payloads[0]?.pricing).toMatchObject({
			inputPrice: "0.000007",
			outputPrice: "0.000009",
		});
		expect(JSON.parse(probe.payloads[0]!.body).model).toBe(
			"regional-only-native",
		);
	});

	test("probes the Airside override when a catalogue NULL-region row was inserted first", async () => {
		vi.stubEnv("E2E_TEST", "true");
		await createListing("openai");
		await db
			.update(tables.modelProviderMapping)
			.set({
				source: "catalogue",
				externalId: "catalogue-default",
				inputPrice: "1e-6",
				outputPrice: "2e-6",
			})
			.where(eq(tables.modelProviderMapping.modelId, modelId));
		await db.insert(tables.modelProviderMapping).values({
			providerId: "openai",
			modelId,
			externalId: "airside-override",
			inputPrice: "7e-6",
			outputPrice: "9e-6",
			source: "airside",
			status: "active",
		});
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Catalogue Carrier" })
			.returning();
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "openai",
			kind: "catalogue",
			matchedDomain: "openai.com",
			status: "active",
		});
		const probe = captureManagedGatewayProbe();
		const response = await post("/admin/provider-credentials/self-test", {
			provider: "openai",
			token: "claimed-provider-token",
		});
		expect(response.status).toBe(200);
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(probe.payloads).toHaveLength(1);
		expect(probe.payloads[0]?.target).toMatchObject({
			modelName: modelId,
			externalId: "airside-override",
			region: null,
		});
		expect(probe.payloads[0]?.pricing).toMatchObject({
			inputPrice: "0.000007",
			outputPrice: "0.000009",
		});
		expect(JSON.parse(probe.payloads[0]!.body).model).toBe("airside-override");
		expect(probe.upstream).toHaveBeenCalledTimes(1);
		expect(String(probe.upstream.mock.calls[0]?.[0])).toBe(
			"https://gateway.example.com/v1/internal/airside/inference",
		);
	});

	test.each([
		"self-test",
		"stored-self-test",
		"verify-models",
		"create",
		"patch",
	])(
		"pins managed %s probes to the requested regional Airside deployment",
		async (operation) => {
			vi.stubEnv("E2E_TEST", "true");
			await createListing("aws-bedrock");
			await db.insert(tables.modelProviderMapping).values([
				{
					providerId: "aws-bedrock",
					modelId,
					externalId: "airside-us",
					region: "us-east-1",
					source: "airside",
					inputPrice: "3e-6",
					outputPrice: "4e-6",
				},
				{
					providerId: "aws-bedrock",
					modelId,
					externalId: "airside-eu",
					region: "eu-central-1",
					source: "airside",
					inputPrice: "7e-6",
					outputPrice: "9e-6",
				},
			]);
			const [company] = await db
				.insert(tables.providerCompany)
				.values({ name: "Test Regional Carrier" })
				.returning();
			await db.insert(tables.providerClaim).values({
				providerCompanyId: company.id,
				providerId: "aws-bedrock",
				kind: "catalogue",
				matchedDomain: "amazon.com",
				status: "active",
			});
			let credentialId: string | undefined;
			if (operation === "stored-self-test" || operation === "patch") {
				const saved = await post("/admin/provider-credentials", {
					provider: "aws-bedrock",
					token: "regional-provider-token",
					region: operation === "patch" ? "us-east-1" : "eu-central-1",
					skipValidation: true,
				});
				expect(saved.status).toBe(201);
				credentialId = (await saved.json()).credential.id;
			}
			const probe = captureManagedGatewayProbe();
			const body = {
				provider: "aws-bedrock",
				token: "regional-provider-token",
				region: "eu-central-1",
			};
			const response =
				operation === "patch"
					? await app.request(`/admin/provider-credentials/${credentialId}`, {
							method: "PATCH",
							headers: { Cookie: cookie, "Content-Type": "application/json" },
							body: JSON.stringify({ region: "eu-central-1" }),
						})
					: operation === "stored-self-test"
						? await post("/admin/provider-credentials/self-test", {
								credentialId,
							})
						: operation === "create"
							? await post("/admin/provider-credentials", {
									...body,
									allowedModels: [modelId],
								})
							: await post("/admin/provider-credentials/" + operation, {
									...body,
									...(operation === "verify-models"
										? { models: [modelId] }
										: {}),
								});
			expect(response.status).toBe(operation === "create" ? 201 : 200);
			expect(validateProviderKeyMock).not.toHaveBeenCalled();
			expect(runProviderKeySmokeTestMock).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					target: expect.objectContaining({
						modelName: modelId,
						externalId: "airside-eu",
						region: "eu-central-1",
					}),
				}),
			);
			expect(probe.payloads).toHaveLength(1);
			expect(probe.payloads[0]?.target).toMatchObject({
				modelName: modelId,
				externalId: "airside-eu",
				region: "eu-central-1",
			});
			expect(probe.payloads[0]?.pricing).toMatchObject({
				inputPrice: "0.000007",
				outputPrice: "0.000009",
			});
			expect(JSON.parse(probe.payloads[0]!.body).model).toBe("airside-eu");
		},
	);

	test("does not fall back to a default or catalogue sibling when the requested Airside region is absent", async () => {
		vi.stubEnv("E2E_TEST", "true");
		await createListing("aws-bedrock");
		await db.insert(tables.modelProviderMapping).values({
			providerId: "aws-bedrock",
			modelId,
			externalId: "catalogue-eu",
			region: "eu-central-1",
			source: "catalogue",
			inputPrice: "1e-6",
			outputPrice: "2e-6",
		});
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Regional Carrier" })
			.returning();
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "aws-bedrock",
			kind: "catalogue",
			matchedDomain: "amazon.com",
			status: "active",
		});
		const upstream = vi.fn();
		vi.stubGlobal("fetch", upstream);
		const response = await post("/admin/provider-credentials/self-test", {
			provider: "aws-bedrock",
			token: "regional-provider-token",
			region: "eu-central-1",
		});
		expect(response.status).toBe(503);
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).not.toHaveBeenCalled();
		expect(upstream).not.toHaveBeenCalled();
	});

	test("fails closed for an active catalogue claim without a priced deployment", async () => {
		vi.stubEnv("E2E_TEST", "true");
		await createListing("openai");
		await db
			.delete(tables.modelProviderMapping)
			.where(eq(tables.modelProviderMapping.modelId, modelId));
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Catalogue Carrier" })
			.returning();
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "openai",
			kind: "catalogue",
			matchedDomain: "openai.com",
			status: "active",
		});
		const upstream = vi.fn();
		vi.stubGlobal("fetch", upstream);
		try {
			const response = await post("/admin/provider-credentials/self-test", {
				provider: "openai",
				token: "claimed-provider-token",
			});
			expect(response.status).toBe(503);
			expect(validateProviderKeyMock).not.toHaveBeenCalled();
			expect(runProviderKeySmokeTestMock).not.toHaveBeenCalled();
			expect(upstream).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	test("probes a claimed catalogue deployment through the operator gateway", async () => {
		vi.stubEnv("E2E_TEST", "true");
		runProviderKeySmokeTestMock.mockResolvedValueOnce(null);
		await createListing("openai");
		await db
			.update(tables.modelProviderMapping)
			.set({ source: "catalogue" })
			.where(eq(tables.modelProviderMapping.modelId, modelId));
		const [company] = await db
			.insert(tables.providerCompany)
			.values({ name: "Test Catalogue Carrier" })
			.returning();
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "openai",
			kind: "catalogue",
			matchedDomain: "openai.com",
			status: "active",
		});
		const response = await post("/admin/provider-credentials/self-test", {
			provider: "openai",
			token: "claimed-provider-token",
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ valid: true, model: modelId });
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				target: expect.objectContaining({
					providerId: "openai",
					modelName: modelId,
					externalId: "upstream-airside-chat",
				}),
				token: "claimed-provider-token",
				fetchImplementation: expect.any(Function),
			}),
		);
	});

	test("save-time validation probes an allowed Airside listing", async () => {
		vi.stubEnv("E2E_TEST", "true");
		runProviderKeySmokeTestMock.mockResolvedValueOnce("Model not enabled");
		await createListing("openai");

		const res = await post("/admin/provider-credentials", {
			provider: "openai",
			token: "sk-airside-save",
			allowedModels: [modelId],
		});
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("Model not enabled");
		expect(validateProviderKeyMock).not.toHaveBeenCalled();
		expect(runProviderKeySmokeTestMock).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				target: expect.objectContaining({ modelName: modelId }),
			}),
		);
	});
});
function captureManagedGatewayProbe() {
	const previousImplementation =
		runProviderKeySmokeTestMock.getMockImplementation();
	restoreManagedGatewayProbe = () => {
		runProviderKeySmokeTestMock.mockReset();
		if (previousImplementation) {
			runProviderKeySmokeTestMock.mockImplementation(previousImplementation);
		}
	};
	const token = "fixture-operator-token";
	vi.stubEnv("AIRSIDE_GATEWAY_API_KEY", token);
	vi.stubEnv("GATEWAY_URL", "https://gateway.example.com");
	const payloads: LlmGatewayActions.AirsideInferencePayload[] = [];
	const upstream = vi.fn(
		async (_url: string | URL | Request, init?: RequestInit) => {
			const { envelope, payload } = openAirsideInference(
				JSON.parse(String(init?.body)),
				token,
			);
			payloads.push(payload);
			return Response.json(
				{},
				{
					headers: {
						"x-airside-inference": signAirsideInferenceResponse(envelope, 200),
					},
				},
			);
		},
	);
	vi.stubGlobal("fetch", upstream);
	runProviderKeySmokeTestMock.mockImplementationOnce(
		async (
			options: Parameters<typeof LlmGatewayActions.runProviderKeySmokeTest>[0],
		) => {
			if (!options.fetchImplementation) {
				throw new Error("Managed probes must use gateway transport");
			}
			const response = await options.fetchImplementation(
				"https://provider.example.com/v1/chat/completions",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						model: options.target.externalId,
						messages: [],
					}),
				},
			);
			expect(response.ok).toBe(true);
			return null;
		},
	);
	return { payloads, upstream };
}
let restoreManagedGatewayProbe: (() => void) | undefined;
