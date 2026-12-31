import { createEmailVerificationToken } from "better-auth/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiAuth } from "@/auth/config.js";
import { app } from "@/index.js";
import { resolveVerificationCredential } from "@/lib/model-verification.js";
import { resetModelSearchRowsMemo } from "@/routes/internal-models.js";
import { whileSwitchingOff } from "@/testing-credential-lock.js";
import { buildPdf } from "@/testing-pdf.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as discordUtils from "@/utils/discord.js";
import * as emailUtils from "@/utils/email.js";

import {
	encryptProviderKeyForStorage,
	IMAGE_URL_PROBE,
	INLINE_IMAGE_PROBE,
	readProviderKey,
	openAirsideInference,
	signAirsideInferenceResponse,
	syncAirsideModelMetadata,
} from "@llmgateway/actions";
import {
	db,
	eq,
	getEffectiveDiscount,
	inArray,
	sql,
	tables,
} from "@llmgateway/db";
import {
	getReferenceContextSize,
	getReferenceMaxOutput,
	models as catalogueModels,
	REASONING_EFFORTS,
	type ModelDefinition,
	type ProviderApiFormat,
	type ToolChoiceMode,
	type WebSearchFormat,
} from "@llmgateway/models";
import { REFUSED_URL_MESSAGE } from "@llmgateway/shared";

import type { ProviderModelVerificationCheck } from "@llmgateway/db";

// Website verification resolves a real TXT record; the zone under test is
// this map. An unlisted name behaves like NXDOMAIN, which is what an
// unpublished record looks like to the resolver.
const txtRecords = new Map<string, string[][]>();
// getaddrinfo code every A/AAAA lookup fails with; tests swap it to exercise
// the guard's "missing record" and "resolver outage" paths.
let lookupErrorCode = "ENOTFOUND";

vi.mock("node:dns/promises", () => ({
	lookup: async (hostname: string) => {
		throw Object.assign(
			new Error(`getaddrinfo ${lookupErrorCode} ${hostname}`),
			{ code: lookupErrorCode },
		);
	},
	Resolver: class {
		async resolveTxt(name: string) {
			const found = txtRecords.get(name);
			if (!found) {
				throw Object.assign(new Error("queryTxt ENOTFOUND"), {
					code: "ENOTFOUND",
				});
			}
			return found;
		}
	},
}));

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;
const originalListingPriceId = process.env.AIRSIDE_LISTING_PRICE_ID;

async function setUserEmail(email: string) {
	await db
		.update(tables.user)
		.set({ email })
		.where(eq(tables.user.id, "test-user-id"));
}

const carrierProfile = {
	website: "https://acme-sky.ai",
	privacyPolicyUrl: "https://acme-sky.ai/privacy",
	termsUrl: "https://acme-sky.ai/terms",
};

function json(cookie: string, body?: unknown, method = "POST") {
	return {
		method,
		headers: { Cookie: cookie, "Content-Type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	};
}

async function createCompany(cookie: string, name = "Mistral Ops") {
	const res = await app.request(
		"/airside/companies",
		json(cookie, { name, website: "https://mistral.ai", acceptTerms: true }),
	);
	expect(res.status).toBe(201);
	const body = await res.json();
	return body.company as { id: string };
}

async function historyItems(cookie: string, companyId: string, query = "") {
	const response = await app.request(
		`/airside/filings?providerCompanyId=${companyId}${query}`,
		{ headers: { Cookie: cookie } },
	);
	expect(response.status).toBe(200);
	return (await response.json()).items;
}

async function claimProvider(
	cookie: string,
	providerCompanyId: string,
	providerId = "mistral",
) {
	const res = await app.request(
		"/airside/claims",
		json(cookie, { providerCompanyId, providerId }),
	);
	expect(res.status).toBe(201);
	const { claim } = await res.json();
	await seedCarrierKey(claim.id, providerId);
	return claim as {
		id: string;
		providerId: string;
		status: string;
	};
}

async function recordInferenceProofs(draftModelId: string) {
	const time = Date.now();
	await db.insert(tables.providerInferenceProof).values(
		(["passed", "inconclusive", "passed", "passed"] as const).map(
			(status, i) => ({
				id: crypto.randomUUID(),
				draftModelId,
				checkpoint: "fixture@v1",
				commitment: (i === 2 ? "b" : "a").repeat(64),
				createdAt: new Date(time - [0, 1000, 2000, 90_000_000][i]),
				completedAt: new Date(time),
				status,
				probeCount: 31,
				verdict: "only for the operator",
			}),
		),
	);

	return {
		status: "passed",
		checkpoint: "fixture@v1",
		commitment: "a".repeat(64),
		createdAt: new Date(time).toISOString(),
		proofLatencyMs: null,
		passed: 1,
		total: 2,
		probeCount: 31,
	};
}

// A passed preflight proving anything the model could claim, for tests that
// edit or relist a listing but aren't about the preflight gate itself.
async function passPreflight(
	modelId: string,
	overrides: {
		webSearchFormat?: WebSearchFormat;
		supportedToolChoices?: ToolChoiceMode[] | null;
	} = {},
) {
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: modelId } },
	});
	await db.insert(tables.providerModelVerification).values({
		id: `verification-${crypto.randomUUID()}`,
		providerCompanyId: model!.providerCompanyId,
		draftModelId: modelId,
		requestedBy: "test-user-id",
		target: {
			gatewayExecutionVersion: 1,
			...(await verificationIdentity(model!.providerId, model!.modelName)),
			providerId: model!.providerId,
			modelName: model!.modelName,
			externalId: model!.externalId,
			apiFormat: model!.apiFormat ?? "openai-chat-completions",
			streaming: true,
			vision: true,
			audio: true,
			tools: true,
			supportedToolChoices: null,
			jsonOutput: true,
			jsonOutputSchema: true,
			reasoning: true,
			reasoningMaxTokens: true,
			reasoningEfforts: [...REASONING_EFFORTS],
			webSearch: true,
			contextSize: 100_000_000,
			maxOutput: 100_000_000,
			...overrides,
		},
		checks: [
			{ id: "basic", label: "Basic completion", status: "passed" },
			{
				id: "message_content",
				label: "Message content compatibility",
				status: "passed",
			},
			{ id: "post_quantum_tls", label: "Post-quantum TLS", status: "passed" },
		],
		status: "passed",
		completedAt: new Date(),
	});
}

// Fast-path activation for tests that aren't about the review flow itself —
// the admin approval endpoints get their own lifecycle test below.
async function activateClaim(providerId = "mistral") {
	await db
		.update(tables.providerClaim)
		.set({ status: "active" })
		.where(eq(tables.providerClaim.providerId, providerId));
}

// Fast-path for tests that aren't about the fare-change approval flow itself.
async function setRoutingSettings(
	providerCompanyId: string,
	providerId: string,
	discountPercent: number,
	marginPercent: number,
) {
	await db
		.insert(tables.providerRoutingSettings)
		.values({
			providerCompanyId,
			providerId,
			discountPercent: String(discountPercent),
			marginPercent: String(marginPercent),
		})
		.onConflictDoUpdate({
			target: tables.providerRoutingSettings.providerId,
			targetWhere: sql`model_id IS NULL`,
			set: {
				providerCompanyId,
				discountPercent: String(discountPercent),
				marginPercent: String(marginPercent),
			},
		});
}

// A second account sharing the fixture password, for crew/membership tests.
async function createSecondUser(email: string) {
	const id = `crew-${email.replace(/[^a-z0-9]/gi, "-")}`;
	await db.insert(tables.user).values({
		id,
		name: "Crew Member",
		email,
		emailVerified: true,
	});
	await db.insert(tables.account).values({
		id: `${id}-account`,
		providerId: "credential",
		accountId: id,
		userId: id,
		password:
			"c11ef27a7f9264be08db228ebb650888:a4d985a9c6bd98608237fd507534424950aa7fc255930d972242b81cbe78594f8568feb0d067e95ddf7be242ad3e9d013f695f4414fce68bfff091079f1dc460",
	});
	return await signInSecondUser(email);
}

async function signInSecondUser(email: string) {
	const auth = await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email, password: "admin@example.com1A" }),
	});
	expect(auth.status).toBe(200);
	return auth.headers.get("set-cookie")!;
}

async function createModel(
	cookie: string,
	providerCompanyId: string,
	overrides: Record<string, unknown> = {},
	verifiedPromptCaching?: boolean,
) {
	const { providerApiKey, proofChecks, ...metadata } = overrides;
	const body: Record<string, unknown> = {
		providerCompanyId,
		providerId: "mistral",
		modelName: "mistral-large-3",
		displayName: "Mistral Large 3",
		family: "mistral",
		contextSize: 256000,
		streaming: true,
		tools: true,
		pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
		...metadata,
	};
	let verificationId = `verification-${crypto.randomUUID()}`;
	const proof = {
		id: verificationId,
		providerCompanyId,
		requestedBy: "test-user-id",
		target: {
			gatewayExecutionVersion: 1 as const,
			...(await verificationIdentity(
				String(body.providerId),
				String(body.modelName),
			)),
			providerId: String(body.providerId),
			modelName: String(body.modelName),
			externalId: String(body.externalId ?? body.modelName),
			apiFormat:
				typeof body.apiFormat === "string"
					? (body.apiFormat as ProviderApiFormat)
					: "openai-chat-completions",
			streaming: body.streaming !== false,
			vision: body.vision === true,
			audio: body.audio === true,
			tools: body.tools === true,
			supportedToolChoices: Array.isArray(body.supportedToolChoices)
				? (body.supportedToolChoices as ToolChoiceMode[])
				: null,
			jsonOutput: body.jsonOutput === true,
			jsonOutputSchema: body.jsonOutputSchema === true,
			reasoning: body.reasoning === true,
			reasoningMaxTokens: body.reasoningMaxTokens === true,
			reasoningEfforts: Array.isArray(body.reasoningEfforts)
				? body.reasoningEfforts.filter(
						(effort): effort is string => typeof effort === "string",
					)
				: null,
			webSearch: body.webSearch === true,
			webSearchFormat:
				typeof body.webSearchFormat === "string"
					? (body.webSearchFormat as WebSearchFormat)
					: null,
			contextSize:
				typeof body.contextSize === "number" ? body.contextSize : null,
			maxOutput: typeof body.maxOutput === "number" ? body.maxOutput : null,
			promptCaching:
				verifiedPromptCaching ??
				(body.pricing as { cachedInputPrice?: string }).cachedInputPrice !==
					undefined,
			...(body.decisions === true ? { decisions: true } : {}),
		},
		checks: [
			{ id: "basic", label: "Basic completion", status: "passed" as const },
			{
				id: "message_content",
				label: "Message content compatibility",
				status: "passed" as const,
			},
			{
				id: "post_quantum_tls",
				label: "Post-quantum TLS",
				status: "passed" as const,
			},
			...((proofChecks as ProviderModelVerificationCheck[] | undefined) ?? []),
		],
		status: "passed" as const,
		completedAt: new Date(),
	};
	if (body.providerId === "acme-sky") {
		const {
			providerKeyId: _providerKeyId,
			credentialFingerprint: _credentialFingerprint,
			gatewayExecutionVersion: _gatewayExecutionVersion,
			...target
		} = proof.target;
		const queued = await app.request(
			"/airside/model-verifications",
			json(cookie, {
				...target,
				providerCompanyId,
				pricing: body.pricing,
				...(typeof providerApiKey === "string" ? { providerApiKey } : {}),
			}),
		);
		if (queued.status !== 202) {
			return queued;
		}
		verificationId = (await queued.json()).verification.id;
		const queuedRow = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: verificationId } },
		});
		await db
			.update(tables.providerModelVerification)
			.set({
				target: { ...queuedRow!.target, gatewayExecutionVersion: 1 },
				checks: proof.checks,
				status: "passed",
				completedAt: new Date(),
			})
			.where(eq(tables.providerModelVerification.id, verificationId));
	} else {
		await db.insert(tables.providerModelVerification).values(proof);
	}
	const res = await app.request(
		"/airside/models",
		json(cookie, {
			...body,
			verificationId,
		}),
	);
	return res;
}

describe("airside provider portal", () => {
	let cookie: string;

	it("notifies committed review filings without notifying rejected or no-op submissions", async () => {
		const company = await createCompany(cookie);
		await setUserEmail("ops@mistral.ai");
		const claim = await claimProvider(cookie, company.id);
		const notify = vi.mocked(discordUtils.notifyAirsideFiling);
		expect(notify).toHaveBeenLastCalledWith({
			kind: "claim",
			id: claim.id,
			providerId: "mistral",
		});
		await activateClaim();
		const branding = await app.request(
			`/airside/claims/${claim.id}`,
			json(cookie, { name: "Test Carrier" }, "PATCH"),
		);
		expect(branding.status).toBe(200);
		expect(notify).toHaveBeenLastCalledWith({
			kind: "branding",
			id: claim.id,
			providerId: "mistral",
		});
		const created = await createModel(cookie, company.id);
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(notify).toHaveBeenLastCalledWith({
			kind: "initial",
			id: model.pendingFiling.id,
			providerId: "mistral",
			modelName: "mistral-large-3",
		});
		expect(
			await db.query.providerPriceFiling.findFirst({
				where: { id: { eq: model.pendingFiling.id } },
			}),
		).toBeDefined();
		const calls = notify.mock.calls.length;
		const duplicate = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "3e-6", outputPrice: "7e-6" }),
		);
		expect(duplicate.status).toBe(409);
		expect(notify).toHaveBeenCalledTimes(calls);
		await db
			.update(tables.providerPriceFiling)
			.set({ status: "approved" })
			.where(eq(tables.providerPriceFiling.id, model.pendingFiling.id));
		await db
			.update(tables.providerDraftModel)
			.set({ status: "active" })
			.where(eq(tables.providerDraftModel.id, model.id));
		await passPreflight(model.id);
		const changed = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { tools: false }, "PATCH"),
		);
		expect(changed.status).toBe(200);
		const metadata = (await changed.json()).model.pendingFiling;
		expect(notify).toHaveBeenLastCalledWith({
			kind: "metadata",
			id: metadata.id,
			providerId: "mistral",
			modelName: "mistral-large-3",
		});
		const replacement = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { tools: false, maxOutput: 4096 }, "PATCH"),
		);
		expect(replacement.status).toBe(200);
		expect(notify).toHaveBeenCalledTimes(calls + 2);
		await db
			.update(tables.providerPriceFiling)
			.set({ status: "rejected" })
			.where(eq(tables.providerPriceFiling.id, metadata.id));
		const unchanged = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { tools: true }, "PATCH"),
		);
		expect(unchanged.status).toBe(200);
		expect(notify).toHaveBeenCalledTimes(calls + 2);
		const price = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "3e-6", outputPrice: "7e-6" }),
		);
		expect(price.status).toBe(201);
		expect(notify).toHaveBeenLastCalledWith({
			kind: "update",
			id: (await price.json()).filing.id,
			providerId: "mistral",
			modelName: "mistral-large-3",
		});
		const routing = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.05,
					marginPercent: 0.3,
				},
				"PUT",
			),
		);
		expect(routing.status).toBe(201);
		expect(notify).toHaveBeenLastCalledWith({
			kind: "routing",
			id: (await routing.json()).filing.id,
			providerId: "mistral",
			modelName: null,
		});
	});

	it("offers canonical identities without flattening tiered or retired rates", async () => {
		const response = await app.request(
			"/airside/catalogue",
			json(cookie, undefined, "GET"),
		);
		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			models: Array<{
				id: string;
				family: string;
				prices: Array<{
					providerId: string;
					inputPrice: string;
					outputPrice: string;
				}>;
			}>;
		};
		const oss = data.models.find((model) => model.id === "gpt-oss-20b");
		expect(oss?.family).toBe("openai");
		const groqOss = catalogueModels
			.find((model) => model.id === "gpt-oss-20b")
			?.providers.find((provider) => provider.providerId === "groq");
		expect(oss?.prices).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					providerId: "groq",
					inputPrice: groqOss?.inputPrice,
					outputPrice: groqOss?.outputPrice,
				}),
			]),
		);
		expect(
			oss?.prices.some((price) => price.providerId === "together-ai"),
		).toBe(false);
		const tiered = data.models.find((model) => model.id === "gemini-2.5-pro");
		expect(
			tiered?.prices.some((price) => price.providerId === "google-ai-studio"),
		).toBe(false);
	});

	it("hides removed catalogue providers without deleting history", async () => {
		await db
			.insert(tables.provider)
			.values([
				{ id: "retired-catalogue", name: "Retired Carrier", description: "" },
				{ id: "mistral", name: "Mistral", description: "" },
			])
			.onConflictDoNothing();
		const response = await app.request("/internal/providers");
		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			providers: Array<{ id: string }>;
		};
		const ids = data.providers.map((provider) => provider.id);
		expect(ids).toContain("mistral");
		expect(ids).not.toContain("retired-catalogue");
		resetModelSearchRowsMemo();
		for (const query of ["Retired Carrier", "Mistral"]) {
			const search = await app.request(
				`/internal/models/search?q=${encodeURIComponent(query)}`,
			);
			expect(search.status).toBe(200);
			const result = (await search.json()) as {
				providers: Array<{ id: string }>;
			};
			const providerIds = result.providers.map((provider) => provider.id);
			expect(providerIds).not.toContain("retired-catalogue");
			if (query === "Mistral") {
				expect(providerIds).toContain("mistral");
			}
		}
		expect(
			await db.query.provider.findFirst({
				where: { id: { eq: "retired-catalogue" } },
			}),
		).toMatchObject({ status: "active" });
	});

	beforeEach(async () => {
		vi.spyOn(emailUtils, "sendTransactionalEmail").mockResolvedValue(true);
		vi.spyOn(discordUtils, "notifyAirsideFiling").mockResolvedValue(undefined);
		cookie = await createTestUser();
	});

	afterEach(async () => {
		resetModelSearchRowsMemo();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		if (originalAdminEmails === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		}
		if (originalListingPriceId === undefined) {
			delete process.env.AIRSIDE_LISTING_PRICE_ID;
		} else {
			process.env.AIRSIDE_LISTING_PRICE_ID = originalListingPriceId;
		}
		// Only remove catalogue rows this spec materialized. Mapping source is
		// the ownership marker; family remains the model's real taxonomy.
		const airsideMappings = await db.query.modelProviderMapping.findMany({
			where: { source: { eq: "airside" } },
			columns: { modelId: true },
		});
		if (airsideMappings.length > 0) {
			const ids = [
				...new Set(airsideMappings.map((mapping) => mapping.modelId)),
			];
			await db
				.delete(tables.modelProviderMapping)
				.where(eq(tables.modelProviderMapping.source, "airside"));
			for (const id of ids) {
				const remaining = await db.query.modelProviderMapping.findFirst({
					where: { modelId: { eq: id } },
					columns: { id: true },
				});
				if (!remaining) {
					await db.delete(tables.model).where(eq(tables.model.id, id));
				}
			}
		}
		await db
			.delete(tables.provider)
			.where(
				inArray(tables.provider.id, [
					"mistral",
					"acme-sky",
					"retired-catalogue",
					"kinds-alone",
					"kinds-old",
					"kinds-stray",
					"kinds-replaced",
					"kinds-replaced-list",
					"kinds-picked",
					"kinds-locked",
					"kinds-relinked",
					"kinds-discarded",
				]),
			);
		await deleteAll();
	});

	it("rejects unauthenticated requests", async () => {
		expect((await app.request("/airside/companies")).status).toBe(401);
	});

	it("creates and lists provider companies", async () => {
		const company = await createCompany(cookie);
		const res = await app.request("/airside/companies", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.companies).toHaveLength(1);
		expect(body.companies[0]).toMatchObject({
			id: company.id,
			name: "Mistral Ops",
			role: "owner",
			claims: [],
		});
	});

	it("requires accepting the Airside terms to create a company", async () => {
		for (const acceptTerms of [undefined, false]) {
			const res = await app.request(
				"/airside/companies",
				json(cookie, { name: "No Terms Inc", acceptTerms }),
			);
			expect(res.status).toBe(400);
		}
		const created = await app.request(
			"/airside/companies",
			json(cookie, { name: "Terms Inc", acceptTerms: true }),
		);
		expect(created.status).toBe(201);
		const { company } = await created.json();
		expect(company.termsAcceptedAt).toEqual(expect.any(String));
		const row = await db.query.providerCompany.findFirst({
			where: { id: { eq: company.id } },
		});
		expect(row?.termsAcceptedBy).toBe("test-user-id");
	});

	it("records terms acceptance for an existing company", async () => {
		const company = await createCompany(cookie);
		await db
			.update(tables.providerCompany)
			.set({ termsAcceptedAt: null, termsAcceptedBy: null })
			.where(eq(tables.providerCompany.id, company.id));
		const list = async () =>
			(
				await (
					await app.request("/airside/companies", {
						headers: { Cookie: cookie },
					})
				).json()
			).companies[0];
		expect((await list()).termsAcceptedAt).toBeNull();

		const other = await createSecondUser("outsider@example.com");
		const foreign = await app.request(
			`/airside/companies/${company.id}/accept-terms`,
			json(other),
		);
		expect(foreign.status).toBe(404);

		const accepted = await app.request(
			`/airside/companies/${company.id}/accept-terms`,
			json(cookie),
		);
		expect(accepted.status).toBe(200);
		const { termsAcceptedAt } = await accepted.json();
		expect((await list()).termsAcceptedAt).toBe(termsAcceptedAt);

		await db.insert(tables.providerCompanyMember).values({
			providerCompanyId: company.id,
			userId: "crew-outsider-example-com",
			role: "member",
		});
		const repeat = await app.request(
			`/airside/companies/${company.id}/accept-terms`,
			json(other),
		);
		expect(repeat.status).toBe(200);
		expect((await repeat.json()).termsAcceptedAt).toBe(termsAcceptedAt);
		const row = await db.query.providerCompany.findFirst({
			where: { id: { eq: company.id } },
		});
		expect(row?.termsAcceptedAt?.toISOString()).toBe(termsAcceptedAt);
		expect(row?.termsAcceptedBy).toBe("test-user-id");
	});

	it("fills catalogue claim profiles from the catalogue", async () => {
		await setUserEmail("ops@mistral.ai");
		const claimable = await app.request("/airside/claimable", {
			headers: { Cookie: cookie },
		});
		const mistral = (await claimable.json()).providers.find(
			(p: { providerId: string }) => p.providerId === "mistral",
		);
		expect(mistral.profileDefaults).toEqual(
			expect.objectContaining({
				website: expect.any(String),
				privacyPolicyUrl: expect.any(String),
				termsUrl: expect.any(String),
			}),
		);
		expect(mistral.profileDefaults).toHaveProperty("statusPageUrl");

		const company = await createCompany(cookie);
		const res = await app.request(
			"/airside/claims",
			json(cookie, {
				providerCompanyId: company.id,
				providerId: "mistral",
				profile: { statusPageUrl: "https://status.mistral.ai" },
			}),
		);
		expect(res.status).toBe(201);
		const { claim } = await res.json();
		expect(claim.profileMissing).toEqual([]);
		expect(claim.profile).toMatchObject({
			website: mistral.profileDefaults.website,
			termsUrl: mistral.profileDefaults.termsUrl,
			statusPageUrl: "https://status.mistral.ai",
		});
	});

	it("keeps cleared catalogue links cleared and the reviewed data policy", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const created = await app.request(
			"/airside/claims",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		expect(created.status).toBe(201);
		const { claim } = await created.json();
		const reviewed = claim.profile;
		expect(reviewed).toMatchObject({
			website: "https://mistral.ai",
			statusPageUrl: "https://status.mistral.ai",
			legalEntity: "Mistral AI",
			headquarters: "FR",
		});
		for (const key of claim.profileRecommendedMissing) {
			expect(["statusPageUrl", "legalEntity", "headquarters"]).toContain(key);
		}
		const patch = async (body: Record<string, unknown>) =>
			await app.request(
				`/airside/claims/${claim.id}/profile`,
				json(cookie, body, "PATCH"),
			);

		expect((await patch({ apiTraining: false })).status).toBe(400);
		expect((await patch({ retentionPeriod: null })).status).toBe(400);

		const cleared = await patch({
			statusPageUrl: null,
			legalEntity: "Mistral AI SAS",
		});
		expect(cleared.status).toBe(200);
		const saved = (await cleared.json()).claim;
		expect(saved.profile).toEqual({
			...reviewed,
			statusPageUrl: null,
			legalEntity: "Mistral AI SAS",
		});
		expect(saved.profileRecommendedMissing).toContain("statusPageUrl");

		const listedCompany = (
			await (
				await app.request("/airside/companies", {
					headers: { Cookie: cookie },
				})
			).json()
		).companies[0];
		expect(listedCompany.claims[0].profile.statusPageUrl).toBeNull();

		await activateClaim();
		await db
			.insert(tables.provider)
			.values({ id: "mistral", name: "Mistral", description: "" })
			.onConflictDoNothing();
		const listed = (
			await (await app.request("/internal/providers")).json()
		).providers.find((p: { id: string }) => p.id === "mistral");
		expect(listed.airsideProfile).toEqual({
			website: reviewed.website,
			statusPageUrl: null,
			termsUrl: reviewed.termsUrl,
			privacyPolicyUrl: reviewed.privacyPolicyUrl,
			legalEntity: "Mistral AI SAS",
			headquarters: "FR",
			dataPolicy: null,
			compliance: null,
		});
	});

	it("credits the last reviewed report even when the first uploader's clock is ahead", async () => {
		const company = await createCompany(cookie);
		const crew = await createSecondUser("audits@example.com");
		await db.insert(tables.providerCompanyMember).values({
			providerCompanyId: company.id,
			userId: "crew-audits-example-com",
			role: "member",
		});
		const attested = {
			legalEntity: "Example",
			headquarters: "NL",
			apiTraining: false,
			promptLogging: false,
			retentionPeriod: "None",
			gdpr: null,
			soc2: 2 as const,
			iso27001: true,
			hipaa: null,
		};
		const [claim] = await db
			.insert(tables.providerClaim)
			.values({
				providerCompanyId: company.id,
				providerId: "audit-clock",
				matchedDomain: "example.com",
				kind: "custom",
				status: "active",
				...attested,
				iso27001: null,
			})
			.returning();
		const upload = async (session: string, kind: string, fields = {}) => {
			const response = await app.request(
				`/airside/claims/${claim.id}/profile`,
				json(
					session,
					{
						...fields,
						auditReports: {
							[kind]: {
								fileName: "report.pdf",
								contentBase64: buildPdf([[kind]]).toString("base64"),
							},
						},
					},
					"PATCH",
				),
			);
			expect(response.status).toBe(200);
			return (await response.json()).claim.auditReports as {
				id: string;
				kind: string;
				uploadedAt: string;
			}[];
		};
		try {
			vi.setSystemTime(new Date(Date.now() + 60_000));
			await upload(cookie, "soc2_type2");
		} finally {
			vi.useRealTimers();
		}
		const reports = await upload(crew, "iso27001", { iso27001: true });
		expect(reports).toHaveLength(2);
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		const issued = await app.request(
			`/admin/airside/claims/${claim.id}/certification`,
			json(cookie, {
				attested,
				reviewNote: "Both reviewed",
				auditReportIds: reports.map((report) => report.id),
			}),
		);
		expect(issued.status).toBe(200);
		const [item] = await historyItems(
			crew,
			company.id,
			"&type=certification&status=approved",
		);
		expect(item.requestedBy).toBe("Crew Member");
		expect(new Date(item.requestedAt).toISOString()).toBe(
			reports.find((r) => r.kind === "iso27001")!.uploadedAt,
		);
	});

	it("lets catalogue carriers declare their own certifications", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const created = await app.request(
			"/airside/claims",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		expect(created.status).toBe(201);
		const { claim } = await created.json();
		const reviewed = claim.profile;
		expect(reviewed).toMatchObject({ gdpr: true, soc2: 2, iso27001: true });
		const patch = async (body: Record<string, unknown>) =>
			await app.request(
				`/airside/claims/${claim.id}/profile`,
				json(cookie, body, "PATCH"),
			);
		await activateClaim();
		await db
			.insert(tables.provider)
			.values({ id: "mistral", name: "Mistral", description: "" })
			.onConflictDoNothing();
		const listed = async () =>
			(await (await app.request("/internal/providers")).json()).providers.find(
				(p: { id: string }) => p.id === "mistral",
			);
		const facts = async () =>
			(
				await (await app.request("/internal/provider-facts")).json()
			).providers.find((p: { id: string }) => p.id === "mistral");

		const declared = await patch({
			soc2: 1,
			iso27001: false,
			auditReports: {
				soc2_type1: {
					fileName: "type-1.pdf",
					contentBase64: buildPdf([["Type I"]]).toString("base64"),
				},
			},
		});
		expect(declared.status).toBe(200);
		expect((await declared.json()).claim.profile).toEqual({
			...reviewed,
			soc2: 1,
			iso27001: false,
		});
		expect((await listed()).airsideProfile.compliance).toEqual({
			gdpr: null,
			soc2: 1,
			iso27001: false,
			hipaa: null,
		});
		expect((await facts()).dataPolicy.hipaa).toBeUndefined();

		const hipaa = await patch({ hipaa: true });
		expect(hipaa.status).toBe(200);
		expect((await hipaa.json()).claim.profile.hipaa).toBe(true);
		expect((await listed()).airsideProfile.compliance.hipaa).toBe(true);
		expect((await facts()).dataPolicy.hipaa).toBe(true);
		expect((await patch({ hipaa: null })).status).toBe(200);
		expect((await facts()).dataPolicy).toMatchObject({
			apiTraining: false,
			gdpr: true,
			soc2: 1,
			iso27001: false,
		});

		expect((await patch({ soc2: 0 })).status).toBe(200);
		expect((await facts()).dataPolicy.soc2).toBeNull();

		const restored = await patch({ soc2: null, iso27001: null });
		expect(restored.status).toBe(200);
		expect((await restored.json()).claim.profile).toEqual(reviewed);
		expect((await listed()).airsideProfile.compliance).toBeNull();
		expect((await facts()).dataPolicy).toMatchObject({
			soc2: 2,
			iso27001: true,
		});
	});

	it("rejects listings whose model id is not catalogue-style", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const listed = await createModel(cookie, company.id, {
			modelName: "deepseek/DeepSeek V4.1 Flash",
		});
		expect(listed.status).toBe(400);
		expect((await listed.json()).message).toContain("deepseek-v4.1-flash");

		const queued = await app.request(
			"/airside/model-verifications",
			json(cookie, {
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "Mistral Large 3",
				pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
			}),
		);
		expect(queued.status).toBe(400);
		expect((await queued.json()).message).toContain("mistral-large-3");
	});

	it("rejects listings named after a virtual model alias", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const listed = await createModel(cookie, company.id, {
			modelName: "deepseek-v4.1-flash-latest",
		});
		expect(listed.status).toBe(400);
		expect((await listed.json()).message).toContain("is a virtual alias");
	});

	it("requires a verified email for company creation", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, "test-user-id"));
		const res = await app.request(
			"/airside/companies",
			json(cookie, { name: "Unverified Inc", acceptTerms: true }),
		);
		expect(res.status).toBe(403);
	});

	it("lists claimable providers matched by email domain", async () => {
		// admin@example.com matches no catalogue provider.
		const none = await app.request("/airside/claimable", {
			headers: { Cookie: cookie },
		});
		expect((await none.json()).providers).toEqual([]);

		await setUserEmail("ops@mistral.ai");
		const res = await app.request("/airside/claimable", {
			headers: { Cookie: cookie },
		});
		const body = await res.json();
		expect(body.emailDomain).toBe("mistral.ai");
		expect(body.providers).toEqual([
			expect.objectContaining({
				providerId: "mistral",
				claimed: false,
				claimedByMyCompany: false,
				myClaimStatus: null,
			}),
		]);
	});

	it("pages filings exactly once across sources that share a timestamp and refuses other companies", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const otherCookie = await createSecondUser("not-crew@example.com");
		const sameTime = new Date("2025-01-01T00:00:00.123Z");
		await db.insert(tables.providerRoutingFiling).values(
			["history-fare-a", "history-fare-b"].map((id) => ({
				id,
				providerCompanyId: company.id,
				providerId: "mistral",
				discountPercent: "0.15",
				marginPercent: "0.35",
				status: "approved" as const,
				createdAt: sameTime,
				reviewedAt: sameTime,
				reviewedBy: "internal reviewer id",
				requestedBy: "test-user-id",
				autoApproved: true,
			})),
		);
		await db.insert(tables.providerApprovalHistory).values({
			id: "history-branding-c",
			subjectId: "claim-fixture",
			providerCompanyId: company.id,
			providerId: "mistral",
			type: "branding",
			status: "pending",
			requestedAt: sameTime,
			requestedBy: "test-user-id",
			oldValue: { name: "Old" },
			newValue: { name: "New" },
		});
		const url = `/airside/filings?providerCompanyId=${company.id}&limit=1`;
		const first = await app.request(url, { headers: { Cookie: cookie } });
		expect(first.status).toBe(200);
		const seen = [];
		let page = await first.json();
		for (let i = 0; i < 3; i++) {
			expect(page.items).toHaveLength(1);
			seen.push(page.items[0].id);
			if (i === 2) {
				expect(page.nextCursor).toBeNull();
			} else {
				expect(page.nextCursor).toEqual(expect.any(String));
				page = await (
					await app.request(`${url}&cursor=${page.nextCursor}`, {
						headers: { Cookie: cookie },
					})
				).json();
			}
		}
		expect(seen).toEqual([
			"history:history-branding-c",
			"fare:history-fare-b",
			"fare:history-fare-a",
		]);
		expect(page.items[0]).toMatchObject({
			decisionMode: "automatic",
			note: null,
			decidedBy: null,
			newValue: { landingFee: "0.35" },
		});
		expect(JSON.stringify(page)).not.toMatch(
			/internal reviewer id|discountPercent|marginPercent|ops@mistral/,
		);
		expect(
			await historyItems(cookie, company.id, "&from=2025-01-01T00:00:01Z"),
		).toEqual([]);
		expect(
			(await app.request(`${url}&cursor=bad`, { headers: { Cookie: cookie } }))
				.status,
		).toBe(400);
		expect(
			(await app.request(url, { headers: { Cookie: otherCookie } })).status,
		).toBe(404);
		await db.insert(tables.providerCompanyMember).values({
			providerCompanyId: company.id,
			userId: "crew-not-crew-example-com",
			role: "member",
		});
		expect(await historyItems(otherCookie, company.id)).toHaveLength(3);
	});

	it("keeps an archived filing on the same side of a cursor", async () => {
		const company = await createCompany(cookie);
		for (const suffix of ["a", "b"]) {
			const id = `archive-model-${suffix}`;
			await db.insert(tables.providerDraftModel).values({
				id,
				providerCompanyId: company.id,
				providerId: "demo-history-carrier",
				modelName: id,
				externalId: id,
			});
			await db.insert(tables.providerPriceFiling).values({
				id: `archive-filing-${suffix}`,
				providerCompanyId: company.id,
				draftModelId: id,
				kind: "initial",
				inputPrice: "1e-6",
				outputPrice: "2e-6",
				createdAt: sql`timestamp '2025-01-01 00:00:00.123456'`,
			});
		}
		const url = `/airside/filings?providerCompanyId=${company.id}&type=listing&limit=1`;
		const headers = { Cookie: cookie };
		const before = await (await app.request(url, { headers })).json();
		expect(before.items[0].id).toBe("price:archive-filing-b");
		const deletion = await app.request("/airside/models/archive-model-b", {
			method: "DELETE",
			headers,
		});
		expect(deletion.status).toBe(200);
		const after = await (
			await app.request(`${url}&cursor=${before.nextCursor}`, { headers })
		).json();
		expect(after.items[0].id).toBe("price:archive-filing-a");
		expect(after.nextCursor).toBeNull();
		expect(
			await historyItems(cookie, company.id, "&type=listing&status=withdrawn"),
		).toEqual([
			expect.objectContaining({
				id: "price:archive-filing-b",
				decidedAt: expect.any(String),
			}),
		]);
	});

	it("records direct company website changes and owner transfers for the crew", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		const company = await createCompany(cookie);
		const newOwner = "next-owner@example.com";
		await createSecondUser(newOwner);
		const website = await app.request(
			`/admin/airside/companies/${company.id}`,
			json(cookie, { website: "https://demo.example" }, "PATCH"),
		);
		expect(website.status).toBe(200);
		const transfer = await app.request(
			`/admin/airside/companies/${company.id}/owner`,
			json(cookie, { email: newOwner }, "PUT"),
		);
		expect(transfer.status).toBe(200);
		const records = await historyItems(cookie, company.id);
		expect(records).toHaveLength(2);
		expect(records).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "company_settings",
					status: "approved",
					requestedBy: "LLM Gateway",
					oldValue: { website: "https://mistral.ai" },
					newValue: { website: "https://demo.example" },
					decidedAt: expect.any(String),
				}),
				expect.objectContaining({
					type: "ownership",
					status: "approved",
					requestedBy: "LLM Gateway",
					newValue: { owners: ["Crew Member"] },
					decidedAt: expect.any(String),
				}),
			]),
		);
		expect(JSON.stringify(records)).not.toMatch(
			/admin@example\.com|next-owner@example\.com/,
		);
	});

	it("claims a provider only on a domain match and only once", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);

		const wrongProvider = await app.request(
			"/airside/claims",
			json(cookie, { providerCompanyId: company.id, providerId: "deepseek" }),
		);
		expect(wrongProvider.status).toBe(403);

		const claim = await claimProvider(cookie, company.id);
		expect(claim.providerId).toBe("mistral");
		// Claims land pending: carriers only go live once we approve them.
		expect(claim.status).toBe("pending");

		// A company can hold several providers, but a provider only one live
		// claim — even while the first one is still under review.
		const secondCompany = await createCompany(cookie, "Mistral EU");
		const duplicate = await app.request(
			"/airside/claims",
			json(cookie, {
				providerCompanyId: secondCompany.id,
				providerId: "mistral",
			}),
		);
		expect(duplicate.status).toBe(409);

		// The claim shows up on /claimable as under review by my company.
		const claimable = await app.request("/airside/claimable", {
			headers: { Cookie: cookie },
		});
		expect((await claimable.json()).providers[0]).toMatchObject({
			claimed: true,
			claimedByMyCompany: true,
			myClaimStatus: "pending",
		});
	});

	it("blocks model listing until the claim is approved", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		const res = await createModel(cookie, company.id);
		expect(res.status).toBe(403);
		expect((await res.json()).message).toContain("under review");

		await activateClaim();
		const approved = await createModel(cookie, company.id);
		expect(approved.status).toBe(201);
	});

	it("runs the claim review lifecycle through the admin queue", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);

		const queue = await app.request("/admin/airside/claims?status=pending", {
			headers: { Cookie: cookie },
		});
		expect(queue.status).toBe(200);
		const queueBody = await queue.json();
		expect(queueBody.pendingCount).toBe(1);
		expect(queueBody.claims[0]).toMatchObject({
			id: claim.id,
			providerId: "mistral",
			matchedDomain: "mistral.ai",
			claimedByEmail: "ops@mistral.ai",
			company: expect.objectContaining({ name: "Mistral Ops" }),
		});

		// Reject → the provider becomes claimable again.
		const rejected = await app.request(
			`/admin/airside/claims/${claim.id}/reject`,
			json(cookie, { reviewNote: "Cannot verify the company" }),
		);
		expect(rejected.status).toBe(200);
		expect((await rejected.json()).claim.status).toBe("rejected");

		const reclaimable = await app.request("/airside/claimable", {
			headers: { Cookie: cookie },
		});
		expect((await reclaimable.json()).providers[0]).toMatchObject({
			claimed: false,
			myClaimStatus: null,
		});

		// Re-claim and approve → active, with routing settings provisioned.
		const secondClaim = await claimProvider(cookie, company.id);
		const approved = await app.request(
			`/admin/airside/claims/${secondClaim.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		expect((await approved.json()).claim.status).toBe("active");

		// Re-review of the same claim conflicts.
		const again = await app.request(
			`/admin/airside/claims/${secondClaim.id}/approve`,
			json(cookie),
		);
		expect(again.status).toBe(409);

		const settings = await db.query.providerRoutingSettings.findFirst({
			where: { providerId: { eq: "mistral" } },
		});
		expect(settings).toBeTruthy();
	});

	it("queues capability checks and gates a new mapping on their result", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const mapping = {
			providerCompanyId: company.id,
			providerId: "mistral",
			modelName: "mistral-verified-x",
			pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
			externalId: "mistral-verified-upstream",
			streaming: true,
			tools: true,
			jsonOutput: true,
			jsonOutputSchema: true,
			reasoning: true,
			reasoningMaxTokens: true,
			reasoningEfforts: ["low" as const],
			webSearch: true,
			contextSize: 128000,
			maxOutput: 4096,
		};
		const forgedCompletion = await app.request(
			"/airside/model-verifications",
			json(cookie, { ...mapping, gatewayExecutionVersion: 1 }),
		);
		expect(forgedCompletion.status).toBe(400);
		const queueAttempts = await Promise.all(
			Array.from({ length: 4 }, () =>
				app.request("/airside/model-verifications", json(cookie, mapping)),
			),
		);
		const queued = queueAttempts.find((response) => response.status === 202);
		const conflicts = queueAttempts.filter(
			(response) => response.status === 409,
		);
		expect(queued).toBeDefined();
		expect(conflicts).toHaveLength(3);
		for (const conflict of conflicts) {
			expect((await conflict.json()).message).toContain("already in progress");
		}
		if (!queued) {
			throw new Error("Expected one verification to be queued.");
		}
		const queuedBody = await queued.json();
		expect(JSON.stringify(queuedBody)).not.toContain(
			"provider-secret-for-test",
		);
		expect(queuedBody.verification).toMatchObject({
			status: "queued",
			checks: expect.arrayContaining([
				expect.objectContaining({ id: "basic", status: "queued" }),
				expect.objectContaining({ id: "streaming" }),
				expect.objectContaining({ id: "tools" }),
				expect.objectContaining({ id: "structured_json" }),
				expect.objectContaining({ id: "reasoning_budget" }),
				expect.objectContaining({ id: "web_search" }),
				expect.objectContaining({ id: "context_size" }),
				expect.objectContaining({ id: "max_output" }),
			]),
		});
		const stored = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: queuedBody.verification.id } },
		});
		expect(stored?.credentialCiphertext).toBeNull();
		expect(stored?.target).not.toHaveProperty("gatewayExecutionVersion");
		expect(stored?.credentialSource).toBe("carrier");
		const activeVerifications =
			await db.query.providerModelVerification.findMany({
				where: {
					providerCompanyId: { eq: company.id },
					status: { in: ["queued", "running"] },
				},
			});
		expect(activeVerifications).toHaveLength(1);
		const otherTarget = await app.request(
			"/airside/model-verifications",
			json(cookie, {
				...mapping,
				modelName: "mistral-verified-y",
			}),
		);
		expect(otherTarget.status).toBe(202);

		const submission = {
			...mapping,
			verificationId: queuedBody.verification.id as string,
			family: "mistral",
			pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
		};
		const impending = await app.request(
			"/airside/models",
			json(cookie, submission),
		);
		expect(impending.status).toBe(409);
		expect((await impending.json()).message).toContain("must pass");

		await db
			.update(tables.providerModelVerification)
			.set({
				status: "passed",
				checks: stored!.checks.map((check) => ({
					...check,
					status: "passed" as const,
					feedback: "Passed",
				})),
				completedAt: new Date(),
				credentialCiphertext: null,
			})
			.where(eq(tables.providerModelVerification.id, stored!.id));
		const widened = await app.request(
			"/airside/models",
			json(cookie, { ...submission, contextSize: 256000 }),
		);
		expect(widened.status).toBe(409);
		expect((await widened.json()).message).toContain(
			"changed after verification",
		);
		await db
			.update(tables.providerModelVerification)
			.set({
				checks: stored!.checks
					.filter((check) => check.id !== "message_content")
					.map((check) => ({ ...check, status: "passed" as const })),
			})
			.where(eq(tables.providerModelVerification.id, stored!.id));
		const stale = await app.request(
			"/airside/models",
			json(cookie, submission),
		);
		expect(stale.status).toBe(409);
		await db
			.update(tables.providerModelVerification)
			.set({
				checks: stored!.checks.map((check) => ({
					...check,
					status: "passed" as const,
				})),
			})
			.where(eq(tables.providerModelVerification.id, stored!.id));
		const legacyPassed = await app.request(
			"/airside/models",
			json(cookie, submission),
		);
		expect(legacyPassed.status).toBe(409);
		await db
			.update(tables.providerModelVerification)
			.set({
				target: { ...stored!.target, gatewayExecutionVersion: 1 },
				// Post-quantum TLS only warns for now, so a run without it lists.
				checks: stored!.checks
					.filter((check) => check.id !== "post_quantum_tls")
					.map((check) => ({ ...check, status: "passed" as const })),
			})
			.where(eq(tables.providerModelVerification.id, stored!.id));
		const created = await app.request(
			"/airside/models",
			json(cookie, submission),
		);
		expect(created.status).toBe(201);
		const createdBody = await created.json();
		expect(createdBody.model).toMatchObject({
			modelName: "mistral-verified-x",
			jsonOutputSchema: true,
			reasoningMaxTokens: true,
			webSearch: true,
			latestVerification: expect.objectContaining({ status: "passed" }),
		});
		const patched = await app.request(
			`/airside/models/${createdBody.model.id}`,
			json(cookie, { displayName: "Mistral Verified X" }, "PATCH"),
		);
		expect(patched.status).toBe(200);
		expect((await patched.json()).model.latestVerification).toMatchObject({
			status: "passed",
		});
		const consumed = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: stored!.id } },
		});
		expect(consumed?.draftModelId).toBe(createdBody.model.id);
		expect(consumed?.submittedAt).toBeInstanceOf(Date);
	});

	it("never spends a platform credential on a carrier's verification", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await db
			.update(tables.providerClaim)
			.set({
				providerKeyId: null,
				kind: "custom",
				customBaseUrl: "https://api.mistral.ai",
			})
			.where(eq(tables.providerClaim.id, claim.id));
		await activateClaim();
		// A managed key that could serve this model exists — and still must not
		// run a carrier's preflight, because that traffic is neither logged nor
		// billed and would land on our provider bill.
		const providerKeyId = `verification-key-${crypto.randomUUID()}`;
		await db.insert(tables.providerKey).values({
			id: providerKeyId,
			provider: "mistral",
			...encryptProviderKeyForStorage(
				"managed-provider-test-key",
				providerKeyId,
				null,
			),
			managed: true,
			allowedModels: ["mistral-upstream-id"],
		});

		const queued = await app.request(
			"/airside/model-verifications",
			json(cookie, {
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "mistral-public-id",
				pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
				externalId: "mistral-upstream-id",
			}),
		);

		expect(queued.status).toBe(400);
		expect((await queued.json()).message).toContain("provider API key");
	});

	it("verifies a catalogue claim with a stored base URL on the managed key", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await db
			.update(tables.providerClaim)
			.set({ providerKeyId: null, customBaseUrl: "https://api.mistral.ai" })
			.where(eq(tables.providerClaim.id, claim.id));
		await activateClaim();
		const providerKeyId = `managed-key-${crypto.randomUUID()}`;
		await db.insert(tables.providerKey).values({
			id: providerKeyId,
			provider: "mistral",
			...encryptProviderKeyForStorage(
				"managed-provider-test-key",
				providerKeyId,
				null,
			),
			managed: true,
		});

		const queued = await app.request(
			"/airside/model-verifications",
			json(cookie, {
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "mistral-public-id",
				pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
			}),
		);

		expect(queued.status).toBe(202);
		const row = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: (await queued.json()).verification.id } },
		});
		expect(row?.credentialSource).toBe("managed");
	});

	it("reuses the linked provider key without copying a verification credential", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		await db
			.update(tables.providerClaim)
			.set({
				verificationKeyCiphertext: "obsolete-ciphertext",
				verificationKeyMasked: "obsolete-mask",
				verificationKeyUpdatedAt: new Date(),
			})
			.where(eq(tables.providerClaim.id, claim.id));
		for (const modelName of ["mistral-first", "mistral-second"]) {
			const res = await app.request(
				"/airside/model-verifications",
				json(cookie, {
					providerCompanyId: company.id,
					providerId: "mistral",
					modelName,
					pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
				}),
			);
			expect(res.status).toBe(202);
			const row = await db.query.providerModelVerification.findFirst({
				where: { id: { eq: (await res.json()).verification.id } },
			});
			expect(row?.credentialSource).toBe("carrier");
			expect(row?.credentialCiphertext).toBeNull();
		}
		const listed = await (
			await app.request("/airside/companies", { headers: { Cookie: cookie } })
		).json();
		const serialized = listed.companies[0].claims[0];
		for (const field of [
			"verificationKeyCiphertext",
			"verificationKeyMasked",
			"verificationKeyUpdatedAt",
			"verificationKeySetAt",
		]) {
			expect(serialized).not.toHaveProperty(field);
		}
		expect(JSON.stringify(listed)).not.toContain("obsolete-");
	});

	it("approves a first model while its provider gets a credential from an admin", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const { id } = await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();
		const claim = await db.query.providerClaim.findFirst({
			where: { id: { eq: id } },
		});
		// The fixture links the key: put it back to await the approval.
		const pendingId = claim!.providerKeyId!;
		await db
			.update(tables.providerClaim)
			.set({ providerKeyId: null, pendingProviderKeyId: pendingId })
			.where(eq(tables.providerClaim.id, id));
		const approved = await whileSwitchingOff(
			claim!.providerId,
			pendingId,
			async () =>
				await app.request(
					`/admin/airside/filings/${model.pendingFiling.id}/approve`,
					json(cookie),
				),
			// Adding one links it to the claim last: the approval must not hold
			// the claim while it waits, or neither gets on.
			async (tx) =>
				await tx
					.select({ id: tables.providerClaim.id })
					.from(tables.providerClaim)
					.where(eq(tables.providerClaim.id, id))
					.for("update", { noWait: true }),
		);
		expect(approved.status).toBe(200);
		expect(
			await db.query.providerClaim.findFirst({ where: { id: { eq: id } } }),
		).toMatchObject({ providerKeyId: pendingId, pendingProviderKeyId: null });
	});

	it("approves descriptive and narrowing metadata after credential rotation without a new proof", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (
			await createModel(cookie, company.id, {
				pricing: {
					inputPrice: "2e-6",
					outputPrice: "6e-6",
					cachedInputPrice: "5e-7",
				},
			})
		).json();
		const initial = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(initial.status).toBe(200);
		const linked = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		const id = linked!.providerKeyId!;
		await db
			.update(tables.providerKey)
			.set(encryptProviderKeyForStorage("rotated-provider-key", id, null))
			.where(eq(tables.providerKey.id, id));
		for (const changes of [
			{ displayName: "Updated description", description: "Descriptive update" },
			{ tools: false, supportedToolChoices: ["auto"], contextSize: 128000 },
		]) {
			const changed = await app.request(
				`/airside/models/${model.id}`,
				json(cookie, changes, "PATCH"),
			);
			expect(changed.status).toBe(200);
			const { model: updated } = await changed.json();
			expect(updated.pendingFiling.kind).toBe("metadata");
			const approved = await app.request(
				`/admin/airside/filings/${updated.pendingFiling.id}/approve`,
				json(cookie),
			);
			expect(approved.status).toBe(200);
			const stored = await db.query.providerDraftModel.findFirst({
				where: { id: { eq: model.id } },
			});
			expect(stored).toMatchObject(changes);
		}
		expect(
			await db.query.providerModelVerification.findMany({
				where: { draftModelId: { eq: model.id } },
			}),
		).toHaveLength(1);
	});

	it("rejects widening metadata approval after its bound verification credential rotates", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();
		expect(
			(
				await app.request(
					`/admin/airside/filings/${model.pendingFiling.id}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);
		await passPreflight(model.id);
		const changed = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { vision: true }, "PATCH"),
		);
		expect(changed.status).toBe(200);
		const { model: updated } = await changed.json();
		const linked = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		const id = linked!.providerKeyId!;
		await db
			.update(tables.providerKey)
			.set(encryptProviderKeyForStorage("rotated-provider-key", id, null))
			.where(eq(tables.providerKey.id, id));
		const approve = async () =>
			await app.request(
				`/admin/airside/filings/${updated.pendingFiling.id}/approve`,
				json(cookie),
			);
		expect((await approve()).status).toBe(409);
		await passPreflight(model.id);
		expect((await approve()).status).toBe(200);
	});

	it("requires a fresh proof after rotating the linked credential in place", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id);
		expect(created.status).toBe(201);
		const { model } = await created.json();
		const linked = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		const id = linked!.providerKeyId!;
		await db
			.update(tables.providerKey)
			.set(encryptProviderKeyForStorage("rotated-provider-key", id, null))
			.where(eq(tables.providerKey.id, id));
		const approve = async () =>
			await app.request(
				`/admin/airside/filings/${model.pendingFiling.id}/approve`,
				json(cookie),
			);
		expect((await approve()).status).toBe(409);
		await passPreflight(model.id);
		const narrow = await db.query.providerModelVerification.findFirst({
			where: { draftModelId: { eq: model.id } },
			orderBy: { createdAt: "desc" },
		});
		await db
			.update(tables.providerModelVerification)
			.set({ target: { ...narrow!.target, tools: false } })
			.where(eq(tables.providerModelVerification.id, narrow!.id));
		expect((await approve()).status).toBe(409);
		await passPreflight(model.id);
		expect((await approve()).status).toBe(200);
	});

	it("rejects legacy completed proofs with matching credentials until gateway execution is attested", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id);
		expect(created.status).toBe(201);
		const { model } = await created.json();
		const proof = await db.query.providerModelVerification.findFirst({
			where: { draftModelId: { eq: model.id } },
		});
		const { gatewayExecutionVersion: _version, ...legacyTarget } =
			proof!.target;
		expect(legacyTarget.credentialFingerprint).toEqual(expect.any(String));
		await db
			.update(tables.providerModelVerification)
			.set({ target: legacyTarget })
			.where(eq(tables.providerModelVerification.id, proof!.id));
		const approve = async () =>
			await app.request(
				`/admin/airside/filings/${model.pendingFiling.id}/approve`,
				json(cookie),
			);
		expect((await approve()).status).toBe(409);
		await db
			.update(tables.providerModelVerification)
			.set({ target: proof!.target })
			.where(eq(tables.providerModelVerification.id, proof!.id));
		expect((await approve()).status).toBe(200);
		const delisted = await app.request(`/airside/models/${model.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(delisted.status).toBe(200);
		await passPreflight(model.id);
		const fresh = await db.query.providerModelVerification.findFirst({
			where: { draftModelId: { eq: model.id } },
			orderBy: { createdAt: "desc" },
		});
		const { gatewayExecutionVersion: _freshVersion, ...legacyRelistTarget } =
			fresh!.target;
		await db
			.update(tables.providerModelVerification)
			.set({ target: legacyRelistTarget })
			.where(eq(tables.providerModelVerification.id, fresh!.id));
		const relist = async () =>
			await app.request(`/airside/models/${model.id}/relist`, json(cookie));
		expect((await relist()).status).toBe(409);
		await db
			.update(tables.providerModelVerification)
			.set({ target: fresh!.target })
			.where(eq(tables.providerModelVerification.id, fresh!.id));
		expect((await relist()).status).toBe(200);
	});

	it("rejects an environment proof after token or endpoint rotation and accepts fresh gateway verification", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		await db
			.update(tables.providerClaim)
			.set({ providerKeyId: null })
			.where(eq(tables.providerClaim.id, claim.id));
		await db
			.update(tables.providerKey)
			.set({ status: "inactive" })
			.where(eq(tables.providerKey.provider, "mistral"));
		vi.stubEnv(
			"LLM_MISTRAL_API_KEY",
			["fixture", "environment", "initial"].join("-"),
		);
		vi.stubEnv("LLM_MISTRAL_BASE_URL", "https://api.mistral.ai");
		const target = {
			providerCompanyId: company.id,
			providerId: "mistral",
			modelName: "mistral-env-proof",
			externalId: "native-env-proof",
			streaming: true,
			tools: false,
			contextSize: 128000,
			pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
		};
		let previousFingerprint: string | undefined;
		for (const attempt of [0, 1, 2]) {
			const queued = await app.request(
				"/airside/model-verifications",
				json(cookie, target),
			);
			expect(queued.status).toBe(202);
			const id = (await queued.json()).verification.id as string;
			const row = await db.query.providerModelVerification.findFirst({
				where: { id: { eq: id } },
			});
			expect(row?.credentialSource).toBe("environment");
			expect(row?.target).not.toHaveProperty("gatewayExecutionVersion");
			expect(row?.target.credentialFingerprint).toEqual(expect.any(String));
			if (attempt > 0) {
				expect(row?.target.credentialFingerprint === previousFingerprint).toBe(
					false,
				);
			}
			previousFingerprint = row!.target.credentialFingerprint;
			await db
				.update(tables.providerModelVerification)
				.set({
					target: { ...row!.target, gatewayExecutionVersion: 1 },
					status: "passed",
					completedAt: new Date(),
					checks: row!.checks.map((check) => ({
						...check,
						status: "passed" as const,
					})),
				})
				.where(eq(tables.providerModelVerification.id, id));
			if (attempt === 0) {
				vi.stubEnv(
					"LLM_MISTRAL_API_KEY",
					["fixture", "environment", "rotated"].join("-"),
				);
			}
			if (attempt === 1) {
				vi.stubEnv("LLM_MISTRAL_BASE_URL", "https://mistral-api.example.com");
			}
			const submitted = await app.request(
				"/airside/models",
				json(cookie, { ...target, family: "mistral", verificationId: id }),
			);
			expect(submitted.status).toBe(attempt < 2 ? 409 : 201);
		}
	});

	it("returns 404 for removed claim verification-key endpoints", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		for (const prefix of ["/airside", "/admin/airside"]) {
			for (const method of ["PUT", "DELETE"]) {
				const response = await app.request(
					`${prefix}/claims/${claim.id}/verification-key`,
					json(
						cookie,
						method === "PUT" ? { apiKey: "removed-key" } : undefined,
						method,
					),
				);
				expect(response.status).toBe(404);
			}
		}
	});

	it("carries a carrier's tool_choice narrowing and preflights an edit", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			supportedToolChoices: ["auto", "none"],
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model.supportedToolChoices).toEqual(["auto", "none"]);

		// A draft applies metadata in place, so the narrowing is editable.
		await passPreflight(model.id);
		const patched = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { supportedToolChoices: null }, "PATCH"),
		);
		expect(patched.status).toBe(200);
		expect((await patched.json()).model.supportedToolChoices).toBeNull();

		// A preflight of unsaved capabilities verifies the proposal, not the row.
		const queued = await app.request(
			`/airside/models/${model.id}/verifications`,
			json(cookie, {
				proposed: { supportedToolChoices: ["auto"], vision: true },
			}),
		);
		expect(queued.status).toBe(202);
		const stored = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: (await queued.json()).verification.id } },
		});
		expect(stored?.target).toMatchObject({
			supportedToolChoices: ["auto"],
			vision: true,
			// Untouched fields still come from the saved listing.
			tools: true,
			modelName: "mistral-large-3",
		});
	});

	it.each([
		{ urlProbe: "failed" as const, declared: false, inlines: true },
		{ urlProbe: "passed" as const, declared: false, inlines: false },
		{ urlProbe: "passed" as const, declared: true, inlines: true },
	])(
		"registers inline images from the preflight (URL probe $urlProbe, declared $declared)",
		async ({ urlProbe, declared, inlines }) => {
			await setUserEmail("ops@mistral.ai");
			const company = await createCompany(cookie);
			await claimProvider(cookie, company.id);
			await activateClaim();
			const created = await createModel(cookie, company.id, {
				vision: true,
				requiresBase64Images: declared,
				proofChecks: [
					{
						id: "vision",
						label: "Vision input",
						status: "passed",
						probes: [
							{ label: INLINE_IMAGE_PROBE, status: "passed" },
							{ label: IMAGE_URL_PROBE, status: urlProbe },
						],
					},
				],
			});
			expect(created.status).toBe(201);
			const { model } = await created.json();
			expect(model.requiresBase64Images).toBe(inlines);

			// The carrier can turn it off after a run that proved image URLs.
			const patched = await app.request(
				`/airside/models/${model.id}`,
				json(cookie, { requiresBase64Images: false }, "PATCH"),
			);
			expect(patched.status).toBe(200);
			expect((await patched.json()).model.requiresBase64Images).toBe(false);
		},
	);

	it("requires a passing preflight to widen a listing or relist it", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();
		const patch = async (body: Record<string, unknown>) =>
			await app.request(
				`/airside/models/${model.id}`,
				json(cookie, body, "PATCH"),
			);

		// Claiming more than the listing proved needs a preflight first.
		const widened = await patch({ vision: true });
		expect(widened.status).toBe(409);
		expect((await widened.json()).message).toContain("Run preflight");
		expect((await patch({ contextSize: 512000 })).status).toBe(409);
		// Narrowing and descriptive edits need none.
		expect((await patch({ tools: false })).status).toBe(200);
		expect((await patch({ displayName: "Mistral Large 3 Turbo" })).status).toBe(
			200,
		);

		await passPreflight(model.id);
		const latest = await db.query.providerModelVerification.findFirst({
			where: { draftModelId: { eq: model.id } },
			orderBy: { createdAt: "desc" },
		});
		await db
			.update(tables.providerModelVerification)
			.set({
				checks: latest!.checks.filter(
					(check) => check.id !== "message_content",
				),
			})
			.where(eq(tables.providerModelVerification.id, latest!.id));
		expect((await patch({ vision: true })).status).toBe(409);
		await db
			.update(tables.providerModelVerification)
			.set({ checks: latest!.checks })
			.where(eq(tables.providerModelVerification.id, latest!.id));
		// Later daily re-checks of the narrower live listing don't shadow it.
		const dailyRuns = Array.from({ length: 60 }, () => ({
			id: `daily-verification:2026-01-01:${crypto.randomUUID()}`,
			providerCompanyId: company.id,
			draftModelId: model.id,
			target: {
				providerId: "mistral",
				modelName: model.modelName,
				externalId: model.modelName,
				streaming: true,
				vision: false,
				audio: false,
				tools: false,
				jsonOutput: false,
				jsonOutputSchema: false,
				reasoning: false,
				reasoningMaxTokens: false,
				reasoningEfforts: null,
				webSearch: false,
			},
			checks: [],
			status: "failed" as const,
			completedAt: new Date(),
		}));
		await db.insert(tables.providerModelVerification).values(dailyRuns);
		expect((await patch({ vision: true })).status).toBe(200);
		// Only the latest run counts: a later failure blocks again.
		await db.insert(tables.providerModelVerification).values({
			id: `verification-${crypto.randomUUID()}`,
			providerCompanyId: company.id,
			draftModelId: model.id,
			requestedBy: "test-user-id",
			target: {
				providerId: "mistral",
				modelName: model.modelName,
				externalId: model.modelName,
				streaming: true,
				vision: true,
				audio: true,
				tools: true,
				jsonOutput: false,
				jsonOutputSchema: false,
				reasoning: false,
				reasoningMaxTokens: false,
				reasoningEfforts: null,
				webSearch: false,
			},
			checks: [],
			status: "failed",
			completedAt: new Date(),
		});
		expect((await patch({ audio: true })).status).toBe(409);

		// A delisted model relists only after a preflight run since delisting.
		await db
			.update(tables.providerDraftModel)
			.set({ status: "delisted", delistedAt: new Date() })
			.where(eq(tables.providerDraftModel.id, model.id));
		const relist = async () =>
			await app.request(`/airside/models/${model.id}/relist`, json(cookie));
		const blocked = await relist();
		expect(blocked.status).toBe(409);
		expect((await blocked.json()).message).toContain(
			"before you request a relist",
		);
	});

	it("persists structured JSON, reasoning budget and web search edits", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();
		const flags = {
			jsonOutputSchema: true,
			reasoningMaxTokens: true,
			webSearch: true,
		};
		const patch = async () =>
			await app.request(
				`/airside/models/${model.id}`,
				json(cookie, { reasoning: true, ...flags }, "PATCH"),
			);

		// Raising them is gated like any other capability.
		expect((await patch()).status).toBe(409);
		await passPreflight(model.id);
		const res = await patch();
		expect(res.status).toBe(200);
		expect((await res.json()).model).toMatchObject(flags);
		const row = await db.query.providerDraftModel.findFirst({
			where: { id: { eq: model.id } },
		});
		expect(row).toMatchObject(flags);
	});

	it("lists a listing's preflight history without naming our reviewers", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id);
		expect(created.status).toBe(201);
		const { model } = await created.json();

		const carrierRun = await app.request(
			`/airside/models/${model.id}/verifications`,
			json(cookie, {}),
		);
		expect(carrierRun.status).toBe(202);
		const carrierRunId = (await carrierRun.json()).verification.id;
		// Only one run may be in flight per listing, so settle this one first.
		await db
			.update(tables.providerModelVerification)
			.set({ status: "failed", summary: "tools failed" })
			.where(eq(tables.providerModelVerification.id, carrierRunId));

		const carrierRow = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: carrierRunId } },
		});
		const adminRunId = `admin-run-${crypto.randomUUID()}`;
		await db.insert(tables.providerModelVerification).values({
			id: adminRunId,
			providerCompanyId: company.id,
			draftModelId: model.id,
			initiatedBy: "admin",
			requestedBy: "test-user-id",
			target: carrierRow!.target,
			checks: [{ id: "basic", label: "Basic completion", status: "passed" }],
			status: "passed",
			summary: "spot check ok",
		});

		const res = await app.request(`/airside/models/${model.id}/verifications`, {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(200);
		const { verifications } = await res.json();
		// Newest first, down to the run that registered the listing.
		expect(
			verifications.slice(0, 2).map((entry: { id: string }) => entry.id),
		).toEqual([adminRunId, carrierRunId]);
		expect(verifications).toHaveLength(3);
		// Our side is named only as the initiator; the reviewer stays anonymous.
		expect(verifications[0]).toMatchObject({
			initiatedBy: "admin",
			actorName: null,
			actorEmail: null,
			status: "passed",
		});
		expect(verifications[1]).toMatchObject({
			initiatedBy: "carrier",
			actorName: "Test User",
			actorEmail: null,
			status: "failed",
			summary: "tools failed",
		});

		// A non-member gets the company-scoped 404.
		const outsider = await createSecondUser("nosy@example.com");
		const denied = await app.request(
			`/airside/models/${model.id}/verifications`,
			{ headers: { Cookie: outsider } },
		);
		expect(denied.status).toBe(404);
	});

	it("verifies the capabilities a live listing has awaiting review", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			modelName: "mistral-large-3-review",
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		const live = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(live.status).toBe(200);

		// A live listing keeps a capability edit in a filing until it is
		// approved, so the row still says reasoning is off.
		await passPreflight(model.id);
		const filed = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { reasoning: true, reasoningEfforts: ["low"] }, "PATCH"),
		);
		expect(filed.status).toBe(200);
		expect((await filed.json()).model).toMatchObject({
			reasoning: false,
			pendingFiling: {
				kind: "metadata",
				metadata: { reasoning: true, reasoningEfforts: ["low"] },
			},
		});

		const queued = await app.request(
			`/airside/models/${model.id}/verifications`,
			json(cookie, {}),
		);
		expect(queued.status).toBe(202);
		const stored = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: (await queued.json()).verification.id } },
		});
		// Without the filing this run would skip reasoning entirely and report
		// a pass for a capability it never touched.
		expect(stored?.target).toMatchObject({
			reasoning: true,
			reasoningEfforts: ["low"],
			tools: true,
		});
		expect(stored?.checks.map((check) => check.id)).toContain("reasoning");
	});

	it("gates a web search format change behind a preflight in that format", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const created = await createModel(cookie, company.id, {
			webSearch: true,
			webSearchFormat: "web_search_options",
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model).toMatchObject({
			webSearch: true,
			webSearchFormat: "web_search_options",
		});

		const patch = async () =>
			await app.request(
				`/airside/models/${model.id}`,
				json(cookie, { webSearchFormat: "web_search_tool" }, "PATCH"),
			);
		// Web search proven in one shape says nothing about another.
		await passPreflight(model.id, { webSearchFormat: "web_search_options" });
		expect((await patch()).status).toBe(409);

		await passPreflight(model.id, { webSearchFormat: "web_search_tool" });
		const switched = await patch();
		expect(switched.status).toBe(200);
		expect((await switched.json()).model.webSearchFormat).toBe(
			"web_search_tool",
		);
	});

	it("drafts a model with an initial price filing and blocks price edits", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const created = await createModel(cookie, company.id);
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model).toMatchObject({
			status: "draft",
			currentPricing: null,
			pendingFiling: expect.objectContaining({
				kind: "initial",
				status: "pending",
				inputPrice: "2e-6",
			}),
		});

		// Non-pricing edits apply immediately.
		const patched = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { displayName: "Mistral Large 3 Turbo" }, "PATCH"),
		);
		expect(patched.status).toBe(200);
		expect((await patched.json()).model.displayName).toBe(
			"Mistral Large 3 Turbo",
		);
		const verificationGated = await app.request(
			`/airside/models/${model.id}`,
			json(
				cookie,
				{
					jsonOutputSchema: true,
					reasoningMaxTokens: true,
					webSearch: true,
				},
				"PATCH",
			),
		);
		// Raised capabilities need a preflight instead of being dropped.
		expect(verificationGated.status).toBe(409);
		expect((await verificationGated.json()).message).toContain("Run preflight");

		// A second filing can't be submitted while one is pending.
		const doubleFiling = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "1e-6", outputPrice: "3e-6" }),
		);
		expect(doubleFiling.status).toBe(409);

		// Duplicate live model names for the provider are rejected.
		const duplicate = await createModel(cookie, company.id);
		expect(duplicate.status).toBe(409);

		// Drafts delete outright.
		const deleted = await app.request(`/airside/models/${model.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect((await deleted.json()).status).toBe("deleted");
	});

	it("accepts and refuses the same price formats on every pricing route", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id);
		expect(created.status, await created.clone().text()).toBe(201);
		const { model } = await created.json();
		const clearFilings = () =>
			db
				.delete(tables.providerPriceFiling)
				.where(eq(tables.providerPriceFiling.draftModelId, model.id));
		const fare = { inputPrice: "2e-6", outputPrice: "6e-6" };
		const file = (pricing: Record<string, unknown>) =>
			app.request(
				`/airside/models/${model.id}/price-filings`,
				json(cookie, pricing),
			);

		for (const price of [
			"0",
			"0.01",
			"1E-7",
			"0.055e-6",
			"0.0000021899999999999998",
			"1.234567890123456789012345e-19",
			"1e-99",
			`0.${"1".repeat(38)}`,
		]) {
			await clearFilings();
			const res = await file({
				...fare,
				inputPrice: price,
				regionPrices: [{ region: "eu", ...fare, inputPrice: price }],
			});
			expect(res.status, price).toBe(201);
			expect((await res.json()).filing).toMatchObject({
				inputPrice: price,
				regionPrices: [expect.objectContaining({ inputPrice: price })],
			});
		}

		const accepted: string[] = [];
		for (const [price, message] of [
			["1e-100", "exponent of at most two digits"],
			["1e+100", "exponent of at most two digits"],
			["1".repeat(41), "at most 40 characters"],
			[`0.${"1".repeat(39)}`, "at most 40 characters"],
		]) {
			const pricings = [
				"inputPrice",
				"outputPrice",
				"cachedInputPrice",
				"requestPrice",
			].flatMap((field) => [
				{ ...fare, [field]: price },
				{
					...fare,
					regionPrices: [{ region: "eu", ...fare, [field]: price }],
				},
			]);
			for (const pricing of pricings) {
				await clearFilings();
				const responses = {
					filing: await file(pricing),
					listing: await app.request(
						"/airside/models",
						json(cookie, {
							verificationId: "unused",
							providerCompanyId: company.id,
							providerId: "mistral",
							modelName: "mistral-price-format",
							family: "mistral",
							pricing,
						}),
					),
					verification: await app.request(
						"/airside/model-verifications",
						json(cookie, {
							providerCompanyId: company.id,
							providerId: "mistral",
							modelName: "mistral-price-format",
							pricing,
						}),
					),
				};
				for (const [route, res] of Object.entries(responses)) {
					const text = await res.text();
					if (res.status !== 400 || !text.includes(message)) {
						accepted.push(`${route} ${res.status} ${JSON.stringify(pricing)}`);
					}
				}
			}
		}
		expect(accepted).toEqual([]);
	});

	it("requires a claimed provider to list models", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const res = await createModel(cookie, company.id);
		expect(res.status).toBe(403);
	});

	it("reports proof coverage for one checkpoint without exposing verifier output", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const [draft] = await db
			.insert(tables.providerDraftModel)
			.values({
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "fixture",
				externalId: "fixture",
				status: "active",
			})
			.returning();
		const proof = await recordInferenceProofs(draft.id);
		const res = await app.request(
			`/airside/models?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(200);
		const { models } = await res.json();
		expect(models[0].inferenceProof).toEqual(proof);
		expect(models[0].inferenceProof).not.toHaveProperty("verdict");
		await db
			.update(tables.providerInferenceProof)
			.set({
				status: "pending",
				completedAt: null,
				createdAt: new Date(Date.now() - 5_000_000),
			})
			.where(eq(tables.providerInferenceProof.draftModelId, draft.id));
		const interrupted = await app.request(
			`/airside/models?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect((await interrupted.json()).models[0].inferenceProof).toMatchObject({
			status: "unavailable",
			passed: 0,
			total: 0,
		});
	});

	it("scopes company resources to members", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await db
			.delete(tables.providerCompanyMember)
			.where(eq(tables.providerCompanyMember.providerCompanyId, company.id));
		const res = await app.request(
			`/airside/models?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(404);
	});

	it("rejects listing context sizes far from the model's reference window", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const modelName = "deepseek-v4.1-flash-1214";
		const referenceContextSize = getReferenceContextSize(modelName)!;
		expect(referenceContextSize).toBeGreaterThan(400_000);

		const catalogue = await app.request(
			"/airside/catalogue",
			json(cookie, undefined, "GET"),
		);
		const catalogueModel = (await catalogue.json()).models.find(
			(entry: { id: string }) => entry.id === modelName,
		);
		expect(catalogueModel.referenceContextSize).toBe(referenceContextSize);

		for (const [contextSize, wording] of [
			[200_000, "below"],
			[referenceContextSize * 2, "above"],
		] as const) {
			const rejected = await createModel(cookie, company.id, {
				modelName,
				contextSize,
			});
			expect(rejected.status).toBe(400);
			expect(await rejected.text()).toContain(`10% ${wording}`);
		}

		const created = await createModel(cookie, company.id, {
			modelName,
			contextSize: referenceContextSize,
		});
		expect(created.status, await created.clone().text()).toBe(201);
		const { model } = await created.json();
		const shrunk = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { contextSize: 200_000 }, "PATCH"),
		);
		expect(shrunk.status).toBe(400);
	});

	it("rejects a listing max output above its window or the model's output cap", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const modelName = "deepseek-v4.1-flash-1214";
		const contextSize = getReferenceContextSize(modelName)!;
		const reference = getReferenceMaxOutput(modelName)!;
		expect(reference).toBeLessThan(contextSize);

		for (const [maxOutput, wording] of [
			[contextSize + 1, "exceeds the"],
			[contextSize, "generates elsewhere"],
		] as const) {
			const rejected = await createModel(cookie, company.id, {
				modelName,
				contextSize,
				maxOutput,
			});
			expect(rejected.status).toBe(400);
			expect(await rejected.text()).toContain(wording);
		}

		const created = await createModel(cookie, company.id, {
			modelName,
			contextSize,
			maxOutput: reference,
		});
		expect(created.status, await created.clone().text()).toBe(201);
		const { model } = await created.json();
		const raised = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { maxOutput: contextSize }, "PATCH"),
		);
		expect(raised.status).toBe(400);
	});

	it("warns reviewers about a pending listing far below the reference window", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const modelName = "deepseek-v4.1-flash-1214";
		// Filed before submissions were checked.
		await db.insert(tables.providerDraftModel).values({
			id: "legacy-short-window",
			providerCompanyId: company.id,
			providerId: "mistral",
			modelName,
			externalId: modelName,
			contextSize: 200_000,
			streaming: true,
			status: "draft",
		});
		await db.insert(tables.providerPriceFiling).values({
			id: "legacy-short-window-filing",
			draftModelId: "legacy-short-window",
			providerCompanyId: company.id,
			kind: "initial",
			inputPrice: "1e-7",
			outputPrice: "2e-7",
			status: "pending",
		});

		const queue = await app.request("/admin/airside/filings?status=pending", {
			headers: { Cookie: cookie },
		});
		expect((await queue.json()).filings[0].contextSizeWarning).toEqual({
			contextSize: 200_000,
			referenceContextSize: getReferenceContextSize(modelName),
			deviation: "below",
		});
	});

	it("warns reviewers about a cached input price close to the input price", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			modelName: "mistral-cache-typo",
			pricing: {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				cachedInputPrice: "1.8e-6",
				regionPrices: [
					{ region: "eu", inputPrice: "2e-6", outputPrice: "6e-6" },
					{
						region: "us",
						inputPrice: "2e-6",
						outputPrice: "6e-6",
						cachedInputPrice: "2e-7",
					},
				],
			},
		});
		expect(created.status, await created.clone().text()).toBe(201);

		const queue = await app.request("/admin/airside/filings?status=pending", {
			headers: { Cookie: cookie },
		});
		const [filing] = (await queue.json()).filings;
		expect(filing.cachedPriceWarnings).toEqual([
			expect.stringContaining("Cached input costs 90% of the input price"),
			expect.stringMatching(/^eu: Cached input costs 90%/),
		]);
	});

	it("approves a verified initial listing after its capabilities narrow", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			tools: true,
			supportedToolChoices: ["auto", "required"],
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		await db
			.update(tables.providerDraftModel)
			.set({ supportedToolChoices: ["auto"] })
			.where(eq(tables.providerDraftModel.id, model.id));
		await passPreflight(model.id, { supportedToolChoices: ["auto"] });
		const result = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(result.status).toBe(200);
		expect(await historyItems(cookie, company.id, "&type=listing")).toEqual([
			expect.objectContaining({
				status: "approved",
				newValue: expect.objectContaining({ supportedToolChoices: ["auto"] }),
			}),
		]);
	});

	it("withdraws both pending requests when a crew member delists twice, and keeps the request note", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id);
		const { model } = await created.json();
		expect(
			(
				await app.request(
					`/admin/airside/filings/${model.pendingFiling.id}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);
		const crew = await createSecondUser("delist-history-crew@example.com");
		await db.insert(tables.providerCompanyMember).values({
			providerCompanyId: company.id,
			userId: "crew-delist-history-crew-example-com",
			role: "member",
		});
		const price = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(crew, {
				inputPrice: "3e-6",
				outputPrice: "9e-6",
				note: "New price, lower latency",
			}),
		);
		expect(price.status).toBe(201);
		const fare = await app.request(
			"/airside/routing-settings/mistral",
			json(
				crew,
				{
					providerCompanyId: company.id,
					modelId: model.modelName,
					discountPercent: 0.1,
					marginPercent: 0.2,
				},
				"PUT",
			),
		);
		expect(fare.status).toBe(201);
		expect(
			await historyItems(crew, company.id, "&type=price&status=pending"),
		).toEqual([
			expect.objectContaining({
				requestNote: "New price, lower latency",
				note: null,
			}),
		]);
		const remove = () =>
			app.request(`/airside/models/${model.id}`, {
				method: "DELETE",
				headers: { Cookie: crew },
			});
		expect(
			(await Promise.all([remove(), remove()])).map((result) => result.status),
		).toEqual([200, 200]);
		const withdrawn = await historyItems(crew, company.id, "&status=withdrawn");
		expect(withdrawn).toHaveLength(2);
		expect(withdrawn).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "price",
					requestNote: "New price, lower latency",
					note: null,
					decisionMode: "withdrawn",
					decidedBy: "Crew Member",
				}),
				expect.objectContaining({
					type: "landing_fee",
					note: null,
					decisionMode: "withdrawn",
					decidedBy: "Crew Member",
				}),
			]),
		);
		expect(
			await historyItems(crew, company.id, "&type=delisting"),
		).toHaveLength(1);
		await db
			.update(tables.providerRoutingFiling)
			.set({ carrierWithdrawal: null, reviewedBy: null })
			.where(eq(tables.providerRoutingFiling.providerCompanyId, company.id));
		expect(
			await historyItems(
				crew,
				company.id,
				"&type=landing_fee&status=withdrawn",
			),
		).toEqual([
			expect.objectContaining({ decisionMode: "withdrawn", decidedBy: null }),
		]);
	});

	it("keeps a reviewer-authored Model delisted note on rejections", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();
		expect(
			(
				await app.request(
					`/admin/airside/filings/${model.pendingFiling.id}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);
		const price = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "3e-6", outputPrice: "9e-6" }),
		);
		expect(price.status).toBe(201);
		const fare = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.1,
					marginPercent: 0.2,
				},
				"PUT",
			),
		);
		expect(fare.status).toBe(201);
		const priceId = (await price.json()).filing.id;
		const fareId = (await fare.json()).filing.id;
		for (const path of [`filings/${priceId}`, `routing-filings/${fareId}`]) {
			expect(
				(
					await app.request(
						`/admin/airside/${path}/reject`,
						json(cookie, { reviewNote: "Model delisted" }),
					)
				).status,
			).toBe(200);
		}
		expect(await historyItems(cookie, company.id, "&status=withdrawn")).toEqual(
			[],
		);
		const rejected = await historyItems(cookie, company.id, "&status=rejected");
		expect(rejected).toEqual(
			expect.arrayContaining(
				[`price:${priceId}`, `fare:${fareId}`].map((id) =>
					expect.objectContaining({
						id,
						note: "Model delisted",
						decisionMode: "manual",
						decidedBy: "LLM Gateway",
					}),
				),
			),
		);
	});

	it("labels automatically synced prices as published by the carrier model endpoint", async () => {
		const company = await createCompany(cookie);
		const [model] = await db
			.insert(tables.providerDraftModel)
			.values({
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "synced-model",
				externalId: "synced-model",
				status: "active",
			})
			.returning();
		await db.insert(tables.providerPriceFiling).values({
			providerCompanyId: company.id,
			draftModelId: model.id,
			kind: "update",
			inputPrice: "1e-6",
			outputPrice: "2e-6",
			status: "approved",
			autoApproved: true,
			fromModelsEndpoint: true,
		});
		expect(await historyItems(cookie, company.id, "&type=price")).toEqual([
			expect.objectContaining({
				requestedBy: "Carrier’s model endpoint",
				decisionMode: "automatic",
			}),
		]);
	});

	it("lets admins list and delist a listing", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id);
		const { model } = await created.json();
		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);

		const listed = await app.request(
			"/admin/airside/listings?providerId=mistral",
			{ headers: { Cookie: cookie } },
		);
		expect(listed.status).toBe(200);
		const [listing] = (await listed.json()).listings;
		expect(listing).toMatchObject({
			id: model.id,
			modelName: "mistral-large-3",
			status: "active",
			contextDeviation: null,
			autoRouteExcluded: false,
		});
		expect(listing.mappingIds.length).toBeGreaterThan(0);

		const delisted = await app.request(
			`/admin/airside/listings/${model.id}/delist`,
			json(cookie),
		);
		expect(delisted.status).toBe(200);
		expect((await delisted.json()).listing).toMatchObject({
			status: "delisted",
			delistReason: "admin",
			mappingIds: [],
		});
		const again = await app.request(
			`/admin/airside/listings/${model.id}/delist`,
			json(cookie),
		);
		expect(again.status).toBe(409);
	});

	it("runs the approval lifecycle through the admin queue", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id);
		const { model } = await created.json();
		const filingId = model.pendingFiling.id as string;

		const queue = await app.request("/admin/airside/filings?status=pending", {
			headers: { Cookie: cookie },
		});
		expect(queue.status).toBe(200);
		const queueBody = await queue.json();
		expect(queueBody.pendingCount).toBe(1);
		expect(queueBody.filings[0]).toMatchObject({
			id: filingId,
			kind: "initial",
			company: expect.objectContaining({ name: "Mistral Ops" }),
			model: expect.objectContaining({ modelName: "mistral-large-3" }),
			contextSizeWarning: null,
			cachedPriceWarnings: [],
		});

		// Approve the initial filing → model activates, pricing becomes current.
		const approved = await app.request(
			`/admin/airside/filings/${filingId}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		const models = await app.request(
			`/airside/models?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		const active = (await models.json()).models[0];
		expect(active).toMatchObject({
			status: "active",
			currentPricing: expect.objectContaining({ inputPrice: "2e-6" }),
			pendingFiling: null,
		});

		// Active models delist instead of deleting.
		// First file a price update and reject it: pricing must stay unchanged.
		const update = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "4e-6", outputPrice: "9e-6" }),
		);
		expect(update.status).toBe(201);
		const updateFiling = (await update.json()).filing;
		expect(updateFiling.kind).toBe("update");

		const rejected = await app.request(
			`/admin/airside/filings/${updateFiling.id}/reject`,
			json(cookie, { reviewNote: "Too steep" }),
		);
		expect(rejected.status).toBe(200);

		const afterReject = await app.request(
			`/airside/models?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		const stillActive = (await afterReject.json()).models[0];
		expect(stillActive).toMatchObject({
			status: "active",
			currentPricing: expect.objectContaining({ inputPrice: "2e-6" }),
			pendingFiling: null,
		});

		// Re-review of the same filing conflicts.
		const again = await app.request(
			`/admin/airside/filings/${updateFiling.id}/reject`,
			json(cookie, {}),
		);
		expect(again.status).toBe(409);

		const delisted = await app.request(`/airside/models/${model.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect((await delisted.json()).status).toBe("delisted");
		const delistedList = await app.request(
			`/airside/models?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect((await delistedList.json()).models[0]).toMatchObject({
			status: "delisted",
			delistReason: "removed",
			delistedAt: expect.any(String),
		});
		expect(
			await db.query.modelProviderMapping.findFirst({
				where: { modelId: { eq: "mistral-large-3" } },
			}),
		).toBeFalsy();

		// A live listing holding the name blocks the relist.
		const [holder] = await db
			.insert(tables.providerDraftModel)
			.values({
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "mistral-large-3",
				externalId: "mistral-large-3",
				family: "mistral",
			})
			.returning();
		await passPreflight(model.id);
		const blocked = await app.request(
			`/airside/models/${model.id}/relist`,
			json(cookie),
		);
		expect(blocked.status).toBe(409);
		await db
			.delete(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, holder.id));

		// Relisting is a request: the model stays delisted until an admin
		// approves it.
		const requestRelist = async () =>
			await app.request(`/airside/models/${model.id}/relist`, json(cookie));
		const inferenceProof = await recordInferenceProofs(model.id);
		const requested = await requestRelist();
		expect(requested.status).toBe(200);
		expect((await requested.json()).model).toMatchObject({
			inferenceProof,
			status: "delisted",
			relistRequestedAt: expect.any(String),
		});
		expect(
			await db.query.modelProviderMapping.findFirst({
				where: { modelId: { eq: "mistral-large-3" } },
			}),
		).toBeFalsy();
		expect((await requestRelist()).status).toBe(409);
		const relistQueue = await app.request(
			"/admin/airside/listings?relistRequested=true",
			{ headers: { Cookie: cookie } },
		);
		expect((await relistQueue.json()).listings).toEqual([
			expect.objectContaining({
				id: model.id,
				relistRequestedAt: expect.any(String),
			}),
		]);

		expect(
			await historyItems(cookie, company.id, "&type=relisting&status=pending"),
		).toEqual([
			expect.objectContaining({
				requestedAt: expect.any(String),
				decidedAt: null,
				oldValue: { status: "delisted" },
				newValue: { status: "active" },
			}),
		]);

		// A rejection leaves it delisted with the admin's note.
		const relistRejected = await app.request(
			`/admin/airside/listings/${model.id}/relist/reject`,
			json(cookie, { reviewNote: "Context window too small" }),
		);
		expect(relistRejected.status).toBe(200);
		const afterRelistReject = await app.request(
			`/airside/models?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect((await afterRelistReject.json()).models[0]).toMatchObject({
			status: "delisted",
			relistRequestedAt: null,
			relistReviewedAt: expect.any(String),
			relistReviewNote: "Context window too small",
		});

		// The carrier can request again, and withdraw a pending request.
		expect((await requestRelist()).status).toBe(200);
		const crewCookie = await createSecondUser("relist-crew@example.com");
		await db.insert(tables.providerCompanyMember).values({
			providerCompanyId: company.id,
			userId: "crew-relist-crew-example-com",
			role: "member",
		});
		const withdrawn = await app.request(`/airside/models/${model.id}/relist`, {
			method: "DELETE",
			headers: { Cookie: crewCookie },
		});
		expect(withdrawn.status).toBe(200);
		expect((await withdrawn.json()).model.relistRequestedAt).toBeNull();
		expect(
			(
				await app.request(
					`/admin/airside/listings/${model.id}/relist/approve`,
					json(cookie),
				)
			).status,
		).toBe(409);
		expect((await requestRelist()).status).toBe(200);

		// Approval restores service at the last approved fare, not the
		// relistRejected update.
		const relistApproved = await app.request(
			`/admin/airside/listings/${model.id}/relist/approve`,
			json(cookie),
		);
		expect(relistApproved.status).toBe(200);
		expect((await relistApproved.json()).listing).toMatchObject({
			status: "active",
			relistRequestedAt: null,
		});
		const relistHistory = await historyItems(
			cookie,
			company.id,
			"&type=relisting",
		);
		expect(relistHistory).toHaveLength(3);
		expect(relistHistory).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					status: "approved",
					requestedAt: expect.any(String),
					decidedAt: expect.any(String),
					decidedBy: "LLM Gateway",
				}),
				expect.objectContaining({
					status: "rejected",
					requestedAt: expect.any(String),
					decidedAt: expect.any(String),
					note: "Context window too small",
				}),
				expect.objectContaining({
					status: "withdrawn",
					decidedBy: "Crew Member",
					decidedAt: expect.any(String),
				}),
			]),
		);
		expect(await historyItems(cookie, company.id, "&type=delisting")).toEqual([
			expect.objectContaining({
				status: "approved",
				decisionMode: "automatic",
				decidedAt: expect.any(String),
			}),
		]);
		const relisted = await app.request(
			`/airside/models?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect((await relisted.json()).models[0]).toMatchObject({
			status: "active",
			delistedAt: null,
			delistReason: null,
			currentPricing: expect.objectContaining({ inputPrice: "2e-6" }),
		});
		const restored = await db.query.modelProviderMapping.findFirst({
			where: { modelId: { eq: "mistral-large-3" } },
		});
		expect(restored).toMatchObject({ source: "airside", status: "active" });
		expect(Number(restored!.inputPrice)).toBeCloseTo(2e-6);

		const relistAgain = await app.request(
			`/airside/models/${model.id}/relist`,
			json(cookie),
		);
		expect(relistAgain.status).toBe(409);
	});

	it("lists admin filings newest first with pagination", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const ids: string[] = [];
		for (const modelName of ["mistral-a", "mistral-b", "mistral-c"]) {
			const created = await createModel(cookie, company.id, { modelName });
			const { model } = await created.json();
			ids.push(model.pendingFiling.id as string);
		}
		for (const [index, id] of ids.entries()) {
			await db
				.update(tables.providerPriceFiling)
				.set({ createdAt: new Date(Date.UTC(2026, 0, index + 1)) })
				.where(eq(tables.providerPriceFiling.id, id));
		}

		const page = async (offset: number) => {
			const res = await app.request(
				`/admin/airside/filings?limit=2&offset=${offset}`,
				{ headers: { Cookie: cookie } },
			);
			expect(res.status).toBe(200);
			return await res.json();
		};
		const first = await page(0);
		expect(first.total).toBe(3);
		expect(first.filings.map((f: { id: string }) => f.id)).toEqual([
			ids[2],
			ids[1],
		]);
		const second = await page(2);
		expect(second.filings.map((f: { id: string }) => f.id)).toEqual([ids[0]]);
	});

	it("rejects admin queue access for non-admins", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "someone-else@example.com";
		const res = await app.request("/admin/airside/filings", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(403);
	});

	it("returns provider-scoped usage stats", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const hour = new Date();
		hour.setMinutes(0, 0, 0);
		await db.insert(tables.projectHourlyModelStats).values([
			{
				projectId: "test-project-id",
				hourTimestamp: hour,
				usedModel: "mistral-large-3",
				usedProvider: "mistral",
				requestCount: 10,
				errorCount: 3,
				clientErrorCount: 2,
				upstreamErrorCount: 1,
				inputTokens: "1000",
				outputTokens: "500",
				totalTokens: "1500",
				cost: 2,
			},
			{
				projectId: "test-project-id",
				hourTimestamp: hour,
				usedModel: "gpt-6",
				usedProvider: "openai",
				requestCount: 99,
				inputTokens: "9999",
				outputTokens: "9999",
				totalTokens: "19998",
				cost: 50,
			},
		]);

		const res = await app.request(
			`/airside/stats?providerCompanyId=${company.id}&days=7`,
			{ headers: { Cookie: cookie } },
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.providerIds).toEqual(["mistral"]);
		expect(body.totals).toMatchObject({
			requestCount: 10,
			errorCount: 1,
			cost: 2,
		});
		expect(body.byModel).toEqual([
			expect.objectContaining({
				providerId: "mistral",
				model: "mistral-large-3",
				requestCount: 10,
			}),
		]);
		expect(body.daily).toHaveLength(1);
		await db.insert(tables.modelProviderMappingHistoryHourly).values({
			modelId: "mistral-large-3",
			providerId: "mistral",
			modelProviderMappingId: "sparse-airside-idle",
			hourTimestamp: hour,
		});
		const dense = await app.request(
			`/airside/stats?providerCompanyId=${company.id}&days=7`,
			{ headers: { Cookie: cookie } },
		);
		expect(dense.status).toBe(200);
		expect(await dense.json()).toEqual(body);
		await db
			.delete(tables.modelProviderMappingHistoryHourly)
			.where(
				eq(
					tables.modelProviderMappingHistoryHourly.modelProviderMappingId,
					"sparse-airside-idle",
				),
			);
	});

	it("filters a fleet model across regions before the incident result limit", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const hour = new Date();
		hour.setMinutes(0, 0, 0);
		await db.insert(tables.projectHourlyModelStats).values([
			...Array.from({ length: 201 }, (_, index) => ({
				projectId: "test-project-id",
				hourTimestamp: hour,
				usedModel: `mistral/other-${index}`,
				usedProvider: "mistral",
				requestCount: 10,
				upstreamErrorCount: 10,
			})),
			...["mistral/mistral-large-3", "mistral/mistral-large-3:eu"].map(
				(usedModel) => ({
					projectId: "test-project-id",
					hourTimestamp: hour,
					usedModel,
					usedProvider: "mistral",
					requestCount: 10,
					upstreamErrorCount: 1,
				}),
			),
		]);
		const response = await app.request(
			`/airside/incidents?providerCompanyId=${company.id}&model=mistral/mistral-large-3`,
			{ headers: { Cookie: cookie } },
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(
			body.mappings.map((row: { usedModel: string }) => row.usedModel).sort(),
		).toEqual(["mistral/mistral-large-3", "mistral/mistral-large-3:eu"]);
	});

	it("returns per-mapping incidents scoped to claimed providers", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const hour = new Date();
		hour.setMinutes(0, 0, 0);
		await db.insert(tables.projectHourlyModelStats).values([
			{
				projectId: "test-project-id",
				hourTimestamp: hour,
				usedModel: "mistral/mistral-large-3",
				usedProvider: "mistral",
				requestCount: 10,
				errorCount: 5,
				clientErrorCount: 1,
				upstreamErrorCount: 3,
				gatewayErrorCount: 1,
				canceledCount: 1,
			},
			{
				projectId: "test-project-id",
				hourTimestamp: hour,
				usedModel: "mistral/mistral-small-4",
				usedProvider: "mistral",
				requestCount: 5,
			},
			{
				projectId: "test-project-id",
				hourTimestamp: hour,
				usedModel: "openai/gpt-6",
				usedProvider: "openai",
				requestCount: 99,
				errorCount: 50,
				upstreamErrorCount: 50,
			},
		]);

		const logs: {
			statusCode: number;
			retried: boolean;
			streamed: boolean;
			classification?: "client_error" | "canceled";
		}[] = [
			{ statusCode: 503, retried: false, streamed: true },
			{ statusCode: 503, retried: false, streamed: true },
			{ statusCode: 500, retried: true, streamed: false },
			{
				statusCode: 400,
				retried: false,
				streamed: false,
				classification: "client_error",
			},
			{
				statusCode: 502,
				retried: false,
				streamed: true,
				classification: "canceled",
			},
		];
		await db.insert(tables.log).values(
			logs.map((entry, i) => ({
				id: `incident-log-${i}`,
				requestId: `incident-request-${i}`,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				hasError: true,
				retried: entry.retried,
				streamed: entry.streamed,
				unifiedFinishReason: entry.classification ?? "upstream_error",
				errorDetails: {
					statusCode: entry.statusCode,
					statusText: "err",
					responseText: `failed ${entry.statusCode} for request req_${i}a1b2c3d4e5f6a7b8`,
				},
				duration: 100,
				usedMode: "credits" as const,
				requestedModel: "mistral-large-3",
				requestedProvider: "mistral",
				usedModel: "mistral/mistral-large-3",
				usedProvider: "mistral",
				responseSize: 10,
				mode: "credits" as const,
			})),
		);

		// A 200 that failed mid-response: an upstream error without error
		// details, described by its raw finish reason.
		await db.insert(tables.log).values({
			id: "incident-log-aborted",
			requestId: "incident-request-aborted",
			organizationId: "test-org-id",
			projectId: "test-project-id",
			apiKeyId: "test-api-key-id",
			hasError: true,
			retried: false,
			streamed: true,
			finishReason: "abort",
			unifiedFinishReason: "upstream_error",
			duration: 100,
			usedMode: "credits" as const,
			requestedModel: "mistral-large-3",
			requestedProvider: "mistral",
			usedModel: "mistral/mistral-large-3",
			usedProvider: "mistral",
			responseSize: 10,
			mode: "credits" as const,
		});

		const base = `/airside/incidents?providerCompanyId=${company.id}`;
		const res = await app.request(base, { headers: { Cookie: cookie } });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.providerIds).toEqual(["mistral"]);
		expect(body.windowHours).toBe(24);
		expect(body.mappings).toEqual([
			{
				providerId: "mistral",
				providerName: "Mistral AI",
				usedModel: "mistral/mistral-large-3",
				modelId: "mistral-large-3",
				region: null,
				requestCount: 10,
				errorCount: 4,
				upstreamErrorCount: 3,
				gatewayErrorCount: 1,
				errorRate: 0.4,
			},
		]);

		// A filtered mapping without errors still returns its row.
		const filtered = await app.request(
			`${base}&mapping=mistral/mistral-small-4`,
			{ headers: { Cookie: cookie } },
		);
		const filteredBody = await filtered.json();
		expect(filteredBody.mapping).toBe("mistral/mistral-small-4");
		expect(filteredBody.mappings).toEqual([
			expect.objectContaining({
				usedModel: "mistral/mistral-small-4",
				errorCount: 0,
				errorRate: 0,
			}),
		]);

		const tooWide = await app.request(`${base}&window=7d`, {
			headers: { Cookie: cookie },
		});
		expect(tooWide.status).toBe(400);

		const foreign = await app.request(`${base}&providerId=openai`, {
			headers: { Cookie: cookie },
		});
		expect(foreign.status).toBe(404);

		const errorsBase = `/airside/incidents/errors?providerCompanyId=${company.id}&providerId=mistral&mapping=mistral/mistral-large-3`;
		const errors = await app.request(errorsBase, {
			headers: { Cookie: cookie },
		});
		expect(errors.status).toBe(200);
		const errorsBody = await errors.json();
		// Every error the row counts, not a sample of them.
		expect(errorsBody.sampledErrors).toBe(4);
		expect(errorsBody.capped).toBe(false);
		expect(errorsBody.errors).toHaveLength(3);
		expect(errorsBody.errors).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ statusCode: 503, streamed: true, count: 2 }),
				expect.objectContaining({
					statusCode: 500,
					streamed: false,
					count: 1,
				}),
				expect.objectContaining({
					statusCode: null,
					statusText: "abort",
					classification: "upstream_error",
					streamed: true,
					count: 1,
				}),
			]),
		);

		const notRetried = await app.request(`${errorsBase}&includeRetried=false`, {
			headers: { Cookie: cookie },
		});
		const notRetriedBody = await notRetried.json();
		expect(notRetriedBody.sampledErrors).toBe(3);

		// The same errors grouped by type across mappings instead of per mapping.
		await db.insert(tables.projectHourlyModelStats).values({
			projectId: "test-project-id",
			hourTimestamp: hour,
			usedModel: "mistral/mistral-medium-3",
			usedProvider: "mistral",
			requestCount: 4,
			errorCount: 1,
			upstreamErrorCount: 1,
		});
		await db.insert(tables.log).values({
			id: "incident-log-other-model",
			requestId: "incident-request-other-model",
			organizationId: "test-org-id",
			projectId: "test-project-id",
			apiKeyId: "test-api-key-id",
			hasError: true,
			retried: false,
			streamed: false,
			unifiedFinishReason: "upstream_error",
			errorDetails: {
				statusCode: 503,
				statusText: "err",
				responseText: "failed 503 for request req_9a1b2c3d4e5f6a7b8",
			},
			duration: 100,
			usedMode: "credits" as const,
			requestedModel: "mistral-medium-3",
			requestedProvider: "mistral",
			usedModel: "mistral/mistral-medium-3",
			usedProvider: "mistral",
			responseSize: 10,
			mode: "credits" as const,
		});
		const typesBase = `/airside/incidents/error-types?providerCompanyId=${company.id}`;
		const types = await app.request(typesBase, {
			headers: { Cookie: cookie },
		});
		expect(types.status).toBe(200);
		const typesBody = await types.json();
		expect(typesBody).toMatchObject({
			sampledErrors: 5,
			sampleLimit: 100_000,
			cappedMappings: 0,
		});
		expect(typesBody.errors).toHaveLength(3);
		expect(typesBody.errors).toContainEqual(
			expect.objectContaining({
				statusCode: null,
				statusText: "abort",
				count: 1,
				streamedCount: 1,
			}),
		);
		expect(typesBody.errors.slice(0, 1)).toEqual([
			expect.objectContaining({
				statusCode: 503,
				count: 3,
				streamedCount: 2,
				models: [
					{
						providerId: "mistral",
						usedModel: "mistral/mistral-large-3",
						modelId: "mistral-large-3",
						region: null,
						count: 2,
						streamedCount: 2,
					},
					{
						providerId: "mistral",
						usedModel: "mistral/mistral-medium-3",
						modelId: "mistral-medium-3",
						region: null,
						count: 1,
						streamedCount: 0,
					},
				],
			}),
		]);
		expect(typesBody.errors).toContainEqual(
			expect.objectContaining({
				statusCode: 500,
				count: 1,
				streamedCount: 0,
				models: [expect.objectContaining({ modelId: "mistral-large-3" })],
			}),
		);

		const typesNotRetried = await app.request(
			`${typesBase}&includeRetried=false&mapping=mistral/mistral-large-3`,
			{ headers: { Cookie: cookie } },
		);
		const typesNotRetriedBody = await typesNotRetried.json();
		expect(typesNotRetriedBody.sampledErrors).toBe(3);
		expect(typesNotRetriedBody.errors).toHaveLength(2);

		// Request ids are masked by default; without grouping each 503 is its
		// own shape.
		expect(typesBody.errors[0].responseText).toBe(
			"failed 503 for request req_<id>",
		);
		const exactTypes = await app.request(`${typesBase}&groupSimilar=false`, {
			headers: { Cookie: cookie },
		});
		const exactTypesBody = await exactTypes.json();
		expect(exactTypesBody.sampledErrors).toBe(5);
		expect(exactTypesBody.errors).toHaveLength(5);
		const exactErrors = await app.request(`${errorsBase}&groupSimilar=false`, {
			headers: { Cookie: cookie },
		});
		expect((await exactErrors.json()).errors).toHaveLength(4);

		const foreignTypes = await app.request(`${typesBase}&providerId=openai`, {
			headers: { Cookie: cookie },
		});
		expect(foreignTypes.status).toBe(404);

		const foreignErrors = await app.request(
			`/airside/incidents/errors?providerCompanyId=${company.id}&providerId=openai&mapping=openai/gpt-6`,
			{ headers: { Cookie: cookie } },
		);
		expect(foreignErrors.status).toBe(404);

		// Admins see the same per-mapping view for any provider.
		const adminDenied = await app.request(
			"/admin/airside/incidents?providerId=mistral",
			{ headers: { Cookie: cookie } },
		);
		expect(adminDenied.status).toBe(403);
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		const adminView = await app.request(
			"/admin/airside/incidents?providerId=mistral",
			{ headers: { Cookie: cookie } },
		);
		expect(adminView.status).toBe(200);
		expect((await adminView.json()).mappings).toEqual(
			expect.arrayContaining(body.mappings),
		);
		const adminTypes = await app.request(
			"/admin/airside/incidents/error-types?providerId=mistral",
			{ headers: { Cookie: cookie } },
		);
		expect(adminTypes.status).toBe(200);
		// The admin view adds each error's occurrences over time for its graph.
		const adminTypesBody = await adminTypes.json();
		expect(adminTypesBody.timeline.bucketSeconds).toBe(1800);
		expect(
			adminTypesBody.errors.map(
				(error: { buckets: { start: number; count: number }[] }) =>
					error.buckets.reduce((sum, bucket) => sum + bucket.count, 0),
			),
		).toEqual(typesBody.errors.map((error: { count: number }) => error.count));
		expect(
			adminTypesBody.errors.map(
				({ buckets: _buckets, ...error }: { buckets: unknown }) => error,
			),
		).toEqual(typesBody.errors);

		const outsider = await createSecondUser("outsider@example.com");
		for (const path of [base, errorsBase, typesBase]) {
			const denied = await app.request(path, {
				headers: { Cookie: outsider },
			});
			expect(denied.status).toBe(404);
		}
	});

	it("excludes BYOK traffic from incidents unless asked", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const hour = new Date();
		hour.setMinutes(0, 0, 0);
		await db.insert(tables.projectHourlyModelStats).values({
			projectId: "test-project-id",
			hourTimestamp: hour,
			usedModel: "mistral/mistral-large-3",
			usedProvider: "mistral",
			requestCount: 10,
			apiKeysRequestCount: 6,
			errorCount: 5,
			upstreamErrorCount: 4,
			gatewayErrorCount: 1,
			apiKeysUpstreamErrorCount: 3,
			apiKeysGatewayErrorCount: 1,
		});
		await db.insert(tables.log).values(
			(["credits", "api-keys", "api-keys"] as const).map((usedMode, i) => ({
				id: `byok-incident-log-${i}`,
				requestId: `byok-incident-request-${i}`,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				hasError: true,
				unifiedFinishReason: "upstream_error" as const,
				errorDetails: {
					statusCode: 503,
					statusText: "err",
					responseText: "failed 503",
				},
				duration: 100,
				usedMode,
				requestedModel: "mistral-large-3",
				requestedProvider: "mistral",
				usedModel: "mistral/mistral-large-3",
				usedProvider: "mistral",
				responseSize: 10,
				mode: usedMode,
			})),
		);

		const base = `/airside/incidents?providerCompanyId=${company.id}`;
		const platform = await app.request(base, { headers: { Cookie: cookie } });
		expect((await platform.json()).mappings).toEqual([
			expect.objectContaining({
				requestCount: 4,
				errorCount: 1,
				upstreamErrorCount: 1,
				gatewayErrorCount: 0,
				errorRate: 0.25,
			}),
		]);
		const all = await app.request(`${base}&includeByok=true`, {
			headers: { Cookie: cookie },
		});
		expect((await all.json()).mappings).toEqual([
			expect.objectContaining({ requestCount: 10, errorCount: 5 }),
		]);

		const errorsBase = `/airside/incidents/errors?providerCompanyId=${company.id}&providerId=mistral&mapping=mistral/mistral-large-3`;
		const typesBase = `/airside/incidents/error-types?providerCompanyId=${company.id}`;
		for (const [path, field] of [
			[errorsBase, "sampledErrors"],
			[typesBase, "sampledErrors"],
		] as const) {
			const platformErrors = await app.request(path, {
				headers: { Cookie: cookie },
			});
			expect((await platformErrors.json())[field]).toBe(1);
			const allErrors = await app.request(`${path}&includeByok=true`, {
				headers: { Cookie: cookie },
			});
			expect((await allErrors.json())[field]).toBe(3);
		}

		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		const adminBase = "/admin/airside/incidents?providerId=mistral";
		const adminPlatform = await app.request(adminBase, {
			headers: { Cookie: cookie },
		});
		expect((await adminPlatform.json()).mappings).toEqual([
			expect.objectContaining({ requestCount: 4, errorCount: 1 }),
		]);
		const adminTypes = await app.request(
			"/admin/airside/incidents/error-types?providerId=mistral&includeByok=true",
			{ headers: { Cookie: cookie } },
		);
		expect((await adminTypes.json()).sampledErrors).toBe(3);
	});

	it("counts client errors on admin incidents when asked", async () => {
		await setUserEmail("ops@mistral.ai");
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";

		const hour = new Date();
		hour.setMinutes(0, 0, 0);
		await db.insert(tables.projectHourlyModelStats).values({
			projectId: "test-project-id",
			hourTimestamp: hour,
			usedModel: "mistral/mistral-large-3",
			usedProvider: "mistral",
			requestCount: 10,
			apiKeysRequestCount: 6,
			errorCount: 4,
			upstreamErrorCount: 1,
			clientErrorCount: 3,
		});
		await db.insert(tables.log).values(
			(
				[
					["credits", "upstream_error", "upstream down"],
					["credits", "client_error", "bad request"],
					["api-keys", "client_error", "bad request"],
					["api-keys", "client_error", "bad request"],
				] as const
			).map(([usedMode, unifiedFinishReason, responseText], i) => ({
				id: `client-incident-log-${i}`,
				requestId: `client-incident-request-${i}`,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				hasError: true,
				unifiedFinishReason,
				errorDetails: { statusCode: 400, statusText: "err", responseText },
				duration: 100,
				usedMode,
				requestedModel: "mistral-large-3",
				requestedProvider: "mistral",
				usedModel: "mistral/mistral-large-3",
				usedProvider: "mistral",
				responseSize: 10,
				mode: usedMode,
			})),
		);

		const get = async (path: string) =>
			await (await app.request(path, { headers: { Cookie: cookie } })).json();
		const base = "/admin/airside/incidents?providerId=mistral";
		const defaults = (await get(base)).mappings;
		expect(defaults).toEqual([
			expect.objectContaining({ requestCount: 4, errorCount: 1 }),
		]);
		expect(defaults[0]).not.toHaveProperty("clientErrorCount");
		expect((await get(`${base}&errorScope=all`)).mappings).toEqual([
			expect.objectContaining({
				requestCount: 4,
				errorCount: 2,
				clientErrorCount: 1,
				errorRate: 0.5,
			}),
		]);
		expect(
			(await get(`${base}&errorScope=all&includeByok=true`)).mappings,
		).toEqual([
			expect.objectContaining({
				requestCount: 10,
				errorCount: 4,
				clientErrorCount: 3,
			}),
		]);
		expect((await get(`${base}&errorScope=client`)).mappings).toEqual([
			expect.objectContaining({ errorCount: 1, clientErrorCount: 1 }),
		]);

		const types = "/admin/airside/incidents/error-types?providerId=mistral";
		expect((await get(types)).sampledErrors).toBe(1);
		expect((await get(`${types}&errorScope=all`)).sampledErrors).toBe(2);
		expect(
			(await get(`${types}&errorScope=all&includeByok=true`)).sampledErrors,
		).toBe(4);
		expect(
			(await get(`${types}&errorScope=all&errorMessage=bad%20request`))
				.sampledErrors,
		).toBe(1);

		const errors =
			"/admin/unstable-mappings/errors?provider=mistral&model=mistral/mistral-large-3&incidentsOnly=true";
		expect((await get(errors)).sampledErrors).toBe(1);
		expect((await get(`${errors}&errorScope=all`)).sampledErrors).toBe(2);
		expect((await get(`${errors}&errorScope=client`)).sampledErrors).toBe(1);
	});

	it("gates claims on the listing fee when configured", async () => {
		process.env.AIRSIDE_LISTING_PRICE_ID = "price_test_airside";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);

		const gated = await app.request(
			"/airside/claims",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		expect(gated.status).toBe(402);

		// The webhook marks the company paid; simulate its write.
		await db
			.update(tables.providerCompany)
			.set({ paymentStatus: "paid", paidAt: new Date() })
			.where(eq(tables.providerCompany.id, company.id));
		const claimed = await app.request(
			"/airside/claims",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		expect(claimed.status).toBe(201);

		// Companies expose the payment state to the portal.
		const companies = await app.request("/airside/companies", {
			headers: { Cookie: cookie },
		});
		expect((await companies.json()).companies[0]).toMatchObject({
			paymentStatus: "paid",
			paymentRequired: true,
		});
	});

	it("stores claim branding and serves it on internal providers", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		// Branding uploads are SVG-only; other image formats are rejected.
		const pngRes = await app.request(
			"/airside/claims",
			json(cookie, {
				providerCompanyId: company.id,
				providerId: "mistral",
				logoUrl: `data:image/png;base64,${"A".repeat(64)}`,
			}),
		);
		expect(pngRes.status).toBe(400);
		const logoUrl = `data:image/svg+xml;base64,${"A".repeat(64)}`;
		const res = await app.request(
			"/airside/claims",
			json(cookie, {
				providerCompanyId: company.id,
				providerId: "mistral",
				logoUrl,
			}),
		);
		expect(res.status).toBe(201);
		expect((await res.json()).claim.logoUrl).toBe(logoUrl);
		await activateClaim();

		await db
			.insert(tables.provider)
			.values({ id: "mistral", name: "Mistral", description: "" })
			.onConflictDoNothing();
		const providersRes = await app.request("/internal/providers");
		const { providers } = await providersRes.json();
		const mistral = providers.find((p: { id: string }) => p.id === "mistral");
		expect(mistral.airsideLogoUrl).toBe(logoUrl);

		const marksRes = await app.request("/internal/provider-marks");
		expect(marksRes.status).toBe(200);
		expect((await marksRes.json()).marks).toEqual({ mistral: logoUrl });
	});

	it("round-trips carrier rate limits on models", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			maxRpm: 60,
			maxRpd: 20000,
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model).toMatchObject({ maxRpm: 60, maxRpd: 20000 });

		const patched = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { maxRpm: 30, maxRpd: null }, "PATCH"),
		);
		expect(patched.status).toBe(200);
		expect((await patched.json()).model).toMatchObject({
			maxRpm: 30,
			maxRpd: null,
		});
	});

	it("reviews quantization changes before publishing them", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			quantization: "fp8",
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model.quantization).toBe("fp8");
		const patch = (body: Record<string, unknown>) =>
			app.request(`/airside/models/${model.id}`, json(cookie, body, "PATCH"));
		const publicQuantization = async () => {
			const response = await app.request("/internal/models");
			expect(response.status).toBe(200);
			const { models } = await response.json();
			return models.find(
				(entry: { id: string }) => entry.id === model.modelName,
			).mappings[0].quantization;
		};
		const draft = await patch({ quantization: "bf16" });
		expect(draft.status).toBe(200);
		expect((await draft.json()).model.quantization).toBe("bf16");
		expect((await patch({ quantization: "invalid" })).status).toBe(400);
		const outsider = await createSecondUser("outsider@example.com");
		expect(
			(
				await app.request(
					`/airside/models/${model.id}`,
					json(outsider, { quantization: "fp4" }, "PATCH"),
				)
			).status,
		).toBe(404);
		const approved = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		expect(await publicQuantization()).toBe("bf16");
		const filed = await patch({ quantization: "fp4" });
		const pending = (await filed.json()).model;
		expect(pending).toMatchObject({
			quantization: "bf16",
			pendingFiling: { kind: "metadata", metadata: { quantization: "fp4" } },
		});
		expect(await publicQuantization()).toBe("bf16");
		const rejected = await app.request(
			`/admin/airside/filings/${pending.pendingFiling.id}/reject`,
			json(cookie, {}),
		);
		expect(rejected.status).toBe(200);
		expect(await publicQuantization()).toBe("bf16");
		for (const quantization of ["fp4", null]) {
			const filed = await patch({ quantization });
			expect(filed.status).toBe(200);
			const { model: next } = await filed.json();
			const approved = await app.request(
				`/admin/airside/filings/${next.pendingFiling.id}/approve`,
				json(cookie),
			);
			expect(approved.status).toBe(200);
			expect(await publicQuantization()).toBe(quantization);
			const listed = await app.request(
				`/airside/models?providerCompanyId=${company.id}`,
				{ headers: { Cookie: cookie } },
			);
			expect((await listed.json()).models[0].quantization).toBe(quantization);
		}
		expect(
			(await (await patch({ quantization: null })).json()).model.pendingFiling,
		).toBeNull();
	});

	it("materializes approved listings into the DB catalogue", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id);
		const { model } = await created.json();

		// Drafts are not in the catalogue yet.
		expect(
			await db.query.modelProviderMapping.findFirst({
				where: { modelId: { eq: "mistral-large-3" } },
			}),
		).toBeFalsy();

		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		const mapping = await db.query.modelProviderMapping.findFirst({
			where: { modelId: { eq: "mistral-large-3" } },
		});
		expect(mapping).toMatchObject({
			providerId: "mistral",
			externalId: "mistral-large-3",
			source: "airside",
			status: "active",
		});
		expect(Number(mapping!.inputPrice)).toBeCloseTo(2e-6);
		const catalogueModel = await db.query.model.findFirst({
			where: { id: { eq: "mistral-large-3" } },
		});
		expect(catalogueModel).toMatchObject({ family: "mistral" });
		const publicModels = await app.request("/internal/models");
		expect(publicModels.status).toBe(200);
		const published = (await publicModels.json()).models.find(
			(entry: { id: string }) => entry.id === "mistral-large-3",
		);
		expect(published).toMatchObject({
			name: "Mistral Large 3",
			mappings: [
				expect.objectContaining({
					providerId: "mistral",
					audio: false,
					tools: true,
				}),
			],
		});
		expect(Number(published.mappings[0].inputPrice)).toBeCloseTo(2e-6);

		const proof = await recordInferenceProofs(model.id);
		// Metadata edits on a live listing are filed, not applied.
		await passPreflight(model.id);
		const filed = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { contextSize: 128000, tools: false }, "PATCH"),
		);
		expect(filed.status).toBe(200);
		const { model: edited } = await filed.json();
		expect(edited.inferenceProof).toEqual(proof);
		const metadataFiling = edited.pendingFiling;
		expect(metadataFiling).toMatchObject({
			kind: "metadata",
			metadata: { contextSize: 128000, tools: false },
		});
		const beforeApproval = (
			await (await app.request("/internal/models")).json()
		).models.find((entry: { id: string }) => entry.id === "mistral-large-3");
		expect(beforeApproval.mappings[0]).toMatchObject({
			contextSize: 256000,
			tools: true,
		});
		// A second edit replaces the pending change instead of queueing.
		const second = await app.request(
			`/airside/models/${model.id}`,
			json(
				cookie,
				{ contextSize: 128000, tools: false, maxOutput: 4096 },
				"PATCH",
			),
		);
		expect(second.status).toBe(200);
		const replacement = (await second.json()).model.pendingFiling;
		expect(replacement.id).not.toBe(metadataFiling.id);
		expect(replacement).toMatchObject({
			kind: "metadata",
			metadata: { contextSize: 128000, tools: false, maxOutput: 4096 },
		});
		const queued = await app.request("/admin/airside/filings?status=pending", {
			headers: { Cookie: cookie },
		});
		const queuedFiling = (await queued.json()).filings.find(
			(entry: { id: string }) => entry.id === replacement.id,
		);
		expect(queuedFiling).toMatchObject({
			kind: "metadata",
			currentMetadata: { contextSize: 256000, tools: true },
		});
		await app.request(
			`/admin/airside/filings/${replacement.id}/approve`,
			json(cookie),
		);
		const afterMetadataUpdate = await app.request("/internal/models");
		const updatedMetadata = (await afterMetadataUpdate.json()).models.find(
			(entry: { id: string }) => entry.id === "mistral-large-3",
		);
		expect(updatedMetadata.mappings[0]).toMatchObject({
			contextSize: 128000,
			tools: false,
			maxOutput: 4096,
		});
		expect(await historyItems(cookie, company.id, "&type=metadata")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					status: "approved",
					oldValue: expect.objectContaining({ contextSize: 256000 }),
					newValue: expect.objectContaining({
						contextSize: 128000,
						maxOutput: 4096,
					}),
				}),
				expect.objectContaining({
					status: "withdrawn",
					requestedAt: expect.any(String),
					decidedAt: expect.any(String),
				}),
			]),
		);
		// Saving the current values again is a no-op, not another filing.
		const unchanged = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { contextSize: 128000, tools: false }, "PATCH"),
		);
		expect(unchanged.status).toBe(200);
		expect((await unchanged.json()).model.pendingFiling).toBeNull();

		// A price-update approval upserts the mapping and its prices.
		const update = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "4e-6", outputPrice: "9e-6" }),
		);
		const updateFiling = (await update.json()).filing;
		// The rebuilt row must take the image limit from the listing.
		await db
			.update(tables.providerDraftModel)
			.set({ catalogueMetadata: { maxChatInputImages: 8 } })
			.where(eq(tables.providerDraftModel.id, model.id));
		await db
			.delete(tables.modelProviderMapping)
			.where(eq(tables.modelProviderMapping.id, mapping!.id));
		await app.request(
			`/admin/airside/filings/${updateFiling.id}/approve`,
			json(cookie),
		);
		const repriced = await db.query.modelProviderMapping.findFirst({
			where: { modelId: { eq: "mistral-large-3" } },
		});
		expect(Number(repriced!.inputPrice)).toBeCloseTo(4e-6);
		expect(repriced!.maxChatInputImages).toBe(8);
		const afterPriceUpdate = await app.request("/internal/models");
		const updatedPrice = (await afterPriceUpdate.json()).models.find(
			(entry: { id: string }) => entry.id === "mistral-large-3",
		);
		expect(Number(updatedPrice.mappings[0].inputPrice)).toBeCloseTo(4e-6);

		// Delisting removes the materialized rows again.
		await app.request(`/airside/models/${model.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(
			await db.query.modelProviderMapping.findFirst({
				where: { modelId: { eq: "mistral-large-3" } },
			}),
		).toBeFalsy();
		expect(
			await db.query.model.findFirst({
				where: { id: { eq: "mistral-large-3" } },
			}),
		).toBeFalsy();
	});

	it("pauses and resumes a live listing without review", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();

		const draftPause = await app.request(
			`/airside/models/${model.id}/pause`,
			json(cookie),
		);
		expect(draftPause.status).toBe(409);

		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		const proof = await recordInferenceProofs(model.id);
		const mappingStatus = async () =>
			(
				await db.query.modelProviderMapping.findMany({
					where: { modelId: { eq: "mistral-large-3" } },
				})
			).map((row) => row.status);

		const paused = await app.request(
			`/airside/models/${model.id}/pause`,
			json(cookie),
		);
		expect(paused.status).toBe(200);
		const pausedModel = (await paused.json()).model;
		expect(pausedModel.inferenceProof).toEqual(proof);
		expect(pausedModel.status).toBe("active");
		expect(pausedModel.pausedAt).toEqual(expect.any(String));
		expect(pausedModel.currentPricing).not.toBeNull();
		expect(await mappingStatus()).toEqual(["inactive"]);
		// Admin sees why the listing is out of service.
		const adminListings = await app.request(
			"/admin/airside/listings?providerId=mistral",
			{ headers: { Cookie: cookie } },
		);
		expect((await adminListings.json()).listings[0]).toMatchObject({
			status: "active",
			pausedAt: pausedModel.pausedAt,
		});
		const providerDetail = await app.request("/admin/providers/mistral", {
			headers: { Cookie: cookie },
		});
		expect(providerDetail.status).toBe(200);
		expect(
			(await providerDetail.json()).models.find(
				(row: { modelId: string }) => row.modelId === "mistral-large-3",
			),
		).toMatchObject({
			status: "inactive",
			airsidePausedAt: pausedModel.pausedAt,
		});
		const pausedAgain = await app.request(
			`/airside/models/${model.id}/pause`,
			json(cookie),
		);
		expect(pausedAgain.status).toBe(409);

		// An approval landing while paused reprices without resuming.
		const update = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "4e-6", outputPrice: "9e-6" }),
		);
		await app.request(
			`/admin/airside/filings/${(await update.json()).filing.id}/approve`,
			json(cookie),
		);
		expect(await mappingStatus()).toEqual(["inactive"]);

		const resumed = await app.request(
			`/airside/models/${model.id}/resume`,
			json(cookie),
		);
		expect(resumed.status).toBe(200);
		expect((await resumed.json()).model).toMatchObject({
			pausedAt: null,
			inferenceProof: proof,
		});
		expect(await mappingStatus()).toEqual(["active"]);
		const resumedAgain = await app.request(
			`/airside/models/${model.id}/resume`,
			json(cookie),
		);
		expect(resumedAgain.status).toBe(409);
	});

	it("replaces or withdraws a pending change and waits behind a fare filing", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();
		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);

		const filed = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { contextSize: 128000 }, "PATCH"),
		);
		const first = (await filed.json()).model.pendingFiling;
		expect(first).toMatchObject({
			kind: "metadata",
			metadata: { contextSize: 128000 },
		});
		const repeated = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { contextSize: 128000 }, "PATCH"),
		);
		expect(repeated.status).toBe(200);
		expect((await repeated.json()).model.pendingFiling.id).toBe(first.id);
		expect(
			await historyItems(cookie, company.id, "&type=metadata&status=withdrawn"),
		).toEqual([]);

		// Re-filing replaces the pending change and retains the earlier revision in history.
		const replaced = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { tools: false }, "PATCH"),
		);
		expect(replaced.status).toBe(200);
		const replacement = (await replaced.json()).model.pendingFiling;
		expect(replacement.id).not.toBe(first.id);
		expect(replacement).toMatchObject({
			metadata: { tools: false },
		});
		expect(
			await db.query.providerPriceFiling.findMany({
				where: { draftModelId: { eq: model.id }, status: { eq: "pending" } },
			}),
		).toHaveLength(1);

		// An empty save keeps it; saving the live values back withdraws it.
		const empty = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, {}, "PATCH"),
		);
		expect((await empty.json()).model.pendingFiling).toMatchObject({
			id: replacement.id,
		});
		const withdrawn = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { tools: true }, "PATCH"),
		);
		expect(withdrawn.status).toBe(200);
		expect((await withdrawn.json()).model.pendingFiling).toBeNull();
		expect(
			await db.query.providerPriceFiling.findFirst({
				where: { id: { eq: replacement.id } },
			}),
		).toBeFalsy();

		// A pending fare filing still fences metadata edits.
		const fare = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "4e-6", outputPrice: "9e-6" }),
		);
		expect(fare.status).toBe(201);
		const fenced = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { tools: false }, "PATCH"),
		);
		expect(fenced.status).toBe(409);
	});

	it("keeps an admin's image limit on every live row across price changes and relists", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const pricing = {
			inputPrice: "2e-6",
			outputPrice: "6e-6",
			regionPrices: [{ region: "au", inputPrice: "3e-6", outputPrice: "8e-6" }],
		};
		const created = await createModel(cookie, company.id, { pricing });
		const { model } = await created.json();
		const approve = async (filingId: string) => {
			const res = await app.request(
				`/admin/airside/filings/${filingId}/approve`,
				json(cookie),
			);
			expect(res.status).toBe(200);
		};
		await approve(model.pendingFiling.id);
		await db
			.update(tables.providerDraftModel)
			.set({ catalogueMetadata: { maxTemperature: 1 } })
			.where(eq(tables.providerDraftModel.id, model.id));

		const setLimit = async (maxChatInputImages: unknown) =>
			await app.request(
				`/admin/airside/listings/${model.id}`,
				json(cookie, { maxChatInputImages }, "PATCH"),
			);
		const liveLimits = async () => {
			const rows = await db.query.modelProviderMapping.findMany({
				where: { modelId: { eq: "mistral-large-3" } },
			});
			return Object.fromEntries(
				rows.map((row) => [row.region ?? "default", row.maxChatInputImages]),
			);
		};

		for (const invalid of [0, -1, 1.5, "8"]) {
			expect((await setLimit(invalid)).status).toBe(400);
		}
		expect(await liveLimits()).toEqual({ default: null, au: null });

		const saved = await setLimit(8);
		expect(saved.status).toBe(200);
		expect((await saved.json()).listing.maxChatInputImages).toBe(8);
		expect(await liveLimits()).toEqual({ default: 8, au: 8 });
		const listing = await db.query.providerDraftModel.findFirst({
			where: { id: { eq: model.id } },
		});
		expect(listing!.catalogueMetadata).toEqual({
			maxTemperature: 1,
			maxChatInputImages: 8,
		});

		const update = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { ...pricing, inputPrice: "4e-6" }),
		);
		await approve((await update.json()).filing.id);
		expect(await liveLimits()).toEqual({ default: 8, au: 8 });

		await app.request(
			`/admin/airside/listings/${model.id}/delist`,
			json(cookie),
		);
		expect(await liveLimits()).toEqual({});
		await passPreflight(model.id);
		const requested = await app.request(
			`/airside/models/${model.id}/relist`,
			json(cookie),
		);
		expect(requested.status).toBe(200);
		const relisted = await app.request(
			`/admin/airside/listings/${model.id}/relist/approve`,
			json(cookie),
		);
		expect(relisted.status).toBe(200);
		expect(await liveLimits()).toEqual({ default: 8, au: 8 });

		expect((await setLimit(null)).status).toBe(200);
		expect(await liveLimits()).toEqual({ default: null, au: null });

		// deepinfra's limit for this model is declared in the catalogue.
		await db
			.update(tables.providerDraftModel)
			.set({ providerId: "deepinfra", modelName: "hy4-flash" })
			.where(eq(tables.providerDraftModel.id, model.id));
		const declared = await setLimit(100);
		expect(declared.status).toBe(409);
		expect(await declared.text()).toContain("sets this limit to 30");
	});

	it("keeps the daily image limit allowance when drafts are deleted", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const statuses: number[] = [];
		// Deleting a draft deletes its tests, which the allowance counts.
		for (let round = 0; round < 5; round++) {
			const created = await createModel(cookie, company.id, { vision: true });
			expect(created.status).toBe(201);
			const { model } = await created.json();
			for (let test = 0; test < 5; test++) {
				const res = await app.request(
					`/airside/models/${model.id}/image-limit`,
					json(cookie, { maxChatInputImages: 100 }, "PUT"),
				);
				statuses.push(res.status);
				await db
					.update(tables.providerModelVerification)
					.set({ status: "failed", completedAt: new Date() })
					.where(eq(tables.providerModelVerification.draftModelId, model.id));
			}
			const deleted = await app.request(`/airside/models/${model.id}`, {
				method: "DELETE",
				headers: { Cookie: cookie },
			});
			expect(await deleted.json()).toEqual({ status: "deleted" });
		}
		const accepted = statuses.filter((status) => status === 200);
		expect(accepted.length).toBeLessThanOrEqual(20);
		expect(new Set(statuses)).toEqual(new Set([409]));
	});

	it("tests a carrier's image limit before it applies, below an admin's", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const pricing = { inputPrice: "2e-6", outputPrice: "6e-6" };
		const created = await createModel(cookie, company.id, {
			vision: true,
			pricing,
		});
		const { model } = await created.json();
		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		const put = async (maxChatInputImages: unknown, as = cookie) =>
			await app.request(
				`/airside/models/${model.id}/image-limit`,
				json(as, { maxChatInputImages }, "PUT"),
			);
		const live = async () =>
			(
				await db.query.modelProviderMapping.findFirst({
					where: { modelId: { eq: "mistral-large-3" } },
				})
			)?.maxChatInputImages;
		// What the worker writes when a test ends.
		const settle = async (passed: boolean, value: number) => {
			const row = await db.query.providerDraftModel.findFirst({
				where: { id: { eq: model.id } },
			});
			await db
				.update(tables.providerModelVerification)
				.set({
					status: passed ? "passed" : "failed",
					completedAt: new Date(),
					checks: [
						{
							id: "image_limit",
							label: "Images per request",
							status: passed ? "passed" : "failed",
							feedback: passed ? "Passed" : "Too many images",
						},
					],
				})
				.where(
					eq(
						tables.providerModelVerification.id,
						row!.imageLimitVerificationId!,
					),
				);
			if (passed) {
				const [updated] = await db
					.update(tables.providerDraftModel)
					.set({ carrierMaxChatInputImages: value })
					.where(eq(tables.providerDraftModel.id, model.id))
					.returning();
				await syncAirsideModelMetadata(updated);
			}
		};
		const imageLimit = async () => {
			const res = await app.request(
				`/airside/models?providerCompanyId=${company.id}`,
				{ headers: { Cookie: cookie } },
			);
			return (await res.json()).models[0];
		};

		for (const invalid of [0, 1.5, 101, "8"]) {
			expect((await put(invalid)).status).toBe(400);
		}
		const outsider = await createSecondUser("outsider@example.com");
		expect((await put(8, outsider)).status).toBe(404);

		const queued = await put(8);
		expect(queued.status).toBe(200);
		expect((await queued.json()).model.imageLimit).toMatchObject({
			inForce: null,
			source: null,
			carrier: null,
			test: { value: 8, status: "pending" },
		});
		expect(await live()).toBeNull();
		expect((await put(9)).status).toBe(409);
		// Removing the limit cancels its queued test, so another can start.
		const cancelled = await put(null);
		expect((await cancelled.json()).model.imageLimit.test).toBeNull();
		expect((await put(8)).status).toBe(200);
		// The test proves only the limit, so it is no preflight.
		expect((await imageLimit()).latestVerification?.checks ?? []).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ id: "image_limit" })]),
		);

		await settle(true, 8);
		expect((await imageLimit()).imageLimit).toMatchObject({
			inForce: 8,
			source: "carrier",
			test: { value: 8, status: "verified" },
		});
		expect(await live()).toBe(8);

		expect((await put(20)).status).toBe(200);
		expect(await live()).toBe(8);
		await settle(false, 20);
		expect((await imageLimit()).imageLimit).toMatchObject({
			inForce: 8,
			carrier: 8,
			test: { value: 20, status: "failed", error: "Too many images" },
		});

		const admin = async (maxChatInputImages: number | null) =>
			await app.request(
				`/admin/airside/listings/${model.id}`,
				json(cookie, { maxChatInputImages }, "PATCH"),
			);
		expect((await admin(5)).status).toBe(200);
		expect((await imageLimit()).imageLimit).toMatchObject({
			inForce: 5,
			source: "admin",
			carrier: 8,
		});
		expect(await live()).toBe(5);
		expect((await admin(null)).status).toBe(200);
		expect(await live()).toBe(8);

		const update = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { ...pricing, inputPrice: "4e-6" }),
		);
		await app.request(
			`/admin/airside/filings/${(await update.json()).filing.id}/approve`,
			json(cookie),
		);
		expect(await live()).toBe(8);
		await app.request(
			`/admin/airside/listings/${model.id}/delist`,
			json(cookie),
		);
		await passPreflight(model.id);
		await app.request(`/airside/models/${model.id}/relist`, json(cookie));
		await app.request(
			`/admin/airside/listings/${model.id}/relist/approve`,
			json(cookie),
		);
		expect(await live()).toBe(8);
		expect((await imageLimit()).imageLimit.test.status).toBe("failed");

		// Three tests are used up; two more reach the daily allowance.
		for (const value of [9, 10]) {
			expect((await put(value)).status).toBe(200);
			await settle(false, value);
		}
		expect((await put(12)).status).toBe(429);

		const removed = await put(null);
		expect((await removed.json()).model.imageLimit).toEqual({
			inForce: null,
			source: null,
			carrier: null,
			test: null,
		});
		expect(await live()).toBeNull();

		await db
			.update(tables.providerDraftModel)
			.set({ providerId: "deepinfra", modelName: "hy4-flash" })
			.where(eq(tables.providerDraftModel.id, model.id));
		const declared = await put(8);
		expect(declared.status).toBe(409);
		expect(await declared.text()).toContain("sets this limit to 30");
	});

	it("materializes and replaces per-region fares", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			quantization: "fp8",
			pricing: {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				regionPrices: [
					{ region: "au", inputPrice: "3e-6", outputPrice: "8e-6" },
				],
			},
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model.pendingFiling.regionPrices).toEqual([
			{
				region: "au",
				inputPrice: "3e-6",
				outputPrice: "8e-6",
				cachedInputPrice: null,
				requestPrice: null,
			},
		]);

		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		const mappings = await db.query.modelProviderMapping.findMany({
			where: { modelId: { eq: "mistral-large-3" } },
		});
		expect(mappings).toHaveLength(2);
		expect(mappings.every((mapping) => mapping.quantization === "fp8")).toBe(
			true,
		);
		const auRow = mappings.find((mapping) => mapping.region === "au");
		expect(auRow).toMatchObject({ source: "airside", status: "active" });
		expect(Number(auRow!.inputPrice)).toBeCloseTo(3e-6);
		expect(Number(auRow!.outputPrice)).toBeCloseTo(8e-6);

		// A stale catalogue-sourced regional leftover is swept on the next
		// approved filing, and the filed set replaces the previous regions.
		await db.insert(tables.modelProviderMapping).values({
			modelId: "mistral-large-3",
			providerId: "mistral",
			region: "us",
			externalId: "mistral-large-3",
			source: "catalogue",
			inputPrice: "9e-6",
			outputPrice: "9e-6",
			streaming: true,
			status: "active",
		});
		// Left over from the catalogue row the listing took over.
		await db
			.update(tables.modelProviderMapping)
			.set({ deprecatedAt: new Date("2026-01-01") })
			.where(eq(tables.modelProviderMapping.modelId, "mistral-large-3"));
		const update = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				regionPrices: [
					{
						region: "eu-frankfurt",
						inputPrice: "4e-6",
						outputPrice: "9e-6",
						cachedInputPrice: "1e-6",
					},
				],
			}),
		);
		expect(update.status).toBe(201);
		const updateFiling = (await update.json()).filing;
		await app.request(
			`/admin/airside/filings/${updateFiling.id}/approve`,
			json(cookie),
		);
		const replaced = await db.query.modelProviderMapping.findMany({
			where: { modelId: { eq: "mistral-large-3" } },
		});
		expect(replaced.map((mapping) => mapping.region).sort()).toEqual([
			"eu-frankfurt",
			null,
		]);
		expect(replaced.every((mapping) => mapping.quantization === "fp8")).toBe(
			true,
		);
		expect(replaced.map((mapping) => mapping.deprecatedAt)).toEqual([
			null,
			null,
		]);
		const euRow = replaced.find((mapping) => mapping.region === "eu-frankfurt");
		expect(Number(euRow!.inputPrice)).toBeCloseTo(4e-6);
		expect(Number(euRow!.cachedInputPrice)).toBeCloseTo(1e-6);

		// Filing without regions drops every regional row.
		const flat = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "2e-6", outputPrice: "6e-6" }),
		);
		const flatFiling = (await flat.json()).filing;
		await app.request(
			`/admin/airside/filings/${flatFiling.id}/approve`,
			json(cookie),
		);
		const flatMappings = await db.query.modelProviderMapping.findMany({
			where: { modelId: { eq: "mistral-large-3" } },
		});
		expect(flatMappings).toHaveLength(1);
		expect(flatMappings[0].region).toBeNull();

		// Delisting removes everything.
		await app.request(`/airside/models/${model.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(
			await db.query.modelProviderMapping.findFirst({
				where: { modelId: { eq: "mistral-large-3" } },
			}),
		).toBeFalsy();
	});

	it("keeps regions consistent under a concurrent drop and filing", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			pricing: {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				regionPrices: [
					{ region: "au", inputPrice: "3e-6", outputPrice: "8e-6" },
					{ region: "eu-frankfurt", inputPrice: "4e-6", outputPrice: "9e-6" },
				],
			},
		});
		const { model } = await created.json();
		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);

		// The model-row lock serializes these; whichever lands second sees the
		// first's write instead of interleaving with it.
		const [dropRes, filingRes] = await Promise.all([
			app.request(`/airside/models/${model.id}/regions/au`, {
				method: "DELETE",
				headers: { Cookie: cookie },
			}),
			app.request(
				`/airside/models/${model.id}/price-filings`,
				json(cookie, {
					inputPrice: "2e-6",
					outputPrice: "6e-6",
					regionPrices: [
						{ region: "au", inputPrice: "3e-6", outputPrice: "8e-6" },
					],
				}),
			),
		]);
		// Legal outcomes: drop first (filing then queues as pending) or filing
		// first (drop rejected while it is pending). Never both rejected.
		expect(dropRes.status === 200 || filingRes.status === 201).toBe(true);

		// The materialized regional rows always mirror the effective (latest
		// approved) filing — a drop can never resurrect or orphan a region.
		const approvedFilings = await db.query.providerPriceFiling.findMany({
			where: { draftModelId: { eq: model.id }, status: { eq: "approved" } },
			orderBy: { createdAt: "desc" },
		});
		const effectiveRegions = (approvedFilings[0].regionPrices ?? [])
			.map((entry) => entry.region)
			.sort();
		const mappings = await db.query.modelProviderMapping.findMany({
			where: { modelId: { eq: "mistral-large-3" } },
		});
		const materializedRegions = mappings
			.map((mapping) => mapping.region)
			.filter(
				(mappingRegion): mappingRegion is string => mappingRegion !== null,
			)
			.sort();
		expect(materializedRegions).toEqual(effectiveRegions);
	});

	it("rejects malformed regional fares", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const badId = await createModel(cookie, company.id, {
			pricing: {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				regionPrices: [
					{ region: "AU!", inputPrice: "3e-6", outputPrice: "8e-6" },
				],
			},
		});
		expect(badId.status).toBe(400);
		const duplicate = await createModel(cookie, company.id, {
			pricing: {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				regionPrices: [
					{ region: "au", inputPrice: "3e-6", outputPrice: "8e-6" },
					{ region: "au", inputPrice: "4e-6", outputPrice: "9e-6" },
				],
			},
		});
		expect(duplicate.status).toBe(400);
	});

	it("drops a region immediately without a review cycle", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const created = await createModel(cookie, company.id, {
			pricing: {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				regionPrices: [
					{ region: "au", inputPrice: "3e-6", outputPrice: "8e-6" },
					{ region: "eu-frankfurt", inputPrice: "4e-6", outputPrice: "9e-6" },
				],
			},
		});
		const { model } = await created.json();
		const dropRegion = (region: string) =>
			app.request(`/airside/models/${model.id}/regions/${region}`, {
				method: "DELETE",
				headers: { Cookie: cookie },
			});

		// Drafts have no effective pricing to drop a region from.
		expect((await dropRegion("au")).status).toBe(409);

		const approveRes = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(approveRes.status).toBe(200);

		expect((await dropRegion("mars")).status).toBe(404);

		const proof = await recordInferenceProofs(model.id);
		const removed = await dropRegion("au");
		expect(removed.status).toBe(200);
		const removedModel = (await removed.json()).model;
		expect(removedModel.inferenceProof).toEqual(proof);
		expect(removedModel.currentPricing.regionPrices).toEqual([
			{
				region: "eu-frankfurt",
				inputPrice: "4e-6",
				outputPrice: "9e-6",
				cachedInputPrice: null,
				requestPrice: null,
			},
		]);
		expect(removedModel.pendingFiling).toBeNull();
		const mappings = await db.query.modelProviderMapping.findMany({
			where: { modelId: { eq: "mistral-large-3" } },
		});
		expect(mappings.map((mapping) => mapping.region).sort()).toEqual([
			"eu-frankfurt",
			null,
		]);

		// Removing the last region leaves default-only pricing.
		const last = await dropRegion("eu-frankfurt");
		expect(last.status).toBe(200);
		expect((await last.json()).model.currentPricing.regionPrices).toBeNull();
		expect(
			(
				await db.query.modelProviderMapping.findMany({
					where: { modelId: { eq: "mistral-large-3" } },
				})
			).map((mapping) => mapping.region),
		).toEqual([null]);

		// A pending filing blocks removal so approval cannot resurrect the region.
		const pendingUpdate = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				regionPrices: [
					{ region: "au", inputPrice: "3e-6", outputPrice: "8e-6" },
				],
			}),
		);
		expect(pendingUpdate.status).toBe(201);
		expect((await dropRegion("au")).status).toBe(409);
	});

	it("refuses listings that shadow the static catalogue", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const res = await createModel(cookie, company.id, {
			modelName: "mistral-large-latest",
		});
		expect(res.status).toBe(409);
	});

	it("publishes a new provider mapping on an existing model", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const existingModel = (catalogueModels as readonly ModelDefinition[]).find(
			(model) =>
				!model.providers.some((mapping) => mapping.providerId === "mistral"),
		);
		expect(existingModel).toBeTruthy();

		const created = await createModel(cookie, company.id, {
			modelName: existingModel!.id,
			displayName: existingModel!.name ?? existingModel!.id,
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);

		const publicModels = await app.request("/internal/models");
		const published = (await publicModels.json()).models.find(
			(entry: { id: string }) => entry.id === existingModel!.id,
		);
		const publishedMapping = published.mappings.find(
			(mapping: { providerId: string }) => mapping.providerId === "mistral",
		);
		expect(publishedMapping).toMatchObject({
			providerId: "mistral",
			externalId: existingModel!.id,
		});
		expect(Number(publishedMapping.inputPrice)).toBeCloseTo(2e-6);
	});

	it("rejects malformed price strings", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		for (const bad of ["", " ", "0x1F", "-1e-6", "1,4e-6"]) {
			const res = await createModel(cookie, company.id, {
				pricing: { inputPrice: bad, outputPrice: "1e-6" },
			});
			expect(res.status).toBe(400);
		}
	});

	it("keeps carrier settings independent of admin prioritization", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		// Admin provider prioritization is a separate internal knob — carrier
		// settings neither read nor touch it.
		await db.insert(tables.routingScoreMultiplier).values({
			provider: "mistral",
			model: null,
			scoreMultiplier: "0.5",
			reason: "manual penalty",
		});

		const filed = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.2,
					marginPercent: 0.3,
				},
				"PUT",
			),
		);
		expect(filed.status).toBe(201);
		const { filing } = await filed.json();
		const approved = await app.request(
			`/admin/airside/routing-filings/${filing.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		// The discounted price is adjusted by the accepted margin.
		expect((await approved.json()).filing.routingAdjustment).toBeCloseTo(-0.28);

		// The admin row is untouched, and no airside row was mirrored in.
		const multipliers = await db.query.routingScoreMultiplier.findMany({
			where: { provider: { eq: "mistral" } },
		});
		expect(multipliers).toHaveLength(1);
		expect(multipliers[0].reason).toBe("manual penalty");
		await db.delete(tables.routingScoreMultiplier);
	});

	it("keeps a revocation note private when a carrier profile save races revocation", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		const crew = await createSecondUser("claim-privacy@mistral.ai");
		const company = await createCompany(crew);
		const file = async () => {
			const response = await app.request(
				"/airside/claims",
				json(crew, { providerCompanyId: company.id, providerId: "mistral" }),
			);
			expect(response.status).toBe(201);
			return (await response.json()).claim as { id: string };
		};
		const rejected = await file();
		const rejectionNote = "Please verify another domain";
		expect(
			(
				await app.request(
					`/admin/airside/claims/${rejected.id}/reject`,
					json(cookie, { reviewNote: rejectionNote }),
				)
			).status,
		).toBe(200);
		const approved = await file();
		expect(
			(
				await app.request(
					`/admin/airside/claims/${approved.id}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);
		const revocationNote = "Internal reason for test claim";
		vi.mocked(discordUtils.notifyAirsideFiling).mockImplementationOnce(
			async () => {
				const revoked = await app.request(
					`/admin/airside/claims/${approved.id}/revoke`,
					json(cookie, { reviewNote: revocationNote }),
				);
				expect(revoked.status).toBe(200);
			},
		);
		const saved = await app.request(
			`/airside/claims/${approved.id}/profile`,
			json(
				crew,
				{
					soc2: 1,
					auditReports: {
						soc2_type1: {
							fileName: "type-1.pdf",
							contentBase64: buildPdf([["Type I"]]).toString("base64"),
						},
					},
				},
				"PATCH",
			),
		);
		expect(saved.status).toBe(200);
		expect((await saved.json()).claim).toMatchObject({
			status: "revoked",
			reviewNote: null,
		});
		const headers = { Cookie: crew };
		const companies = await app.request("/airside/companies", { headers });
		expect(companies.status).toBe(200);
		const companyClaims = (await companies.json()).companies.find(
			(row: { id: string }) => row.id === company.id,
		).claims;
		expect(companyClaims).toEqual([
			expect.objectContaining({
				id: rejected.id,
				status: "rejected",
				reviewNote: rejectionNote,
			}),
		]);
		expect(
			await historyItems(crew, company.id, "&type=claim&status=rejected"),
		).toEqual([
			expect.objectContaining({
				id: `claim:${rejected.id}`,
				note: rejectionNote,
			}),
		]);
		expect(
			await historyItems(crew, company.id, "&type=claim_revocation"),
		).toEqual([expect.objectContaining({ status: "revoked", note: null })]);
	});

	it("serializes initial filing rejection and claim revocation listing-first", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();
		const filingId = model.pendingFiling.id;
		const running: (Response | Promise<Response>)[] = [];
		const waiting = (count: number) =>
			vi.waitUntil(
				async () => {
					const { rows } = await db.execute<{ count: number }>(
						sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
					);
					return rows[0].count >= count;
				},
				{ timeout: 5000, interval: 20 },
			);
		try {
			await db.transaction(async (tx) => {
				await tx
					.select({ id: tables.providerDraftModel.id })
					.from(tables.providerDraftModel)
					.where(eq(tables.providerDraftModel.id, model.id))
					.for("update");
				running.push(
					app.request(
						`/admin/airside/filings/${filingId}/reject`,
						json(cookie, { reviewNote: "Review decision" }),
					),
				);
				await waiting(1);
				running.push(
					app.request(
						`/admin/airside/claims/${claim.id}/revoke`,
						json(cookie, {}),
					),
				);
				await waiting(2);
				// Neither route may hold a filing lock while it waits on the listing.
				await tx
					.select({ id: tables.providerPriceFiling.id })
					.from(tables.providerPriceFiling)
					.where(eq(tables.providerPriceFiling.id, filingId))
					.for("update", { noWait: true });
			});
		} finally {
			await Promise.all(running);
		}
		expect(
			(await Promise.all(running)).map((response) => response.status),
		).toEqual([200, 200]);
		expect(
			await db.query.providerDraftModel.findFirst({
				where: { id: { eq: model.id } },
			}),
		).toMatchObject({ status: "delisted" });
		expect(
			await db.query.providerPriceFiling.findFirst({
				where: { id: { eq: filingId } },
			}),
		).toMatchObject({ status: "rejected", reviewNote: "Review decision" });
	});

	it("revokes an active carrier and tears down its routing state", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		const approved = await app.request(
			`/admin/airside/claims/${claim.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);

		// Give the carrier a live boost first (fast-path, not the filing flow).
		await setRoutingSettings(company.id, "mistral", 0.1, 0.3);
		// Carrier settings never touch routing_score_multiplier.
		expect(
			await db.query.routingScoreMultiplier.findFirst({
				where: { provider: { eq: "mistral" } },
			}),
		).toBeFalsy();

		// A live listing exists at revocation time.
		const listed = await createModel(cookie, company.id);
		expect(listed.status).toBe(201);
		const listedModel = (await listed.json()).model;
		// An earlier delisted listing has a relist request under review.
		const [awaitingRelist] = await db
			.insert(tables.providerDraftModel)
			.values({
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "mistral-small-4",
				externalId: "mistral-small-4",
				family: "mistral",
				status: "delisted",
				delistedAt: new Date(),
				delistReason: "removed",
				relistRequestedAt: new Date(),
			})
			.returning();

		const legacyRelistId = `relist:${awaitingRelist.id}:${awaitingRelist.relistRequestedAt!.getTime()}`;
		const beforeRevocation = await historyItems(
			cookie,
			company.id,
			"&type=relisting&status=pending",
		);
		expect(beforeRevocation).toContainEqual(
			expect.objectContaining({ id: legacyRelistId }),
		);
		const revoked = await app.request(
			`/admin/airside/claims/${claim.id}/revoke`,
			json(cookie, { reviewNote: "Ownership dispute" }),
		);
		expect(revoked.status).toBe(200);
		expect((await revoked.json()).claim).toMatchObject({
			status: "revoked",
			reviewNote: "Ownership dispute",
		});
		const adminQueue = await app.request(
			"/admin/airside/claims?status=revoked",
			{ headers: { Cookie: cookie } },
		);
		expect(adminQueue.status).toBe(200);
		expect((await adminQueue.json()).claims).toContainEqual(
			expect.objectContaining({
				id: claim.id,
				status: "revoked",
				reviewNote: "Ownership dispute",
			}),
		);

		expect(await historyItems(cookie, company.id, "&type=claim")).toEqual([
			expect.objectContaining({
				status: "approved",
				requestedAt: expect.any(String),
				decidedAt: expect.any(String),
			}),
		]);
		expect(
			await historyItems(cookie, company.id, "&type=claim_revocation"),
		).toEqual([
			expect.objectContaining({
				status: "revoked",
				decidedAt: expect.any(String),
				decidedBy: "LLM Gateway",
				note: null,
			}),
		]);

		// Revocation ends portal control: the listing is delisted and its
		// pending filing rejected.
		const deadModel = await db.query.providerDraftModel.findFirst({
			where: { id: { eq: listedModel.id } },
		});
		expect(deadModel!.status).toBe("delisted");
		expect(deadModel!.delistReason).toBe("claim_revoked");
		// Revocation drops relist requests that could no longer be approved.
		const droppedRequest = await db.query.providerDraftModel.findFirst({
			where: { id: { eq: awaitingRelist.id } },
		});
		expect(droppedRequest!.relistRequestedAt).toBeNull();
		expect(
			await historyItems(cookie, company.id, "&type=relisting&status=rejected"),
		).toContainEqual(
			expect.objectContaining({
				id: legacyRelistId,
				decidedAt: expect.any(String),
			}),
		);
		// Without an active claim the listing stays history.
		const relist = await app.request(
			`/airside/models/${listedModel.id}/relist`,
			json(cookie),
		);
		expect(relist.status).toBe(403);
		const deadFiling = await db.query.providerPriceFiling.findFirst({
			where: { draftModelId: { eq: listedModel.id } },
		});
		expect(deadFiling!.status).toBe("rejected");
		expect(deadFiling!.reviewNote).toBe("Carrier claim revoked");

		// Settings are gone; the provider is claimable again.
		expect(
			await db.query.providerRoutingSettings.findFirst({
				where: { providerId: { eq: "mistral" } },
			}),
		).toBeFalsy();
		const claimable = await app.request("/airside/claimable", {
			headers: { Cookie: cookie },
		});
		expect((await claimable.json()).providers[0]).toMatchObject({
			claimed: false,
		});
		// Revoking twice conflicts.
		const again = await app.request(
			`/admin/airside/claims/${claim.id}/revoke`,
			json(cookie, {}),
		);
		expect(again.status).toBe(409);
	});

	it("approves a carrier's key without taking kinds from unconverted ones", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		const company = await createCompany(cookie);
		const everyKind = ["default", "enterprise", "plans"] as const;
		type Audience = (typeof everyKind)[number][] | null;
		const approve = async (
			providerId: string,
			others: { status?: "active" | "inactive"; audience: Audience }[],
			options: {
				submitted?: Audience;
				replaced?: Audience;
				switchingOff?: string;
				/** What the save that holds the lock does to the claim or its key. */
				meanwhile?: Parameters<typeof whileSwitchingOff>[3];
			} = {},
		) => {
			await db
				.insert(tables.provider)
				.values({ id: providerId, name: "Test Carrier", description: "" });
			const row = (
				id: string,
				values: Partial<typeof tables.providerKey.$inferInsert>,
			) => ({
				id,
				provider: providerId,
				managed: true,
				...encryptProviderKeyForStorage("managed-provider-test-key", id, null),
				...values,
			});
			const pendingId = `${providerId}-pending`;
			const replacedId =
				options.replaced === undefined ? null : `${providerId}-replaced`;
			await db.insert(tables.providerKey).values([
				row(pendingId, {
					status: "inactive",
					carrierSubmitted: true,
					audience: options.submitted ?? [...everyKind],
				}),
				...others.map((values, index) => row(`${providerId}-${index}`, values)),
				...(replacedId
					? [row(replacedId, { audience: options.replaced })]
					: []),
			]);
			const [claim] = await db
				.insert(tables.providerClaim)
				.values({
					providerCompanyId: company.id,
					providerId,
					kind: "catalogue",
					status: "active",
					matchedDomain: "example.com",
					customBaseUrl: "https://carrier.example.com",
					providerKeyId: replacedId,
					pendingProviderKeyId: pendingId,
				})
				.returning();
			const send = async () =>
				await app.request(
					`/admin/airside/claims/${claim.id}/provider-key/approve`,
					json(cookie, {}),
				);
			const res = options.switchingOff
				? await whileSwitchingOff(
						providerId,
						options.switchingOff,
						send,
						options.meanwhile,
					)
				: await send();
			if (options.meanwhile) {
				return res.status;
			}
			expect(res.status).toBe(200);
			const key = await db.query.providerKey.findFirst({
				where: { id: { eq: pendingId } },
			});
			expect(key?.status).toBe("active");
			const recorded = await historyItems(
				cookie,
				company.id,
				"&type=provider_key",
			);
			expect(recorded).toContainEqual(
				expect.objectContaining({
					providerId,
					status: "approved",
					decidedBy: "LLM Gateway",
					newValue: { key: "New credential" },
				}),
			);
			expect(JSON.stringify(recorded)).not.toMatch(
				/token|ciphertext|managed-provider-test-key/,
			);
			return key?.audience;
		};
		expect(await approve("kinds-alone", [])).toEqual(everyKind);
		expect(await approve("kinds-old", [{ audience: null }])).toBeNull();
		expect(
			await approve("kinds-stray", [
				{ audience: null },
				{ audience: [...everyKind] },
			]),
		).toEqual(everyKind);
		// The key it replaces does not count, whichever rule that one followed.
		expect(await approve("kinds-replaced", [], { replaced: null })).toEqual(
			everyKind,
		);
		expect(
			await approve("kinds-replaced-list", [{ audience: null }], {
				replaced: [...everyKind],
			}),
		).toBeNull();
		// Kinds an admin picked before the approval stay.
		expect(
			await approve("kinds-picked", [{ audience: null }], {
				submitted: ["default"],
			}),
		).toEqual(["default"]);
		// Another save switches the list off, and is not committed yet.
		expect(
			await approve(
				"kinds-locked",
				[{ audience: null }, { audience: [...everyKind] }],
				{ switchingOff: "kinds-locked-1" },
			),
		).toBeNull();
		// An admin sets another key meanwhile: approving would leave that one in
		// service, unlinked and counted.
		expect(
			await approve(
				"kinds-relinked",
				[{ audience: null }, { audience: [...everyKind] }],
				{
					replaced: [...everyKind],
					switchingOff: "kinds-relinked-replaced",
					meanwhile: async (tx) =>
						await tx
							.update(tables.providerClaim)
							.set({ providerKeyId: "kinds-relinked-1" })
							.where(eq(tables.providerClaim.providerId, "kinds-relinked")),
				},
			),
		).toBe(409);
		// Or deletes the filed key: approving would put it back into service.
		expect(
			await approve("kinds-discarded", [{ audience: null }], {
				switchingOff: "kinds-discarded-0",
				meanwhile: async (tx) =>
					await tx
						.update(tables.providerKey)
						.set({ status: "deleted" })
						.where(eq(tables.providerKey.id, "kinds-discarded-pending")),
			}),
		).toBe(409);
	});

	it("preserves catalogue-owned credentials and identity after removal and revocation", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		const company = await createCompany(cookie);
		const providerId = "retired-catalogue";
		await db
			.insert(tables.provider)
			.values({ id: providerId, name: "Test Carrier", description: "" });
		await db.insert(tables.providerKey).values(
			["retired-linked", "retired-platform", "retired-carrier"].map((id) => ({
				id,
				provider: providerId,
				managed: true,
				status: "active" as const,
				carrierSubmitted: id === "retired-carrier",
				...encryptProviderKeyForStorage("managed-provider-test-key", id, null),
			})),
		);
		const [claim] = await db
			.insert(tables.providerClaim)
			.values({
				providerCompanyId: company.id,
				providerId,
				kind: "catalogue",
				status: "active",
				matchedDomain: "example.com",
				customBaseUrl: "https://carrier.example.com",
				providerKeyId: "retired-linked",
				pendingProviderKeyId: "retired-carrier",
			})
			.returning();
		await db.insert(tables.providerDraftModel).values({
			providerCompanyId: company.id,
			providerId,
			modelName: "retired-model",
			externalId: "retired-model",
			status: "active",
		});

		const res = await app.request(
			`/admin/airside/claims/${claim.id}/revoke`,
			json(cookie, {}),
		);
		expect(res.status).toBe(200);
		expect((await res.json()).claim.status).toBe("revoked");
		// Admin-added platform keys stay; the carrier's own submission goes.
		expect(
			await db.query.providerKey.findMany({
				where: { provider: { eq: providerId } },
				columns: { id: true, status: true },
				orderBy: { id: "asc" },
			}),
		).toEqual([
			{ id: "retired-carrier", status: "deleted" },
			{ id: "retired-linked", status: "active" },
			{ id: "retired-platform", status: "active" },
		]);
		expect(
			await db.query.providerClaim.findFirst({
				where: { id: { eq: claim.id } },
				columns: { providerKeyId: true, pendingProviderKeyId: true },
			}),
		).toEqual({ providerKeyId: "retired-linked", pendingProviderKeyId: null });
		expect(
			await db.query.provider.findFirst({ where: { id: { eq: providerId } } }),
		).toBeDefined();
		expect(
			await db.query.providerDraftModel.findFirst({
				where: { providerId: { eq: providerId } },
			}),
		).toMatchObject({ status: "delisted", delistReason: "claim_revoked" });
		const facts = await app.request("/internal/provider-facts");
		expect(
			(await facts.json()).providers.some(
				(p: { id: string }) => p.id === providerId,
			),
		).toBe(false);
		expect(
			await db.query.providerClaim.findFirst({
				where: { id: { eq: claim.id } },
			}),
		).toMatchObject({ providerKeyId: "retired-linked" });
	});

	it("applies fare changes on arrival for a carrier approved for it", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const [model] = await db
			.insert(tables.providerDraftModel)
			.values({
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "auto-fare-model",
				externalId: "auto-fare-model",
				status: "active",
			})
			.returning();
		await db.insert(tables.providerPriceFiling).values({
			draftModelId: model.id,
			providerCompanyId: company.id,
			kind: "initial",
			inputPrice: "1e-6",
			outputPrice: "2e-6",
			status: "approved",
		});

		const enabled = await app.request(
			`/admin/airside/claims/${claim.id}/settings`,
			json(cookie, { autoApproveFares: true }, "PATCH"),
		);
		expect(enabled.status).toBe(200);
		expect((await enabled.json()).claim.autoApproveFares).toBe(true);

		const price = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, { inputPrice: "3e-6", outputPrice: "6e-6" }),
		);
		expect(price.status).toBe(201);
		expect((await price.json()).filing).toMatchObject({
			kind: "update",
			status: "approved",
			autoApproved: true,
		});
		const mapping = await db.query.modelProviderMapping.findFirst({
			where: {
				modelId: { eq: "auto-fare-model" },
				providerId: { eq: "mistral" },
			},
		});
		expect(Number(mapping!.inputPrice)).toBeCloseTo(3e-6, 12);
		expect(Number(mapping!.outputPrice)).toBeCloseTo(6e-6, 12);

		const fare = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.1,
					marginPercent: 0.3,
				},
				"PUT",
			),
		);
		expect(fare.status).toBe(201);
		expect((await fare.json()).filing).toMatchObject({
			status: "approved",
			autoApproved: true,
		});
		const live = await db.query.providerRoutingSettings.findFirst({
			where: { providerId: { eq: "mistral" } },
		});
		expect(Number(live!.discountPercent)).toBeCloseTo(0.1);
		expect(Number(live!.marginPercent)).toBeCloseTo(0.3);

		expect(await historyItems(cookie, company.id, "&type=price")).toEqual([
			expect.objectContaining({
				status: "approved",
				decisionMode: "automatic",
				decidedAt: expect.any(String),
				oldValue: expect.objectContaining({ inputPrice: "1e-6" }),
				newValue: expect.objectContaining({ inputPrice: "3e-6" }),
			}),
		]);
		expect(await historyItems(cookie, company.id, "&type=landing_fee")).toEqual(
			[
				expect.objectContaining({
					status: "approved",
					decisionMode: "automatic",
					decidedAt: expect.any(String),
					oldValue: { landingFee: "0.2", trafficDiscount: "0" },
				}),
			],
		);
		expect(
			await historyItems(cookie, company.id, "&type=carrier_settings"),
		).toEqual([
			expect.objectContaining({
				status: "approved",
				requestedBy: "LLM Gateway",
				oldValue: { automaticFareApproval: false },
				newValue: { automaticFareApproval: true },
			}),
		]);

		// Nothing was left for the review queue, and the history marks both.
		const queue = await app.request("/admin/airside/filings?status=pending", {
			headers: { Cookie: cookie },
		});
		const queueBody = await queue.json();
		expect(queueBody.filings).toHaveLength(0);
		expect(queueBody.routingPendingCount).toBe(0);

		// A fare change still awaiting review blocks an automatic one.
		await db.insert(tables.providerRoutingFiling).values({
			providerCompanyId: company.id,
			providerId: "mistral",
			discountPercent: "0.2",
			marginPercent: "0.3",
		});
		const blocked = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.3,
					marginPercent: 0.3,
				},
				"PUT",
			),
		);
		expect(blocked.status).toBe(409);

		// A new listing still goes through review.
		const [draft] = await db
			.insert(tables.providerDraftModel)
			.values({
				providerCompanyId: company.id,
				providerId: "mistral",
				modelName: "auto-fare-draft",
				externalId: "auto-fare-draft",
			})
			.returning();
		const initial = await app.request(
			`/airside/models/${draft.id}/price-filings`,
			json(cookie, { inputPrice: "3e-6", outputPrice: "6e-6" }),
		);
		expect((await initial.json()).filing).toMatchObject({
			kind: "initial",
			status: "pending",
			autoApproved: false,
		});
	});

	it("pins a model override even when it matches the carrier default", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const modelId = "pinned-fare-model";
		await db.insert(tables.providerDraftModel).values({
			providerCompanyId: company.id,
			providerId: "mistral",
			modelName: modelId,
			externalId: modelId,
			status: "active",
		});
		const setFare = (marginPercent: number, modelId?: string) =>
			app.request(
				"/admin/airside/routing-settings/mistral",
				json(cookie, { modelId, marginPercent, discountPercent: 0.1 }, "PUT"),
			);
		expect((await setFare(0.25)).status).toBe(200);
		expect((await setFare(0.25, modelId)).status).toBe(200);
		expect((await setFare(0.4)).status).toBe(200);
		const response = await app.request(
			`/airside/routing-settings?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect(response.status).toBe(200);
		const { settings } = await response.json();
		expect(settings[0]).toMatchObject({
			marginPercent: 0.4,
			modelOverrides: [
				expect.objectContaining({
					modelId,
					overridden: true,
					marginPercent: 0.25,
					discountPercent: 0.1,
				}),
			],
		});
	});

	it("records a discount-only request and does not record an identical admin fare twice", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const file = (discountPercent: number) =>
			app.request(
				"/airside/routing-settings/mistral",
				json(
					cookie,
					{
						providerCompanyId: company.id,
						discountPercent,
						marginPercent: 0.2,
					},
					"PUT",
				),
			);
		expect((await file(0.1)).status).toBe(201);
		expect(
			await historyItems(
				cookie,
				company.id,
				"&type=landing_fee&status=pending",
			),
		).toEqual([
			expect.objectContaining({
				oldValue: { landingFee: "0.2", trafficDiscount: "0" },
				newValue: {
					landingFee: "0.2",
					trafficDiscount: "0.1",
					clearsOverride: false,
				},
			}),
		]);
		const adminSet = () =>
			app.request(
				"/admin/airside/routing-settings/mistral",
				json(cookie, { discountPercent: 0.05, marginPercent: 0.2 }, "PUT"),
			);
		expect((await adminSet()).status).toBe(200);
		expect((await file(0.15)).status).toBe(201);
		expect((await adminSet()).status).toBe(200);
		expect(
			await historyItems(
				cookie,
				company.id,
				"&type=landing_fee&status=approved",
			),
		).toHaveLength(1);
		expect(
			await historyItems(
				cookie,
				company.id,
				"&type=landing_fee&status=pending",
			),
		).toEqual([]);
		expect(
			await historyItems(
				cookie,
				company.id,
				"&type=landing_fee&status=rejected",
			),
		).toHaveLength(2);
	});

	it("runs fare changes through the admin approval queue", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const defaults = await app.request(
			`/airside/routing-settings?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		const defaultsBody = await defaults.json();
		expect(defaultsBody.baselineMargin).toBe(0.2);
		expect(defaultsBody.settings[0]).toMatchObject({
			providerId: "mistral",
			marginPercent: 0.2,
			discountPercent: 0,
			routingAdjustment: 0,
			pendingFiling: null,
		});

		// Accepting a larger gateway margin + a discount → negative adjustment
		// (routing boost), but only as a pending filing.
		const filed = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.1,
					marginPercent: 0.3,
				},
				"PUT",
			),
		);
		expect(filed.status).toBe(201);
		const { filing } = await filed.json();
		expect(filing.status).toBe("pending");
		expect(filing.routingAdjustment).toBeCloseTo(-0.19);

		expect(
			await historyItems(
				cookie,
				company.id,
				"&type=landing_fee&status=pending",
			),
		).toEqual([
			expect.objectContaining({
				status: "pending",
				requestedAt: expect.any(String),
				decidedAt: null,
				oldValue: { landingFee: "0.2", trafficDiscount: "0" },
			}),
		]);

		// Nothing is live yet, and the portal shows the pending filing.
		expect(
			await db.query.providerRoutingSettings.findFirst({
				where: { providerId: { eq: "mistral" } },
			}),
		).toBeFalsy();
		const whilePending = await app.request(
			`/airside/routing-settings?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect((await whilePending.json()).settings[0]).toMatchObject({
			marginPercent: 0.2,
			pendingFiling: expect.objectContaining({ id: filing.id }),
		});

		// One fare change in flight per provider.
		const doubled = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.2,
					marginPercent: 0.3,
				},
				"PUT",
			),
		);
		expect(doubled.status).toBe(409);

		// The admin queue lists it with the live values alongside.
		const queue = await app.request("/admin/airside/filings?status=pending", {
			headers: { Cookie: cookie },
		});
		const queueBody = await queue.json();
		expect(queueBody.routingPendingCount).toBe(1);
		expect(queueBody.routingFilings[0]).toMatchObject({
			id: filing.id,
			providerId: "mistral",
			currentDiscountPercent: 0,
			currentMarginPercent: 0.2,
		});

		// Approval applies the values to the live routing settings.
		const approved = await app.request(
			`/admin/airside/routing-filings/${filing.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		const stored = await db.query.providerRoutingSettings.findFirst({
			where: { providerId: { eq: "mistral" } },
		});
		expect(Number(stored!.marginPercent)).toBeCloseTo(0.3);
		expect(Number(stored!.discountPercent)).toBeCloseTo(0.1);
		// The adjustment lives only in provider_routing_settings — no
		// routing_score_multiplier row is mirrored in.
		expect(
			await db.query.routingScoreMultiplier.findFirst({
				where: { provider: { eq: "mistral" } },
			}),
		).toBeFalsy();
		// Re-review conflicts.
		expect(
			(
				await app.request(
					`/admin/airside/routing-filings/${filing.id}/approve`,
					json(cookie),
				)
			).status,
		).toBe(409);

		expect(
			await historyItems(
				cookie,
				company.id,
				"&type=landing_fee&status=approved",
			),
		).toEqual([
			expect.objectContaining({
				requestedAt: expect.any(String),
				decidedAt: expect.any(String),
				status: "approved",
				decisionMode: "manual",
				decidedBy: "LLM Gateway",
			}),
		]);

		// Filing the live values again is a no-op request.
		const noop = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.1,
					marginPercent: 0.3,
				},
				"PUT",
			),
		);
		expect(noop.status).toBe(400);

		// A rejected filing leaves the live settings untouched.
		const secondFiled = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					discountPercent: 0.3,
					marginPercent: 0.4,
				},
				"PUT",
			),
		);
		expect(secondFiled.status).toBe(201);
		const secondFiling = (await secondFiled.json()).filing;
		const rejected = await app.request(
			`/admin/airside/routing-filings/${secondFiling.id}/reject`,
			json(cookie, { reviewNote: "Too aggressive" }),
		);
		expect(rejected.status).toBe(200);
		const afterReject = await db.query.providerRoutingSettings.findFirst({
			where: { providerId: { eq: "mistral" } },
		});
		expect(Number(afterReject!.marginPercent)).toBeCloseTo(0.3);

		// Staff authors stay hidden even after removal from the admin allowlist.
		delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		const history = await app.request(
			`/airside/filings?providerCompanyId=${company.id}&type=landing_fee`,
			{ headers: { Cookie: cookie } },
		);
		const { items } = await history.json();
		expect(items).toHaveLength(2);
		expect(items[0]).toMatchObject({
			id: `fare:${secondFiling.id}`,
			type: "landing_fee",
			requestedBy: "LLM Gateway",
			oldValue: { landingFee: "0.3", trafficDiscount: "0.1" },
			newValue: {
				landingFee: "0.4",
				trafficDiscount: "0.3",
				clearsOverride: false,
			},
			decidedBy: "LLM Gateway",
			status: "rejected",
			note: "Too aggressive",
		});

		// Out-of-bounds margins are rejected outright.
		const fileMargin = async (marginPercent: number) =>
			await app.request(
				"/airside/routing-settings/mistral",
				json(
					cookie,
					{ providerCompanyId: company.id, discountPercent: 0, marginPercent },
					"PUT",
				),
			);
		expect((await fileMargin(0.04)).status).toBe(400);
		expect((await fileMargin(0.91)).status).toBe(400);

		const highest = await fileMargin(0.9);
		expect(highest.status).toBe(201);
		expect((await highest.json()).filing).toMatchObject({
			marginPercent: 0.9,
			routingAdjustment: -0.7,
		});
	});

	it("publishes only approved Airside discounts across catalogue and detail feeds", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		expect(
			(
				await app.request(
					`/admin/airside/claims/${claim.id}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);
		const modelId = "airside-discount-model";
		const created = await createModel(cookie, company.id, {
			modelName: modelId,
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(
			(
				await app.request(
					`/admin/airside/filings/${model.pendingFiling.id}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);

		async function expectDiscount(expected: number) {
			const catalogueResponse = await app.request("/internal/models");
			expect(catalogueResponse.status).toBe(200);
			const catalogue = (await catalogueResponse.json()).models.find(
				(entry: { id: string }) => entry.id === modelId,
			);
			expect(Number(catalogue.mappings[0].discount)).toBeCloseTo(expected);
			const detailsResponse = await app.request(
				`/public/discounts/model/${modelId}`,
			);
			expect(detailsResponse.status).toBe(200);
			const { discounts } = await detailsResponse.json();
			if (expected === 0) {
				expect(discounts).toEqual([]);
			} else {
				expect(discounts).toHaveLength(1);
				expect(discounts[0]).toMatchObject({
					provider: "mistral",
					model: modelId,
				});
				expect(Number(discounts[0].discountPercent)).toBeCloseTo(expected);
			}
			expect(
				Number((await getEffectiveDiscount(null, "mistral", modelId)).discount),
			).toBeCloseTo(expected);
		}

		async function fileDiscount(discountPercent: number, override?: string) {
			const response = await app.request(
				"/airside/routing-settings/mistral",
				json(
					cookie,
					{
						providerCompanyId: company.id,
						modelId: override,
						discountPercent,
						marginPercent: 0.2,
					},
					"PUT",
				),
			);
			expect(response.status).toBe(201);
			return (await response.json()).filing.id as string;
		}

		await expectDiscount(0);
		const carrierFiling = await fileDiscount(0.2);
		await expectDiscount(0);
		expect(
			(
				await app.request(
					`/admin/airside/routing-filings/${carrierFiling}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);
		await expectDiscount(0.2);
		const override = await fileDiscount(0.3, modelId);
		await expectDiscount(0.2);
		expect(
			(
				await app.request(
					`/admin/airside/routing-filings/${override}/reject`,
					json(cookie, {}),
				)
			).status,
		).toBe(200);
		await expectDiscount(0.2);
		const zero = await fileDiscount(0, modelId);
		expect(
			(
				await app.request(
					`/admin/airside/routing-filings/${zero}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);
		await expectDiscount(0);
		const restored = await fileDiscount(0.3, modelId);
		expect(
			(
				await app.request(
					`/admin/airside/routing-filings/${restored}/approve`,
					json(cookie),
				)
			).status,
		).toBe(200);
		await expectDiscount(0.3);
		expect(
			(
				await app.request(
					`/admin/airside/claims/${claim.id}/revoke`,
					json(cookie, {}),
				)
			).status,
		).toBe(200);
		const catalogue = await app.request("/internal/models");
		expect(catalogue.status).toBe(200);
		expect(
			(await catalogue.json()).models.some(
				(entry: { id: string }) => entry.id === modelId,
			),
		).toBe(false);
		const details = await app.request(`/public/discounts/model/${modelId}`);
		expect((await details.json()).discounts).toEqual([]);
		expect(
			Number((await getEffectiveDiscount(null, "mistral", modelId)).discount),
		).toBe(0);
	});

	it("applies an approved fare override to one model", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		await setRoutingSettings(company.id, "mistral", 0, 0.2);

		const created = await createModel(cookie, company.id, {
			modelName: "mistral-model-fare",
			displayName: "Mistral Model Fare",
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		const modelApproved = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(modelApproved.status).toBe(200);

		const initial = await app.request(
			`/airside/routing-settings?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		const initialSettings = (await initial.json()).settings[0];
		expect(initialSettings).toMatchObject({
			discountPercent: 0,
			marginPercent: 0.2,
		});
		expect(initialSettings.modelOverrides).toEqual([
			expect.objectContaining({
				modelId: "mistral-model-fare",
				discountPercent: 0,
				marginPercent: 0.2,
				overridden: false,
			}),
		]);

		const filed = await app.request(
			"/airside/routing-settings/mistral",
			json(
				cookie,
				{
					providerCompanyId: company.id,
					modelId: "mistral-model-fare",
					discountPercent: 0.1,
					marginPercent: 0.15,
				},
				"PUT",
			),
		);
		expect(filed.status).toBe(201);
		const filing = (await filed.json()).filing;
		expect(filing).toMatchObject({
			modelId: "mistral-model-fare",
			routingAdjustment: expect.closeTo(-0.055),
		});

		const whilePending = await app.request(
			`/airside/routing-settings?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		const pendingSettings = (await whilePending.json()).settings[0];
		expect(pendingSettings).toMatchObject({
			discountPercent: 0,
			marginPercent: 0.2,
		});
		expect(pendingSettings.modelOverrides[0]).toMatchObject({
			overridden: false,
			discountPercent: 0,
			marginPercent: 0.2,
			pendingFiling: expect.objectContaining({ id: filing.id }),
		});

		const queue = await app.request("/admin/airside/filings?status=pending", {
			headers: { Cookie: cookie },
		});
		expect((await queue.json()).routingFilings[0]).toMatchObject({
			id: filing.id,
			modelId: "mistral-model-fare",
			currentDiscountPercent: 0,
			currentMarginPercent: 0.2,
		});

		const approved = await app.request(
			`/admin/airside/routing-filings/${filing.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		const stored = await db.query.providerRoutingSettings.findFirst({
			where: {
				providerId: { eq: "mistral" },
				modelId: { eq: "mistral-model-fare" },
			},
		});
		expect(Number(stored?.discountPercent)).toBeCloseTo(0.1);
		expect(Number(stored?.marginPercent)).toBeCloseTo(0.15);

		const final = await app.request(
			`/airside/routing-settings?providerCompanyId=${company.id}`,
			{ headers: { Cookie: cookie } },
		);
		const finalSettings = (await final.json()).settings[0];
		expect(finalSettings).toMatchObject({
			discountPercent: 0,
			marginPercent: 0.2,
		});
		expect(finalSettings.modelOverrides[0]).toMatchObject({
			overridden: true,
			discountPercent: 0.1,
			marginPercent: 0.15,
			routingAdjustment: expect.closeTo(-0.055),
		});
	});

	it("lists every carrier's settings and accrued margin for admins", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		await setRoutingSettings(company.id, "mistral", 0.1, 0.3);

		// Accrued margin comes from the daily global rollups: one day inside the
		// 30-day window, one outside.
		const now = Date.now();
		const dayMs = 24 * 60 * 60 * 1000;
		await db.insert(tables.globalModelStats).values([
			{
				dayTimestamp: new Date(now - 2 * dayMs), // eslint-disable-line no-mixed-operators
				usedModel: "mistral-medium-4",
				usedProvider: "mistral",
				usedMode: "credits",
				orgKind: "default",
				requestCount: 10,
				cost: 20,
				providerMarginAmount: 5,
			},
			{
				dayTimestamp: new Date(now - 2 * dayMs), // eslint-disable-line no-mixed-operators
				usedModel: "mistral-medium-4",
				usedProvider: "mistral",
				usedMode: "api-keys",
				orgKind: "default",
				requestCount: 10,
				cost: 20,
				// Historical BYOK rows may contain margin from the old aggregation
				// formula; admin totals must exclude them defensively.
				providerMarginAmount: 99,
			},
			{
				dayTimestamp: new Date(now - 60 * dayMs), // eslint-disable-line no-mixed-operators
				usedModel: "mistral-medium-4",
				usedProvider: "mistral",
				usedMode: "credits",
				orgKind: "default",
				requestCount: 10,
				cost: 30,
				providerMarginAmount: 7,
			},
		]);

		try {
			const res = await app.request("/admin/airside/routing-settings", {
				headers: { Cookie: cookie },
			});
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.providers).toHaveLength(1);
			expect(body.providers[0]).toMatchObject({
				providerId: "mistral",
				company: expect.objectContaining({ name: "Mistral Ops" }),
			});
			expect(body.providers[0].discountPercent).toBeCloseTo(0.1);
			expect(body.providers[0].marginPercent).toBeCloseTo(0.3);
			expect(body.providers[0].routingAdjustment).toBeCloseTo(-0.19);
			expect(body.providers[0].marginAmount30d).toBeCloseTo(5);
			expect(body.providers[0].marginAmountTotal).toBeCloseTo(12);
			// Traffic defaults to a 7-day, UTC-day grid.
			expect(body).toMatchObject({ window: "7d", bucket: "day" });
			expect(body.providers[0].series).toHaveLength(7);
		} finally {
			// deleteAll() does not cover the global stats tables.
			await db
				.delete(tables.globalModelStats)
				.where(eq(tables.globalModelStats.usedProvider, "mistral"));
		}
	});

	it("reports carrier status, mapping counts, and routed traffic per window", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		await setRoutingSettings(company.id, "mistral", 0.1, 0.3);

		const modelId = "carrier-traffic-model";
		const retiredModelId = "carrier-traffic-retired-model";
		const rootId = "carrier-traffic-root";
		const regionalId = "carrier-traffic-region";
		const retiredId = "carrier-traffic-retired";
		const providerExisted = Boolean(
			await db.query.provider.findFirst({ where: { id: { eq: "mistral" } } }),
		);
		if (!providerExisted) {
			await db
				.insert(tables.provider)
				.values({ id: "mistral", name: "Mistral", description: "test" });
		}
		await db.insert(tables.model).values([
			{ id: modelId, name: "Carrier traffic model", family: "test" },
			{ id: retiredModelId, name: "Carrier traffic retired", family: "test" },
		]);
		await db.insert(tables.modelProviderMapping).values([
			{
				id: rootId,
				modelId,
				providerId: "mistral",
				externalId: modelId,
				source: "airside",
			},
			{
				id: regionalId,
				modelId,
				providerId: "mistral",
				externalId: modelId,
				source: "airside",
				region: "eu",
			},
			{
				id: retiredId,
				modelId: retiredModelId,
				providerId: "mistral",
				externalId: retiredModelId,
				source: "airside",
				status: "inactive",
			},
		]);

		const hourMs = 60 * 60 * 1000;
		const recentHour = new Date(
			Math.floor(Date.now() / hourMs) * hourMs - 2 * hourMs, // eslint-disable-line no-mixed-operators
		);
		const olderHour = new Date(recentHour.getTime() - 3 * 24 * hourMs); // eslint-disable-line no-mixed-operators
		const historyIds = ["ct-recent", "ct-recent-region", "ct-older"];
		await db.insert(tables.modelProviderMappingHistoryHourly).values([
			{
				id: historyIds[0],
				modelId,
				providerId: "mistral",
				modelProviderMappingId: rootId,
				hourTimestamp: recentHour,
				logsCount: 10,
				errorsCount: 3,
				clientErrorsCount: 1,
				upstreamErrorsCount: 2,
				totalCost: 4,
			},
			// Regional rows are already merged into the root row.
			{
				id: historyIds[1],
				modelId,
				providerId: "mistral",
				modelProviderMappingId: regionalId,
				hourTimestamp: recentHour,
				logsCount: 10,
				totalCost: 4,
			},
			{
				id: historyIds[2],
				modelId,
				providerId: "mistral",
				modelProviderMappingId: rootId,
				hourTimestamp: olderHour,
				logsCount: 5,
				totalCost: 6,
			},
		]);

		try {
			const [{ catalogueActive }] = await db
				.select({ catalogueActive: sql<number>`count(*)::int` })
				.from(tables.modelProviderMapping)
				.where(
					sql`${tables.modelProviderMapping.providerId} = 'mistral' and ${tables.modelProviderMapping.status} = 'active' and ${tables.modelProviderMapping.region} is null`,
				);

			const day = await app.request(
				"/admin/airside/routing-settings?window=24h",
				{ headers: { Cookie: cookie } },
			);
			expect(day.status).toBe(200);
			const dayBody = await day.json();
			expect(dayBody).toMatchObject({ window: "24h", bucket: "hour" });
			const dayCarrier = dayBody.providers[0];
			expect(dayCarrier).toMatchObject({
				status: "active",
				airsideMappingCount: 1,
				activeMappingCount: catalogueActive,
				requestCount: 10,
				clientErrorCount: 1,
				gatewayErrorCount: 0,
				upstreamErrorCount: 2,
			});
			expect(dayCarrier.routedCost).toBeCloseTo(4);
			expect(dayCarrier.series).toHaveLength(24);
			expect(
				dayCarrier.series.filter((point: { cost: number }) => point.cost > 0),
			).toEqual([
				expect.objectContaining({ date: recentHour.toISOString(), cost: 4 }),
			]);

			const week = await app.request(
				"/admin/airside/routing-settings?window=7d",
				{ headers: { Cookie: cookie } },
			);
			const weekCarrier = (await week.json()).providers[0];
			expect(weekCarrier.routedCost).toBeCloseTo(10);
			expect(weekCarrier.requestCount).toBe(15);
			expect(weekCarrier.series).toHaveLength(7);

			const month = await app.request(
				"/admin/airside/routing-settings?window=30d",
				{ headers: { Cookie: cookie } },
			);
			expect((await month.json()).providers[0].series).toHaveLength(30);
		} finally {
			await db
				.delete(tables.modelProviderMappingHistoryHourly)
				.where(
					inArray(tables.modelProviderMappingHistoryHourly.id, historyIds),
				);
			await db
				.delete(tables.model)
				.where(inArray(tables.model.id, [modelId, retiredModelId]));
			if (!providerExisted) {
				await db
					.delete(tables.provider)
					.where(eq(tables.provider.id, "mistral"));
			}
		}
	});

	it("reports who added the key serving a carrier", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		await setRoutingSettings(company.id, "mistral", 0.1, 0.3);

		const keySource = async () => {
			const res = await app.request("/admin/airside/routing-settings", {
				headers: { Cookie: cookie },
			});
			expect(res.status).toBe(200);
			return (await res.json()).providers[0].keySource;
		};

		const key = (
			id: string,
			carrierSubmitted: boolean,
			sortOrder: number,
			status: "active" | "inactive" = "active",
		) => ({
			id,
			provider: "mistral",
			...encryptProviderKeyForStorage("key-source-test", id, null),
			managed: true,
			carrierSubmitted,
			sortOrder,
			status,
		});
		// The inactive key sorts first but serves nothing.
		await db
			.insert(tables.providerKey)
			.values([
				key("key-source-inactive", false, 0, "inactive"),
				key("key-source-carrier", true, 1),
				key("key-source-admin", false, 2),
			]);
		expect(await keySource()).toBe("carrier");

		await db
			.update(tables.providerKey)
			.set({ sortOrder: 3 })
			.where(eq(tables.providerKey.id, "key-source-carrier"));
		expect(await keySource()).toBe("admin");
	});

	it("stores a model's selected upstream API format", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const res = await createModel(cookie, company.id, {
			modelName: "responses-only-model",
			apiFormat: "openai-responses",
		});
		expect(res.status).toBe(201);
		const { model } = await res.json();
		expect(model.apiFormat).toBe("openai-responses");
		const stored = await db.query.providerDraftModel.findFirst({
			where: { id: { eq: model.id } },
		});
		expect(stored?.apiFormat).toBe("openai-responses");
	});

	it("lists a decision model for /v1/decisions and keeps it decisions-only", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const decisionListing = {
			modelName: "mistral-decide-1",
			decisions: true,
			streaming: false,
			tools: false,
			vision: true,
			contextSize: 8000,
		};

		// Preflight probes only what a decision model can claim.
		const queued = await app.request(
			"/airside/model-verifications",
			json(cookie, {
				providerCompanyId: company.id,
				providerId: "mistral",
				...decisionListing,
				pricing: { inputPrice: "0", outputPrice: "0", requestPrice: "0.001" },
				tools: true,
				reasoning: true,
			}),
		);
		expect(queued.status).toBe(202);
		const { verification } = await queued.json();
		expect(
			verification.checks.map((check: { id: string }) => check.id),
		).toEqual(["basic", "vision", "post_quantum_tls"]);
		const stored = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: verification.id } },
		});
		expect(stored?.target).toMatchObject({
			decisions: true,
			vision: true,
			tools: false,
			reasoning: false,
			streaming: false,
		});

		// Decisions bill input tokens only.
		const priced = await createModel(cookie, company.id, {
			...decisionListing,
			pricing: { inputPrice: "8e-8", outputPrice: "1e-6" },
		});
		expect(priced.status).toBe(400);
		expect((await priced.json()).message).toContain("output price of 0");

		const created = await createModel(cookie, company.id, {
			...decisionListing,
			pricing: { inputPrice: "8e-8", outputPrice: "0" },
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model).toMatchObject({
			decisions: true,
			streaming: false,
			tools: false,
			vision: true,
		});

		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		const mapping = await db.query.modelProviderMapping.findFirst({
			where: { modelId: { eq: "mistral-decide-1" } },
		});
		expect(mapping).toMatchObject({
			decisions: true,
			source: "airside",
			status: "active",
		});
		const catalogueModel = await db.query.model.findFirst({
			where: { id: { eq: "mistral-decide-1" } },
		});
		expect(catalogueModel?.output).toEqual(["decision"]);

		// A decision listing cannot pick up chat capabilities.
		const edited = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { tools: true }, "PATCH"),
		);
		expect(edited.status).toBe(400);
		expect((await edited.json()).message).toContain("tools");

		// Or file cached or output fares.
		const refiled = await app.request(
			`/airside/models/${model.id}/price-filings`,
			json(cookie, {
				inputPrice: "9e-8",
				outputPrice: "0",
				cachedInputPrice: "1e-8",
			}),
		);
		expect(refiled.status).toBe(400);

		// A catalogue chat model cannot be listed as a decision model.
		const chatModel = (catalogueModels as ModelDefinition[]).find(
			(entry) =>
				!entry.output?.includes("decision") &&
				!entry.providers.some((mapping) => mapping.providerId === "mistral"),
		)!;
		const shadow = await createModel(cookie, company.id, {
			...decisionListing,
			modelName: chatModel.id,
			pricing: { inputPrice: "8e-8", outputPrice: "0" },
		});
		expect(shadow.status).toBe(409);
		expect((await shadow.json()).message).toContain("a chat model");
	});

	it("relists only one kind when opposite-kind relists race", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const listings = [
			{ suffix: "chat", decisions: false },
			{ suffix: "decide", decisions: true },
		];
		for (const { suffix, decisions } of listings) {
			await db.insert(tables.providerCompany).values({
				id: `race-company-${suffix}`,
				name: `Race ${suffix}`,
			});
			await db.insert(tables.providerClaim).values({
				id: `race-claim-${suffix}`,
				providerCompanyId: `race-company-${suffix}`,
				providerId: `race-${suffix}`,
				kind: "custom",
				matchedDomain: `race-${suffix}.ai`,
				customName: `Race ${suffix}`,
				customBaseUrl: `https://api.race-${suffix}.ai`,
				status: "active",
			});
			await db.insert(tables.providerDraftModel).values({
				id: `race-model-${suffix}`,
				providerCompanyId: `race-company-${suffix}`,
				providerId: `race-${suffix}`,
				modelName: "race-contested-1",
				externalId: "race-contested-1",
				family: "race",
				decisions,
				streaming: !decisions,
				status: "delisted",
				delistedAt: new Date(),
				delistReason: "removed",
				relistRequestedAt: new Date(),
			});
			await db.insert(tables.providerPriceFiling).values({
				draftModelId: `race-model-${suffix}`,
				providerCompanyId: `race-company-${suffix}`,
				kind: "initial",
				inputPrice: "1e-7",
				outputPrice: decisions ? "0" : "2e-7",
				status: "approved",
			});
		}

		const results = await Promise.all(
			listings.map(({ suffix }) =>
				app.request(
					`/admin/airside/listings/race-model-${suffix}/relist/approve`,
					json(cookie),
				),
			),
		);
		expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
		const live = await db.query.providerDraftModel.findMany({
			where: {
				modelName: { eq: "race-contested-1" },
				status: { eq: "active" },
			},
		});
		expect(live).toHaveLength(1);
		const model = await db.query.model.findFirst({
			where: { id: { eq: "race-contested-1" } },
		});
		expect(model?.output).toEqual(live[0].decisions ? ["decision"] : ["text"]);
	});

	it("stores reasoning efforts and audio on a listing", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const res = await createModel(cookie, company.id, {
			modelName: "mistral-reasoner-x",
			reasoning: true,
			audio: true,
			reasoningEfforts: ["low", "medium", "high"],
		});
		expect(res.status).toBe(201);
		const { model } = await res.json();
		expect(model.audio).toBe(true);
		expect(model.reasoningEfforts).toEqual(["low", "medium", "high"]);

		// Edits to the efforts persist.
		await passPreflight(model.id);
		const patch = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { reasoningEfforts: ["medium", "max"] }, "PATCH"),
		);
		expect(patch.status).toBe(200);
		expect((await patch.json()).model.reasoningEfforts).toEqual([
			"medium",
			"max",
		]);
		const stored = await db.query.providerDraftModel.findFirst({
			where: { id: { eq: model.id } },
		});
		expect(stored?.reasoningEfforts).toEqual(["medium", "max"]);

		// Materialization carries the efforts onto the catalogue mapping.
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		const approve = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(approve.status).toBe(200);
		const mapping = await db.query.modelProviderMapping.findFirst({
			where: { modelId: { eq: "mistral-reasoner-x" } },
		});
		// The patched efforts (not the original ones) are what materialize.
		expect(mapping?.reasoningEfforts).toEqual(["medium", "max"]);
		expect(
			await historyItems(cookie, company.id, "&type=listing"),
		).toContainEqual(
			expect.objectContaining({
				status: "approved",
				newValue: expect.objectContaining({
					reasoningEfforts: ["medium", "max"],
				}),
			}),
		);
	});

	it("uses the catalogue brand name in carrier and admin history", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const filed = await app.request(
			`/airside/claims/${claim.id}`,
			json(cookie, { name: "Carrier proposal" }, "PATCH"),
		);
		expect(filed.status).toBe(200);
		expect(
			await historyItems(cookie, company.id, "&type=branding&status=pending"),
		).toEqual([
			expect.objectContaining({
				oldValue: { name: "Mistral AI" },
				newValue: { name: "Carrier proposal" },
			}),
		]);
		const rename = (name: string) =>
			app.request(
				`/admin/airside/claims/${claim.id}/settings`,
				json(cookie, { name }, "PATCH"),
			);
		expect((await rename("First rename")).status).toBe(200);
		expect((await rename("Second rename")).status).toBe(200);
		expect(
			await historyItems(cookie, company.id, "&type=branding&status=approved"),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					oldValue: { name: "Mistral AI" },
					newValue: { name: "First rename" },
				}),
				expect.objectContaining({
					oldValue: { name: "First rename" },
					newValue: { name: "Second rename" },
				}),
			]),
		);
	});

	it.each([false, true])(
		"closes an erased branding outcome even when the live values match: %s",
		async (sameValues) => {
			await setUserEmail("ops@mistral.ai");
			const company = await createCompany(cookie);
			const claim = await claimProvider(cookie, company.id);
			await activateClaim();
			const file = (name: string) =>
				app.request(
					`/airside/claims/${claim.id}`,
					json(cookie, { name }, "PATCH"),
				);
			expect((await file("Tracked name")).status).toBe(200);
			const [tracked] = await historyItems(
				cookie,
				company.id,
				"&type=branding&status=pending",
			);
			const claims = tables.providerClaim;
			const oldApprove = (name: string) =>
				db
					.update(claims)
					.set({ customName: name, pendingBranding: null })
					.where(eq(claims.id, claim.id));
			if (sameValues) {
				await db
					.update(claims)
					.set({ pendingBranding: null })
					.where(eq(claims.id, claim.id));
			} else {
				await oldApprove("Tracked name");
			}
			const laterName = sameValues ? "Tracked name" : "Later legacy name";
			await db
				.update(claims)
				.set({ pendingBranding: { name: laterName } })
				.where(eq(claims.id, claim.id));
			await oldApprove(laterName);
			const closed = expect.objectContaining({
				id: tracked.id,
				status: "closed",
				decidedAt: null,
				decidedBy: null,
				note: null,
			});
			expect(await historyItems(cookie, company.id, "&type=branding")).toEqual([
				closed,
			]);
			expect((await file("Forward rollout name")).status).toBe(200);
			expect(
				await historyItems(cookie, company.id, "&type=branding&status=closed"),
			).toEqual([closed]);
		},
	);

	it("closes an unverified old branding approval before a new request", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const file = (name: string) =>
			app.request(
				`/airside/claims/${claim.id}`,
				json(cookie, { name }, "PATCH"),
			);
		expect((await file("Initial request")).status).toBe(200);
		const [pending] = await historyItems(
			cookie,
			company.id,
			"&type=branding&status=pending",
		);
		expect((await file("Initial request")).status).toBe(200);
		expect(await historyItems(cookie, company.id, "&type=branding")).toEqual([
			expect.objectContaining({ id: pending.id, status: "pending" }),
		]);
		// The previous release applies branding to the claim but has no history writer.
		await db
			.update(tables.providerClaim)
			.set({ customName: "Initial request", pendingBranding: null })
			.where(eq(tables.providerClaim.id, claim.id));
		expect(
			await historyItems(cookie, company.id, "&type=branding&status=pending"),
		).toEqual([]);
		expect(
			await historyItems(cookie, company.id, "&type=branding&status=closed"),
		).toEqual([
			expect.objectContaining({
				id: pending.id,
				decidedAt: null,
				decidedBy: null,
			}),
		]);
		const renamed = await app.request(
			`/admin/airside/claims/${claim.id}/settings`,
			json(cookie, { name: "Admin rename" }, "PATCH"),
		);
		expect(renamed.status).toBe(200);
		expect(
			await historyItems(cookie, company.id, "&type=branding&status=closed"),
		).toContainEqual(
			expect.objectContaining({
				id: pending.id,
				decidedAt: null,
				newValue: { name: "Initial request" },
			}),
		);
		expect((await file("Second request")).status).toBe(200);
		expect(
			await historyItems(cookie, company.id, "&type=branding&status=pending"),
		).toEqual([
			expect.objectContaining({
				oldValue: { name: "Admin rename" },
				newValue: { name: "Second request" },
			}),
		]);
		const second = (
			await historyItems(cookie, company.id, "&type=branding&status=pending")
		)[0];
		// The previous release can replace a pending proposal without telling us its disposition.
		await db
			.update(tables.providerClaim)
			.set({ pendingBranding: { name: "Proposal from the previous release" } })
			.where(eq(tables.providerClaim.id, claim.id));
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		const approval = await app.request(
			`/admin/airside/claims/${claim.id}/branding/approve`,
			json(cookie),
		);
		expect(approval.status).toBe(200);
		expect(
			await historyItems(cookie, company.id, "&type=branding&status=closed"),
		).toContainEqual(
			expect.objectContaining({
				id: second.id,
				decidedAt: null,
				decidedBy: null,
			}),
		);
	});

	it.each([
		{ action: "carrier delist", laterRequest: false },
		{ action: "claim revocation", laterRequest: false },
		{ action: "carrier delist", laterRequest: true },
	])(
		"keeps an unproven relist approval closed after $action (later request: $laterRequest)",
		async ({ action, laterRequest }) => {
			process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
			await setUserEmail("ops@mistral.ai");
			const company = await createCompany(cookie);
			const claim = await claimProvider(cookie, company.id);
			await activateClaim();
			const { model } = await (await createModel(cookie, company.id)).json();
			expect(
				(
					await app.request(
						`/admin/airside/filings/${model.pendingFiling.id}/approve`,
						json(cookie),
					)
				).status,
			).toBe(200);
			const delist = () =>
				app.request(`/airside/models/${model.id}`, {
					method: "DELETE",
					headers: { Cookie: cookie },
				});
			expect((await delist()).status).toBe(200);
			await passPreflight(model.id);
			expect(
				(await app.request(`/airside/models/${model.id}/relist`, json(cookie)))
					.status,
			).toBe(200);
			const [pending] = await historyItems(
				cookie,
				company.id,
				"&type=relisting&status=pending",
			);
			if (laterRequest) {
				const listing = tables.providerDraftModel;
				await db
					.update(listing)
					.set({
						relistRequestedAt: null,
						relistRequestedBy: null,
						relistReviewedAt: new Date(),
						relistReviewNote: "Rejected first request",
					})
					.where(eq(listing.id, model.id));
				await db
					.update(listing)
					.set({
						relistRequestedAt: new Date(Date.now() + 1),
						relistRequestedBy: "test-user-id",
						relistReviewedAt: null,
						relistReviewNote: null,
					})
					.where(eq(listing.id, model.id));
			}
			// The previous release reactivates the listing but does not write history.
			await db
				.update(tables.providerDraftModel)
				.set({
					status: "active",
					delistedAt: null,
					delistReason: null,
					relistRequestedAt: null,
					relistRequestedBy: null,
					relistReviewedAt: null,
					relistReviewNote: null,
				})
				.where(eq(tables.providerDraftModel.id, model.id));
			const response =
				action === "carrier delist"
					? await delist()
					: await app.request(
							`/admin/airside/claims/${claim.id}/revoke`,
							json(cookie, {}),
						);
			expect(response.status).toBe(200);
			expect(await historyItems(cookie, company.id, "&type=relisting")).toEqual(
				[
					expect.objectContaining({
						id: pending.id,
						status: "closed",
						decidedAt: null,
						note: null,
						decidedBy: null,
					}),
				],
			);
		},
	);

	it("pages repeated legacy branding proposals one at a time without repeating an id", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const propose = () =>
			db
				.update(tables.providerClaim)
				.set({ pendingBranding: { name: "Legacy proposal" } })
				.where(eq(tables.providerClaim.id, claim.id));
		const reject = () =>
			app.request(
				`/admin/airside/claims/${claim.id}/branding/reject`,
				json(cookie),
			);
		const headers = { Cookie: cookie };
		const url = `/airside/filings?providerCompanyId=${company.id}&type=branding&limit=1`;
		await propose();
		const [original] = await historyItems(
			cookie,
			company.id,
			"&type=branding&status=pending",
		);
		expect((await reject()).status).toBe(200);
		await propose();
		const [pending] = await historyItems(
			cookie,
			company.id,
			"&type=branding&status=pending",
		);
		expect(pending.id).not.toBe(original.id);
		const first = await (await app.request(url, { headers })).json();
		expect(first.nextCursor).toBeTruthy();
		const second = await (
			await app.request(`${url}&cursor=${first.nextCursor}`, { headers })
		).json();
		expect(second.nextCursor).toBeNull();
		expect(
			[...first.items, ...second.items]
				.map(({ id }: { id: string }) => id)
				.sort(),
		).toEqual([original.id, pending.id].sort());
		expect((await reject()).status).toBe(200);
		expect(
			await historyItems(cookie, company.id, "&type=branding&status=rejected"),
		).toContainEqual(expect.objectContaining({ id: pending.id }));
	});

	it.each([false, true])(
		"reconciles legacy relist rejection on rollout (with a later legacy request: %s)",
		async (laterRequest) => {
			process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
			await setUserEmail("ops@mistral.ai");
			const company = await createCompany(cookie);
			await claimProvider(cookie, company.id);
			await activateClaim();
			const created = await createModel(cookie, company.id);
			const { model } = await created.json();
			expect(
				(
					await app.request(
						`/admin/airside/filings/${model.pendingFiling.id}/approve`,
						json(cookie),
					)
				).status,
			).toBe(200);
			expect(
				(
					await app.request(`/airside/models/${model.id}`, {
						method: "DELETE",
						headers: { Cookie: cookie },
					})
				).status,
			).toBe(200);
			await passPreflight(model.id);
			const file = () =>
				app.request(`/airside/models/${model.id}/relist`, json(cookie));
			expect((await file()).status).toBe(200);
			const [before] = await historyItems(
				cookie,
				company.id,
				"&type=relisting&status=pending",
			);
			const listing = tables.providerDraftModel;
			const rejectOnPreviousRelease = (note: string, time: Date) =>
				db
					.update(listing)
					.set({
						relistRequestedAt: null,
						relistRequestedBy: null,
						relistReviewedAt: time,
						relistReviewNote: note,
					})
					.where(eq(listing.id, model.id));
			const firstDecisionAt = new Date(Date.now() + 1000);
			await rejectOnPreviousRelease(
				"First decision during rollback",
				firstDecisionAt,
			);
			let latestDecisionAt = firstDecisionAt;
			let latestNote = "First decision during rollback";
			if (laterRequest) {
				await db
					.update(listing)
					.set({
						relistRequestedAt: new Date(firstDecisionAt.getTime() + 1),
						relistRequestedBy: "test-user-id",
						relistReviewedAt: null,
						relistReviewNote: null,
					})
					.where(eq(listing.id, model.id));
				latestDecisionAt = new Date(firstDecisionAt.getTime() + 2);
				latestNote = "Second decision during rollback";
				await rejectOnPreviousRelease(latestNote, latestDecisionAt);
			}
			const closed = expect.objectContaining({
				id: before.id,
				status: "closed",
				decidedAt: null,
				decidedBy: null,
				note: null,
			});
			expect(
				await historyItems(
					cookie,
					company.id,
					"&type=relisting&status=pending",
				),
			).toEqual([]);
			expect(
				await historyItems(cookie, company.id, "&type=relisting&status=closed"),
			).toEqual([closed]);
			const [legacy] = await historyItems(
				cookie,
				company.id,
				"&type=relisting&status=rejected",
			);
			expect(legacy).toMatchObject({ requestedAt: null, note: latestNote });
			expect(Date.parse(legacy.decidedAt)).toBe(latestDecisionAt.getTime());
			expect(legacy.id).not.toBe(before.id);
			// Filing again snapshots the latest legacy rejection without attaching it to the tracked request.
			expect((await file()).status).toBe(200);
			const records = await historyItems(cookie, company.id, "&type=relisting");
			expect(records).toHaveLength(3);
			expect(records).toEqual(
				expect.arrayContaining([
					closed,
					legacy,
					expect.objectContaining({ status: "pending" }),
				]),
			);
		},
	);

	it("files branding edits on a live claim for review", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();

		const svg = `data:image/svg+xml;base64,${"B".repeat(64)}`;
		const res = await app.request(
			`/airside/claims/${claim.id}`,
			json(
				cookie,
				{ logoUrl: svg, customBaseUrl: "https://evil.example" },
				"PATCH",
			),
		);
		expect(res.status).toBe(200);
		const filed = (await res.json()).claim;
		// Live branding waits for review; the API endpoint stays fixed.
		expect(filed.logoUrl).toBeNull();
		expect(filed.pendingBranding).toEqual({ logoUrl: svg });
		expect(filed.customBaseUrl).toBeNull();
		const rejected = await app.request(
			`/airside/claims/${claim.id}/branding/reject`.replace(
				"/airside/",
				"/admin/airside/",
			),
			json(cookie),
		);
		expect(rejected.status).toBe(200);
		expect((await rejected.json()).claim.pendingBranding).toBeNull();
		await app.request(
			`/airside/claims/${claim.id}`,
			json(cookie, { logoUrl: svg }, "PATCH"),
		);
		const approved = await app.request(
			`/admin/airside/claims/${claim.id}/branding/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		const updated = (await approved.json()).claim;
		expect(updated.logoUrl).toBe(svg);
		expect(updated.pendingBranding).toBeNull();

		const brandingRecords = await historyItems(
			cookie,
			company.id,
			"&type=branding",
		);
		expect(brandingRecords).toHaveLength(2);
		expect(brandingRecords).toEqual(
			expect.arrayContaining(
				["approved", "rejected"].map((status) =>
					expect.objectContaining({
						status,
						requestedAt: expect.any(String),
						decidedAt: expect.any(String),
						decidedBy: "LLM Gateway",
						oldValue: { logo: null },
						newValue: { logo: expect.stringMatching(/^Image /) },
					}),
				),
			),
		);
		expect(JSON.stringify(brandingRecords)).not.toContain(svg);
		// Non-SVG branding is rejected; null clears the logo.
		const png = await app.request(
			`/airside/claims/${claim.id}`,
			json(
				cookie,
				{ logoUrl: `data:image/png;base64,${"B".repeat(64)}` },
				"PATCH",
			),
		);
		expect(png.status).toBe(400);
		const cleared = await app.request(
			`/airside/claims/${claim.id}`,
			json(cookie, { logoUrl: null }, "PATCH"),
		);
		expect((await cleared.json()).claim.pendingBranding).toEqual({
			logoUrl: null,
		});
		await app.request(
			`/admin/airside/claims/${claim.id}/branding/approve`,
			json(cookie),
		);
		const claims = await app.request("/admin/airside/claims?status=active", {
			headers: { Cookie: cookie },
		});
		const live = (await claims.json()).claims.find(
			(entry: { id: string }) => entry.id === claim.id,
		);
		expect(live).toMatchObject({ logoUrl: null, pendingBranding: null });
	});

	it.each(["catalogue", "custom"])(
		"requires admin approval to rename a %s carrier",
		async (kind) => {
			const email = kind === "custom" ? "ops@acme-sky.ai" : "ops@mistral.ai";
			await setUserEmail(email);
			const company = await createCompany(cookie);
			const claim =
				kind === "custom"
					? (await (await registerCarrier(cookie, company.id)).json()).claim
					: await claimProvider(cookie, company.id);
			await db
				.insert(tables.provider)
				.values({
					id: claim.providerId,
					name: kind === "custom" ? "Acme Sky" : "Mistral AI",
					description: "",
				})
				.onConflictDoNothing();
			await activateClaim(claim.providerId);
			const currentName = kind === "custom" ? "Acme Sky" : "Mistral AI";
			const name = "Updated Carrier";
			const publicName = async () => {
				const response = await app.request("/internal/providers");
				return (await response.json()).providers.find(
					(provider: { id: string }) => provider.id === claim.providerId,
				)?.name;
			};
			const file = () =>
				app.request(
					`/airside/claims/${claim.id}`,
					json(cookie, { name: `  ${name}  ` }, "PATCH"),
				);
			const filed = await file();
			expect(filed.status).toBe(200);
			expect((await filed.json()).claim).toMatchObject({
				providerId: claim.providerId,
				providerName: currentName,
				pendingBranding: { name },
			});
			expect(await publicName()).toBe(currentName);
			const approve = () =>
				app.request(
					`/admin/airside/claims/${claim.id}/branding/approve`,
					json(cookie),
				);
			expect((await approve()).status).toBe(403);
			expect(await publicName()).toBe(currentName);
			process.env.ADMIN_FULL_ACCESS_EMAILS = email;
			const rejected = await app.request(
				`/admin/airside/claims/${claim.id}/branding/reject`,
				json(cookie),
			);
			expect(rejected.status).toBe(200);
			expect((await rejected.json()).claim.pendingBranding).toBeNull();
			expect(await publicName()).toBe(currentName);
			await file();
			const approved = await approve();
			expect(approved.status).toBe(200);
			expect((await approved.json()).claim).toMatchObject({
				providerId: claim.providerId,
				providerName: name,
				pendingBranding: null,
			});
			expect(await publicName()).toBe(name);
			const companies = await app.request("/airside/companies", {
				headers: { Cookie: cookie },
			});
			expect((await companies.json()).companies[0].claims[0].providerName).toBe(
				name,
			);
			const invalid = await app.request(
				`/airside/claims/${claim.id}`,
				json(cookie, { name: "  " }, "PATCH"),
			);
			expect(invalid.status).toBe(400);
		},
	);

	it("includes a pending carrier rename in its initial approval", async () => {
		await setUserEmail("ops@acme-sky.ai");
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@acme-sky.ai";
		const company = await createCompany(cookie);
		const registered = await registerCarrier(cookie, company.id);
		const { claim } = await registered.json();
		const renamed = await app.request(
			`/airside/claims/${claim.id}`,
			json(cookie, { name: "Updated Carrier" }, "PATCH"),
		);
		expect(renamed.status).toBe(200);
		expect((await renamed.json()).claim).toMatchObject({
			status: "pending",
			providerName: "Updated Carrier",
			pendingBranding: null,
		});
		const approved = await app.request(
			`/admin/airside/claims/${claim.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		const provider = await db.query.provider.findFirst({
			where: { id: { eq: claim.providerId } },
		});
		expect(provider?.name).toBe("Updated Carrier");
	});

	it("carries cache and per-request pricing through filings", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const res = await createModel(cookie, company.id, {
			modelName: "mistral-cached-x",
			pricing: {
				inputPrice: "2e-6",
				outputPrice: "6e-6",
				cachedInputPrice: "5e-7",
				requestPrice: "0.002",
			},
		});
		expect(res.status).toBe(201);
		const { model } = await res.json();
		expect(model.pendingFiling).toMatchObject({
			cachedInputPrice: "5e-7",
			requestPrice: "0.002",
		});
	});

	it("requires a prompt-caching preflight for a cached input price", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const res = await createModel(
			cookie,
			company.id,
			{
				modelName: "mistral-uncached-x",
				pricing: {
					inputPrice: "2e-6",
					outputPrice: "6e-6",
					cachedInputPrice: "5e-7",
				},
			},
			false,
		);
		expect(res.status).toBe(409);
		expect((await res.json()).message).toContain("changed after verification");
	});

	it("imports catalogue models as managed listings", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		const res = await app.request(
			"/airside/models/import",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.imported.length).toBeGreaterThan(0);
		expect(body.imported).toContain("mistral-large-latest");

		// Imported listings are active with the current price as an approved
		// filing, and from then on serve the pair in place of the static
		// catalogue mapping.
		const row = await db.query.providerDraftModel.findFirst({
			where: {
				providerId: { eq: "mistral" },
				modelName: { eq: "mistral-large-latest" },
			},
			with: { priceFilings: true },
		});
		expect(row?.status).toBe("active");
		const approved = row?.priceFilings?.find(
			(f: { status: string }) => f.status === "approved",
		);
		expect(approved?.reviewNote).toBe("Imported from the catalogue");
		const canonicalMapping = await db.query.modelProviderMapping.findFirst({
			where: {
				modelId: { eq: "mistral-large-latest" },
				providerId: { eq: "mistral" },
				region: { isNull: true },
			},
		});
		expect(canonicalMapping?.source).toBe("airside");

		// Catalogue-only fields travel with the listing into its mapping.
		expect(body.imported).toContain("glm-5.3");
		const glmListing = await db.query.providerDraftModel.findFirst({
			where: {
				providerId: { eq: "mistral" },
				modelName: { eq: "glm-5.3" },
			},
		});
		expect(glmListing?.catalogueMetadata).toMatchObject({ maxTemperature: 1 });
		const glmMapping = await db.query.modelProviderMapping.findFirst({
			where: {
				modelId: { eq: "glm-5.3" },
				providerId: { eq: "mistral" },
				region: { isNull: true },
			},
		});
		expect(glmMapping).toMatchObject({ source: "airside", maxTemperature: 1 });

		// Re-importing skips everything already listed.
		const again = await app.request(
			"/airside/models/import",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		const secondBody = await again.json();
		expect(secondBody.imported).toEqual([]);
		expect(secondBody.skipped).toContain("mistral-large-latest");
	});

	it("keeps a delisted catalogue listing out of service until it is relisted", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		await app.request(
			"/airside/models/import",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		const listing = await db.query.providerDraftModel.findFirst({
			where: {
				providerId: { eq: "mistral" },
				modelName: { eq: "mistral-large-latest" },
			},
		});
		const canonicalMapping = async () =>
			await db.query.modelProviderMapping.findFirst({
				where: {
					modelId: { eq: "mistral-large-latest" },
					providerId: { eq: "mistral" },
					region: { isNull: true },
				},
			});
		const publicModel = async () => {
			const { models } = await (await app.request("/internal/models")).json();
			const model = models.find(
				(entry: { id: string }) => entry.id === "mistral-large-latest",
			);
			return {
				listed: model.mappings.some(
					(entry: { providerId: string }) => entry.providerId === "mistral",
				) as boolean,
				unlistedProviderIds: model.unlistedProviderIds as string[],
			};
		};
		expect(await publicModel()).toEqual({
			listed: true,
			unlistedProviderIds: [],
		});

		// The static catalogue also maps this pair. The carrier still owns it
		// after a delist, so the hardcoded mapping must not take over.
		const delisted = await app.request(`/airside/models/${listing!.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(delisted.status).toBe(200);
		expect(await canonicalMapping()).toMatchObject({
			source: "airside",
			status: "inactive",
		});
		expect(await publicModel()).toEqual({
			listed: false,
			unlistedProviderIds: ["mistral"],
		});

		await passPreflight(listing!.id);
		const requested = await app.request(
			`/airside/models/${listing!.id}/relist`,
			json(cookie),
		);
		expect(requested.status).toBe(200);
		expect(await canonicalMapping()).toMatchObject({
			source: "airside",
			status: "inactive",
		});
		const relisted = await app.request(
			`/admin/airside/listings/${listing!.id}/relist/approve`,
			json(cookie),
		);
		expect(relisted.status).toBe(200);
		expect(await canonicalMapping()).toMatchObject({
			source: "airside",
			status: "active",
		});
		expect(await publicModel()).toEqual({
			listed: true,
			unlistedProviderIds: [],
		});

		// A paused listing is out of service the same way.
		await app.request(`/airside/models/${listing!.id}/pause`, json(cookie));
		expect(await publicModel()).toEqual({
			listed: false,
			unlistedProviderIds: ["mistral"],
		});
		await app.request(`/airside/models/${listing!.id}/resume`, json(cookie));
		expect((await publicModel()).listed).toBe(true);

		// Losing the provider hands every pair back to the static catalogue,
		// including one the carrier had delisted itself.
		await app.request(`/airside/models/${listing!.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		const revoked = await app.request(
			`/admin/airside/claims/${claim.id}/revoke`,
			json(cookie, { reviewNote: "Ownership dispute" }),
		);
		expect(revoked.status).toBe(200);
		expect(await canonicalMapping()).toMatchObject({
			source: "catalogue",
			status: "active",
			externalId: "mistral-large-latest",
		});
		expect(await publicModel()).toEqual({
			listed: true,
			unlistedProviderIds: [],
		});
		expect(
			await db.query.modelProviderMapping.findFirst({
				where: { providerId: { eq: "mistral" }, source: { eq: "airside" } },
			}),
		).toBeFalsy();
	});

	it("preserves imported quantization and restores it once the claim is revoked", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@deepinfra.com";
		await setUserEmail("ops@deepinfra.com");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id, "deepinfra");
		await activateClaim("deepinfra");
		const imported = await app.request(
			"/airside/models/import",
			json(cookie, { providerCompanyId: company.id, providerId: "deepinfra" }),
		);
		expect(imported.status).toBe(200);
		const listing = await db.query.providerDraftModel.findFirst({
			where: {
				providerId: { eq: "deepinfra" },
				quantization: { isNotNull: true },
			},
		});
		expect(listing).toBeDefined();
		const publicQuantization = async () => {
			const { models } = await (await app.request("/internal/models")).json();
			return models
				.find((entry: { id: string }) => entry.id === listing!.modelName)
				.mappings.find(
					(entry: { providerId: string }) => entry.providerId === "deepinfra",
				)?.quantization;
		};
		expect(await publicQuantization()).toBe(listing!.quantization);
		const changed = await app.request(
			`/airside/models/${listing!.id}`,
			json(cookie, { quantization: null }, "PATCH"),
		);
		const { model } = await changed.json();
		const approved = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		expect(await publicQuantization()).toBeNull();
		const delisted = await app.request(`/airside/models/${listing!.id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(delisted.status).toBe(200);
		expect(await publicQuantization()).toBeUndefined();
		const claim = await db.query.providerClaim.findFirst({
			where: { providerId: { eq: "deepinfra" } },
		});
		const revoked = await app.request(
			`/admin/airside/claims/${claim!.id}/revoke`,
			json(cookie, { reviewNote: "Ownership dispute" }),
		);
		expect(revoked.status).toBe(200);
		expect(await publicQuantization()).toBe(listing!.quantization);
	});

	it("preserves catalogue upstream IDs during import", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@groq.com";
		await setUserEmail("ops@groq.com");
		const company = await createCompany(cookie, "Groq Ops");
		await claimProvider(cookie, company.id, "groq");
		await activateClaim("groq");

		const res = await app.request(
			"/airside/models/import",
			json(cookie, { providerCompanyId: company.id, providerId: "groq" }),
		);
		expect(res.status).toBe(200);
		expect((await res.json()).imported).toContain("gpt-oss-120b");

		const mapping = await db.query.modelProviderMapping.findFirst({
			where: {
				modelId: { eq: "gpt-oss-120b" },
				providerId: { eq: "groq" },
				region: { isNull: true },
			},
		});
		expect(mapping).toMatchObject({
			externalId: "openai/gpt-oss-120b",
			source: "airside",
		});

		const listing = await db.query.providerDraftModel.findFirst({
			where: {
				modelName: { eq: "gpt-oss-120b" },
				providerId: { eq: "groq" },
			},
		});
		const filed = await app.request(
			`/airside/models/${listing!.id}/price-filings`,
			json(cookie, { inputPrice: "0.2e-6", outputPrice: "0.8e-6" }),
		);
		const filing = (await filed.json()).filing;
		const approved = await app.request(
			`/admin/airside/filings/${filing.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		const repriced = await db.query.modelProviderMapping.findFirst({
			where: { id: { eq: mapping!.id } },
		});
		expect(repriced?.externalId).toBe("openai/gpt-oss-120b");
		expect(Number(repriced?.inputPrice)).toBeCloseTo(0.2e-6);
	});

	it("materializes the registered upstream id, not the retired one", async () => {
		// The carrier states the id its API serves; the retired catalogue
		// deployment's upstream id must not leak into the new listing.
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@groq.com";
		await setUserEmail("ops@groq.com");
		const company = await createCompany(cookie, "Groq Ops");
		await claimProvider(cookie, company.id, "groq");
		await activateClaim("groq");
		const now = new Date();
		const retired = (catalogueModels as readonly ModelDefinition[]).find(
			(model) => {
				const groq = model.providers.filter((p) => p.providerId === "groq");
				return (
					groq.length > 0 &&
					groq.every(
						(p) =>
							p.deactivatedAt && p.deactivatedAt <= now && !p.regions?.length,
					) &&
					groq[0].externalId !== model.id
				);
			},
		);
		expect(retired).toBeTruthy();

		const created = await createModel(cookie, company.id, {
			providerId: "groq",
			modelName: retired!.id,
			externalId: `${retired!.id}-2026`,
			displayName: retired!.name ?? retired!.id,
		});
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model.externalId).toBe(`${retired!.id}-2026`);
		const approved = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);

		const mapping = await db.query.modelProviderMapping.findFirst({
			where: {
				modelId: { eq: retired!.id },
				providerId: { eq: "groq" },
				region: { isNull: true },
			},
		});
		expect(mapping).toMatchObject({
			source: "airside",
			externalId: `${retired!.id}-2026`,
		});
	});

	it("skips catalogue mappings a flat listing cannot represent", async () => {
		// A listing carries one price pair. Importing a mapping with
		// context-length bands or per-region rates would bill everything
		// outside the base band at the wrong rate, so those stay behind.
		await setUserEmail("ops@alibabacloud.com");
		const company = await createCompany(cookie, "Alibaba Cloud");
		await claimProvider(cookie, company.id, "alibaba");
		await activateClaim("alibaba");

		const res = await app.request(
			"/airside/models/import",
			json(cookie, { providerCompanyId: company.id, providerId: "alibaba" }),
		);
		expect(res.status).toBe(200);
		const { imported, skipped } = await res.json();
		// qwen-max is banded by input length; qwen-image-3.0 is a flat mapping.
		expect(skipped).toContain("qwen-max");
		expect(imported).not.toContain("qwen-max");
		expect(imported).toContain("qwen-image-3.0");
	});

	it("skips catalogue mappings with peak-hour pricing", async () => {
		await setUserEmail("ops@deepseek.com");
		const company = await createCompany(cookie, "DeepSeek");
		await claimProvider(cookie, company.id, "deepseek");
		await activateClaim("deepseek");

		const res = await app.request(
			"/airside/models/import",
			json(cookie, { providerCompanyId: company.id, providerId: "deepseek" }),
		);
		expect(res.status).toBe(200);
		const { imported, skipped } = await res.json();
		expect(skipped).toContain("deepseek-v4-pro");
		expect(imported).not.toContain("deepseek-v4-pro");
	});

	it("round-trips the carrier rate limit scope", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();

		// Defaults to one shared counter — what a carrier means by "my
		// deployment takes 60 rpm".
		const created = await createModel(cookie, company.id, { maxRpm: 60 });
		const { model } = await created.json();
		expect(model.rateLimitScope).toBe("global");

		const patched = await app.request(
			`/airside/models/${model.id}`,
			json(cookie, { rateLimitScope: "per_org" }, "PATCH"),
		);
		expect(patched.status).toBe(200);
		expect((await patched.json()).model.rateLimitScope).toBe("per_org");
	});

	async function registerCarrier(
		testCookie: string,
		providerCompanyId: string,
		overrides: Record<string, unknown> = {},
	) {
		return await app.request(
			"/airside/carriers",
			json(testCookie, {
				providerCompanyId,
				providerId: "acme-sky",
				name: "Acme Sky",
				baseUrl: "https://api.acme-sky.ai",
				profile: carrierProfile,
				...overrides,
			}),
		);
	}

	it("verifies the website's domain over DNS and accepts it as a claim domain", async () => {
		// A freemail account proves nothing on its own, so this account can
		// only register a carrier once it proves the company's domain.
		await setUserEmail("founder@gmail.com");
		const create = await app.request(
			"/airside/companies",
			json(cookie, {
				name: "Acme Sky",
				website: "https://acme-sky.ai",
				acceptTerms: true,
			}),
		);
		const company = (await create.json()).company as { id: string };

		const blocked = await registerCarrier(cookie, company.id);
		expect(blocked.status).toBe(403);

		// Registering the company queues its website's domain for verification.
		const challenge = await app.request(
			`/airside/companies/${company.id}/domains`,
			{ headers: { Cookie: cookie } },
		);
		expect(challenge.status).toBe(200);
		const record = await challenge.json();
		expect(record.recordName).toBe("_llmgateway-airside");
		expect(record.recordValue).toMatch(
			/^llmgateway-airside-verification=[0-9a-f]{32}$/,
		);
		expect(record.suggestedDomain).toBeNull();
		expect(record.domains).toHaveLength(1);
		const [domain] = record.domains;
		expect(domain.domain).toBe("acme-sky.ai");
		expect(domain.verifiedAt).toBeNull();

		// Nothing published yet.
		txtRecords.clear();
		const tooEarly = await app.request(
			`/airside/companies/${company.id}/domains/${domain.id}/verify`,
			json(cookie),
		);
		expect(tooEarly.status).toBe(400);

		txtRecords.set("_llmgateway-airside.acme-sky.ai", [
			[record.recordValue as string],
		]);
		const verified = await app.request(
			`/airside/companies/${company.id}/domains/${domain.id}/verify`,
			json(cookie),
		);
		expect(verified.status).toBe(200);
		expect((await verified.json()).domain.verifiedAt).not.toBeNull();

		// The proven domain now carries a registration the email domain could not.
		const allowed = await registerCarrier(cookie, company.id);
		expect(allowed.status).toBe(201);
		expect((await allowed.json()).claim.matchedDomain).toBe("acme-sky.ai");
	});

	it("requires the core public profile to register a carrier", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");

		const noProfile = await registerCarrier(cookie, company.id, {
			profile: undefined,
		});
		expect(noProfile.status).toBe(400);
		const partial = await registerCarrier(cookie, company.id, {
			profile: { website: "https://acme-sky.ai" },
		});
		expect(partial.status).toBe(400);
		expect(JSON.stringify(await partial.json())).toContain(
			"privacy policy URL",
		);
		const ftp = await registerCarrier(cookie, company.id, {
			profile: { ...carrierProfile, termsUrl: "ftp://acme-sky.ai/terms" },
		});
		expect(ftp.status).toBe(400);

		const created = await registerCarrier(cookie, company.id, {
			profile: {
				...carrierProfile,
				headquarters: "DE",
				apiTraining: false,
				soc2: 0,
			},
		});
		expect(created.status).toBe(201);
		const { claim } = await created.json();
		expect(claim.profile).toMatchObject({
			...carrierProfile,
			headquarters: "DE",
			apiTraining: false,
			soc2: 0,
			statusPageUrl: null,
		});
		expect(claim.profileMissing).toEqual([]);
		expect(claim.profileRecommendedMissing).toContain("statusPageUrl");
		expect(claim.profileUpdatedAt).not.toBeNull();
		const row = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		expect(row).toMatchObject({
			privacyPolicyUrl: carrierProfile.privacyPolicyUrl,
			termsUrl: carrierProfile.termsUrl,
			headquarters: "DE",
			soc2: 0,
		});
	});

	it("updates a claim's public profile in place", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const { claim } = await (await registerCarrier(cookie, company.id)).json();
		const patch = async (body: Record<string, unknown>) =>
			await app.request(
				`/airside/claims/${claim.id}/profile`,
				json(cookie, body, "PATCH"),
			);

		const updated = await patch({
			statusPageUrl: "https://status.acme-sky.ai",
			retentionPeriod: "30 days",
			gdpr: true,
		});
		expect(updated.status).toBe(200);
		const body = await updated.json();
		expect(body.claim.profile).toMatchObject({
			statusPageUrl: "https://status.acme-sky.ai",
			retentionPeriod: "30 days",
			gdpr: true,
			website: carrierProfile.website,
		});
		expect(body.claim.profileRecommendedMissing).not.toContain("statusPageUrl");

		// Optional fields clear with null; required ones cannot.
		const cleared = await patch({ statusPageUrl: null });
		expect((await cleared.json()).claim.profile.statusPageUrl).toBeNull();
		expect((await patch({ termsUrl: null })).status).toBe(400);
		expect((await patch({ website: "not a url" })).status).toBe(400);
		expect((await patch({ headquarters: "Germany" })).status).toBe(400);
		expect((await patch({ soc2: 3 })).status).toBe(400);

		// Live claims apply profile changes immediately, with no review.
		await activateClaim("acme-sky");
		const live = await patch({ legalEntity: "Acme Sky GmbH" });
		expect(live.status).toBe(200);
		const liveClaim = (await live.json()).claim;
		expect(liveClaim.profile.legalEntity).toBe("Acme Sky GmbH");
		expect(liveClaim.pendingBranding).toBeNull();

		const other = await createSecondUser("other@example.com");
		const foreign = await app.request(
			`/airside/claims/${claim.id}/profile`,
			json(other, { gdpr: false }, "PATCH"),
		);
		expect(foreign.status).toBe(404);

		await db
			.update(tables.providerClaim)
			.set({ status: "rejected" })
			.where(eq(tables.providerClaim.id, claim.id));
		expect((await patch({ gdpr: false })).status).toBe(409);
	});

	it("publishes a live custom carrier's profile on the provider listing", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const registered = await registerCarrier(cookie, company.id, {
			profile: { ...carrierProfile, soc2: 0, headquarters: "FR" },
		});
		expect(registered.status).toBe(201);
		await db
			.insert(tables.provider)
			.values({ id: "acme-sky", name: "Acme Sky", description: "" })
			.onConflictDoNothing();
		const listed = async () =>
			(await (await app.request("/internal/providers")).json()).providers.find(
				(p: { id: string }) => p.id === "acme-sky",
			);

		// Pending registrations publish nothing.
		expect(await listed()).toBeUndefined();
		await activateClaim("acme-sky");
		expect((await listed()).airsideProfile).toEqual({
			website: carrierProfile.website,
			statusPageUrl: null,
			termsUrl: carrierProfile.termsUrl,
			privacyPolicyUrl: carrierProfile.privacyPolicyUrl,
			legalEntity: null,
			headquarters: "FR",
			dataPolicy: {
				apiTraining: null,
				promptLogging: null,
				retentionPeriod: null,
				gdpr: null,
				soc2: 0,
				iso27001: null,
				hipaa: null,
			},
			compliance: null,
		});
		const search = await app.request("/internal/models/search?q=acme");
		expect(search.status).toBe(200);
		const result = (await search.json()) as {
			providers: Array<{ id: string }>;
		};
		expect(
			result.providers.some((provider) => provider.id === "acme-sky"),
		).toBe(true);
	});

	it("reports missing profile fields on legacy custom claims", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		await db.insert(tables.providerClaim).values({
			providerCompanyId: company.id,
			providerId: "acme-sky",
			kind: "custom",
			matchedDomain: "acme-sky.ai",
			customName: "Acme Sky",
			customBaseUrl: "https://api.acme-sky.ai",
			status: "active",
		});
		const res = await app.request("/airside/companies", {
			headers: { Cookie: cookie },
		});
		const [claim] = (await res.json()).companies[0].claims;
		expect(claim.profileMissing).toEqual([
			"website",
			"privacyPolicyUrl",
			"termsUrl",
		]);
		expect(claim.profileUpdatedAt).toBeNull();
		expect(claim.profile.website).toBeNull();
	});

	it("suggests the website's domain and keeps a proof when the website moves", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const domainsUrl = `/airside/companies/${company.id}/domains`;
		const list = async () =>
			await (
				await app.request(domainsUrl, { headers: { Cookie: cookie } })
			).json();

		// A company without a row for its website gets the domain suggested.
		const [queued] = (await list()).domains;
		await app.request(
			`${domainsUrl}/${queued.id}`,
			json(cookie, undefined, "DELETE"),
		);
		const emptied = await list();
		expect(emptied.domains).toEqual([]);
		expect(emptied.suggestedDomain).toBe("mistral.ai");

		const added = await app.request(
			domainsUrl,
			json(cookie, { domain: emptied.suggestedDomain }),
		);
		expect(added.status).toBe(201);
		const { domain } = await added.json();
		expect((await list()).suggestedDomain).toBeNull();

		txtRecords.set("_llmgateway-airside.mistral.ai", [
			[emptied.recordValue as string],
		]);
		await app.request(`${domainsUrl}/${domain.id}/verify`, json(cookie));

		// The proof belongs to the domain, not to the website field.
		await db
			.update(tables.providerCompany)
			.set({ website: "https://somewhere-else.ai" })
			.where(eq(tables.providerCompany.id, company.id));
		const after = await app.request("/airside/companies", {
			headers: { Cookie: cookie },
		});
		const [listed] = (await after.json()).companies;
		expect(listed.verifiedDomains).toEqual(["mistral.ai"]);
	});

	it("verifies an additional domain and accepts carriers hosted on it", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const offDomain = { baseUrl: "https://flash.acme-sky.cloud" };
		expect((await registerCarrier(cookie, company.id, offDomain)).status).toBe(
			403,
		);

		// A URL or subdomain collapses to the registrable domain.
		const added = await app.request(
			`/airside/companies/${company.id}/domains`,
			json(cookie, { domain: "https://Flash.acme-sky.cloud/v1" }),
		);
		expect(added.status).toBe(201);
		const { domain } = await added.json();
		expect(domain.domain).toBe("acme-sky.cloud");
		expect(domain.verifiedAt).toBeNull();

		const dupe = await app.request(
			`/airside/companies/${company.id}/domains`,
			json(cookie, { domain: "acme-sky.cloud" }),
		);
		expect(dupe.status).toBe(409);

		// Added but unproven: still not claimable.
		txtRecords.clear();
		const tooEarly = await app.request(
			`/airside/companies/${company.id}/domains/${domain.id}/verify`,
			json(cookie),
		);
		expect(tooEarly.status).toBe(400);
		expect((await registerCarrier(cookie, company.id, offDomain)).status).toBe(
			403,
		);

		const listed = await (
			await app.request(`/airside/companies/${company.id}/domains`, {
				headers: { Cookie: cookie },
			})
		).json();
		expect(listed.domains.map((d: { domain: string }) => d.domain)).toEqual([
			"mistral.ai",
			"acme-sky.cloud",
		]);
		txtRecords.set("_llmgateway-airside.acme-sky.cloud", [
			[listed.recordValue as string],
		]);
		const verified = await app.request(
			`/airside/companies/${company.id}/domains/${domain.id}/verify`,
			json(cookie),
		);
		expect(verified.status).toBe(200);
		expect((await verified.json()).domain.verifiedAt).not.toBeNull();

		const companies = await (
			await app.request("/airside/companies", { headers: { Cookie: cookie } })
		).json();
		expect(companies.companies[0].verifiedDomains).toEqual(["acme-sky.cloud"]);

		const allowed = await registerCarrier(cookie, company.id, offDomain);
		expect(allowed.status).toBe(201);
		expect((await allowed.json()).claim.matchedDomain).toBe("acme-sky.cloud");

		// Removing the domain withdraws it from future registrations.
		const removed = await app.request(
			`/airside/companies/${company.id}/domains/${domain.id}`,
			json(cookie, undefined, "DELETE"),
		);
		expect(removed.status).toBe(200);
		expect(
			(
				await registerCarrier(cookie, company.id, {
					...offDomain,
					providerId: "acme-sky-two",
				})
			).status,
		).toBe(403);
	});

	it("rejects unusable domains", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		for (const domain of ["localhost", "10.0.0.1", "gmail.com"]) {
			const res = await app.request(
				`/airside/companies/${company.id}/domains`,
				json(cookie, { domain }),
			);
			expect(res.status).toBe(400);
		}
		const foreign = await app.request(
			"/airside/companies/not-a-company/domains",
			json(cookie, { domain: "acme-sky.cloud" }),
		);
		expect(foreign.status).toBe(404);
	});

	it("registers a new carrier as a pending custom claim", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const res = await registerCarrier(cookie, company.id, {
			description: "Regional AI carrier",
		});
		expect(res.status).toBe(201);
		const { claim } = await res.json();
		expect(claim.kind).toBe("custom");
		expect(claim.status).toBe("pending");
		expect(claim.providerId).toBe("acme-sky");
		expect(claim.providerName).toBe("Acme Sky");
		expect(claim.customBaseUrl).toBe("https://api.acme-sky.ai");

		// Pending registration blocks the id for everyone.
		const dupe = await registerCarrier(cookie, company.id);
		expect(dupe.status).toBe(409);
	});

	it("reactivates an inactive provider row when its claim is approved", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@acme-sky.ai";
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const { claim } = await (await registerCarrier(cookie, company.id)).json();
		await db.insert(tables.provider).values({
			id: "acme-sky",
			name: "Old Acme",
			description: "Kept",
			color: "#123456",
			status: "inactive",
		});
		const read = async () =>
			await db.query.provider.findFirst({ where: { id: { eq: "acme-sky" } } });
		const before = await read();

		const approved = await app.request(
			`/admin/airside/claims/${claim.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		expect(await read()).toEqual({
			...before,
			status: "active",
			updatedAt: expect.any(Date),
		});
	});

	// Upstream for custom-carrier smoke tests: answers a basic completion for
	// the keys in `workingKeys`, 401 for anything else.
	function stubCarrierUpstream(workingKeys: Set<string>) {
		const upstream = vi.fn(
			async (_url: string | URL | Request, init?: RequestInit) => {
				const headers = String(_url).endsWith("/v1/internal/airside/inference")
					? openAirsideInference(
							JSON.parse(String(init?.body)),
							"fixture-operator-token",
						).payload.headers
					: init?.headers;
				const token = new Headers(headers).get("authorization");
				const response =
					token && workingKeys.has(token.replace("Bearer ", ""))
						? Response.json({
								id: "chatcmpl-1",
								object: "chat.completion",
								model: "sky",
								choices: [
									{
										index: 0,
										message: { role: "assistant", content: "OK" },
										finish_reason: "stop",
									},
								],
							})
						: Response.json(
								{ error: { message: "Invalid API key" } },
								{ status: 401 },
							);
				if (String(_url).endsWith("/v1/internal/airside/inference")) {
					const { envelope } = openAirsideInference(
						JSON.parse(String(init?.body)),
						"fixture-operator-token",
					);
					response.headers.set(
						"x-airside-inference",
						signAirsideInferenceResponse(envelope, response.status),
					);
				}
				return response;
			},
		);
		vi.stubEnv("AIRSIDE_GATEWAY_API_KEY", "fixture-operator-token");
		vi.stubEnv("GATEWAY_URL", "https://gateway.example.com");
		vi.stubGlobal("fetch", upstream);
		return upstream;
	}

	async function approvedCarrier() {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@acme-sky.ai";
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const { claim } = await (await registerCarrier(cookie, company.id)).json();
		await app.request(
			`/admin/airside/claims/${claim.id}/approve`,
			json(cookie),
		);

		return { company, claim: claim as { id: string } };
	}

	const sky = (modelName: string, providerApiKey?: string) => ({
		providerId: "acme-sky",
		modelName,
		...(providerApiKey ? { providerApiKey } : {}),
	});

	it("rotates an initial pending key and rejects credential overrides and stale proofs", async () => {
		const { company, claim } = await approvedCarrier();
		const pricing = { inputPrice: "2e-6", outputPrice: "6e-6" };
		const target = {
			providerCompanyId: company.id,
			providerId: "acme-sky",
			modelName: "sky-initial",
			externalId: "sky-native",
			contextSize: 256000,
			streaming: true,
			tools: true,
			pricing,
		};
		const queue = async (body: Record<string, unknown>) =>
			await app.request("/airside/model-verifications", json(cookie, body));
		const { pricing: _pricing, ...unpriced } = target;
		expect(
			(await queue({ ...unpriced, providerApiKey: "initial-key" })).status,
		).toBe(400);
		expect((await queue(target)).status).toBe(400);
		expect(
			(await queue({ ...target, apiKey: "obsolete-override" })).status,
		).toBe(400);
		const first = await queue({ ...target, providerApiKey: "initial-key" });
		expect(first.status).toBe(202);
		const firstId = (await first.json()).verification.id as string;
		const old = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		const pending = await db.query.providerKey.findFirst({
			where: { id: { eq: old!.pendingProviderKeyId! } },
		});
		expect(pending).toMatchObject({
			managed: true,
			status: "inactive",
			carrierSubmitted: true,
		});
		expect(readProviderKey(pending!) === "initial-key").toBe(true);
		const proof = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: firstId } },
		});
		expect(proof?.credentialCiphertext).toBeNull();
		expect(proof?.target).not.toHaveProperty("gatewayExecutionVersion");
		expect(proof?.target).toMatchObject({
			pricing,
			providerKeyId: pending!.id,
			credentialFingerprint: expect.any(String),
		});
		await db
			.update(tables.providerModelVerification)
			.set({
				target: { ...proof!.target, gatewayExecutionVersion: 1 },
				status: "passed",
				checks: [
					{ id: "basic", label: "Basic", status: "passed" },
					{ id: "message_content", label: "Message content", status: "passed" },
					{
						id: "post_quantum_tls",
						label: "Post-quantum TLS",
						status: "passed",
					},
				],
				completedAt: new Date(),
			})
			.where(eq(tables.providerModelVerification.id, firstId));
		const second = await queue({
			...target,
			providerApiKey: "replacement-key",
		});
		expect(second.status).toBe(202);
		const current = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		expect(current?.pendingProviderKeyId === pending!.id).toBe(false);
		expect(
			(
				await db.query.providerKey.findFirst({
					where: { id: { eq: pending!.id } },
				})
			)?.status,
		).toBe("deleted");
		const submission = {
			...target,
			verificationId: firstId,
			family: "mistral",
		};
		for (const field of ["apiKey", "providerKey", "providerApiKey"]) {
			const rejected = await app.request(
				"/airside/models",
				json(cookie, { ...submission, [field]: "forbidden-override" }),
			);
			expect(rejected.status).toBe(400);
		}
		const stale = await app.request(
			"/airside/models",
			json(cookie, submission),
		);
		expect(stale.status).toBe(409);
		expect(
			await db.query.providerDraftModel.findMany({
				where: { providerId: { eq: "acme-sky" } },
			}),
		).toHaveLength(0);
	});

	it("checks provider model restrictions against the public id rather than upstream id", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const claim = await claimProvider(cookie, company.id);
		await activateClaim();
		const linked = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		const target = {
			providerCompanyId: company.id,
			providerId: "mistral",
			modelName: "mistral-public-only",
			externalId: "native-upstream-only",
			pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
		};
		await db
			.update(tables.providerKey)
			.set({ allowedModels: [target.externalId] })
			.where(eq(tables.providerKey.id, linked!.providerKeyId!));
		expect(
			(await app.request("/airside/model-verifications", json(cookie, target)))
				.status,
		).toBe(400);
		await db
			.update(tables.providerKey)
			.set({ allowedModels: [target.modelName] })
			.where(eq(tables.providerKey.id, linked!.providerKeyId!));
		expect(
			(await app.request("/airside/model-verifications", json(cookie, target)))
				.status,
		).toBe(202);
	});

	it("does not accept an initial credential override when a linked provider key exists", async () => {
		const { company, claim } = await approvedCarrier();
		await seedCarrierKey(claim.id, "acme-sky");
		const target = {
			providerCompanyId: company.id,
			...sky("sky-no-override"),
			pricing: { inputPrice: "2e-6", outputPrice: "6e-6" },
		};
		const rejected = await app.request(
			"/airside/model-verifications",
			json(cookie, { ...target, providerApiKey: "forbidden-override" }),
		);
		expect(rejected.status).toBe(400);
		expect(
			(await app.request("/airside/model-verifications", json(cookie, target)))
				.status,
		).toBe(202);
	});

	it("rejects supplied keys on existing listing verification", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);
		await activateClaim();
		const { model } = await (await createModel(cookie, company.id)).json();
		for (const field of ["apiKey", "providerApiKey", "providerKey"]) {
			const response = await app.request(
				`/airside/models/${model.id}/verifications`,
				json(cookie, { [field]: "forbidden-override" }),
			);
			expect(response.status).toBe(400);
		}
		const valid = await app.request(
			`/airside/models/${model.id}/verifications`,
			json(cookie, {}),
		);
		expect(valid.status).toBe(202);
	});

	it("files one provider key during preflight and serves it after listing approval", async () => {
		const { company, claim } = await approvedCarrier();
		const upstream = stubCarrierUpstream(new Set(["sk-acme-sky-serving-key"]));
		const missing = await createModel(cookie, company.id, sky("sky-large"));
		expect(missing.status).toBe(400);
		const first = await createModel(
			cookie,
			company.id,
			sky("sky-large", "sk-acme-sky-serving-key"),
		);
		expect(first.status).toBe(201);
		expect(upstream).not.toHaveBeenCalled();
		const [key] = await db.query.providerKey.findMany({
			where: { provider: { eq: "acme-sky" } },
		});
		expect(key).toMatchObject({
			managed: true,
			organizationId: null,
			status: "inactive",
			carrierSubmitted: true,
		});
		expect(readProviderKey(key) === "sk-acme-sky-serving-key").toBe(true);
		const extra = await createModel(cookie, company.id, sky("sky-small"));
		expect(extra.status).toBe(201);
		const { model } = await first.json();
		const approved = await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		const savedClaim = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		expect(savedClaim).toMatchObject({
			providerKeyId: key.id,
			pendingProviderKeyId: null,
		});
		const active = await db.query.providerKey.findFirst({
			where: { id: { eq: key.id } },
		});
		expect(active?.status).toBe("active");
	});

	it("replaces the provider key only after a smoke test and admin approval", async () => {
		const { company, claim } = await approvedCarrier();
		const workingKeys = new Set(["sk-acme-sky-serving-key"]);
		stubCarrierUpstream(workingKeys);
		const submit = async (apiKey: string) =>
			await app.request(
				`/airside/claims/${claim.id}/provider-key`,
				json(cookie, { apiKey }, "PUT"),
			);

		// Before any listing there is nothing to smoke-test against.
		const early = await submit("sk-acme-sky-early");
		expect(early.status).toBe(409);
		expect((await early.json()).message).toContain("first model");

		const first = await createModel(
			cookie,
			company.id,
			sky("sky-large", "sk-acme-sky-serving-key"),
		);
		const { model } = await first.json();
		await app.request(
			`/admin/airside/filings/${model.pendingFiling.id}/approve`,
			json(cookie),
		);
		const original = await db.query.providerKey.findFirst({
			where: { provider: { eq: "acme-sky" } },
		});

		// Reusing the current provider key is not a replacement.
		expect((await submit("sk-acme-sky-serving-key")).status).toBe(400);
		// A key that fails the smoke test never reaches review.
		const broken = await submit("sk-acme-sky-broken");
		expect(broken.status).toBe(400);
		expect((await broken.json()).message).toContain("smoke test");

		for (const k of [1, 2, 3, 4].map((n) => `sk-acme-sky-rotated-${n}`)) {
			workingKeys.add(k);
		}
		expect((await submit("sk-acme-sky-rotated-1")).status).toBe(200);
		// A second submission replaces the first while it awaits review.
		expect((await submit("sk-acme-sky-rotated-2")).status).toBe(200);
		const keys = await db.query.providerKey.findMany({
			where: { provider: { eq: "acme-sky" } },
		});
		const byToken = new Map(keys.map((k) => [readProviderKey(k), k]));
		expect(byToken.get("sk-acme-sky-broken")?.status).toBe("deleted");
		expect(byToken.get("sk-acme-sky-rotated-1")?.status).toBe("deleted");
		const pending = byToken.get("sk-acme-sky-rotated-2")!;
		expect(pending.status).toBe("inactive");
		expect(pending.carrierSubmitted).toBe(true);
		// The live key keeps serving until the replacement is approved.
		expect(byToken.get("sk-acme-sky-serving-key")?.status).toBe("active");

		const listed = await (
			await app.request("/airside/companies", { headers: { Cookie: cookie } })
		).json();
		expect(listed.companies[0].claims[0]).toMatchObject({
			// Admin-set and read-only here; new carriers start on payg.
			billingMode: "payg",
			providerKey: { masked: original!.tokenMasked },
			pendingProviderKey: { masked: pending.tokenMasked },
		});

		const queue = await (
			await app.request("/admin/airside/claims?pendingProviderKey=true", {
				headers: { Cookie: cookie },
			})
		).json();
		expect(queue.claims.map((c: { id: string }) => c.id)).toEqual([claim.id]);

		const approved = await app.request(
			`/admin/airside/claims/${claim.id}/provider-key/approve`,
			json(cookie),
		);
		expect(approved.status).toBe(200);
		const approvedClaim = (await approved.json()).claim;
		expect(approvedClaim.providerKey.masked).toBe(pending.tokenMasked);
		expect(approvedClaim.pendingProviderKey).toBeNull();
		const after = await db.query.providerKey.findMany({
			where: { provider: { eq: "acme-sky" }, status: { eq: "active" } },
		});
		expect(after.map((k) => k.id)).toEqual([pending.id]);

		// A rejected replacement never serves; the live key stays.
		expect((await submit("sk-acme-sky-rotated-3")).status).toBe(200);
		const rejected = await app.request(
			`/admin/airside/claims/${claim.id}/provider-key/reject`,
			json(cookie),
		);
		expect(rejected.status).toBe(200);
		expect((await rejected.json()).claim).toMatchObject({
			providerKey: { masked: pending.tokenMasked },
			pendingProviderKey: null,
		});

		// The carrier can withdraw a replacement itself.
		expect((await submit("sk-acme-sky-rotated-4")).status).toBe(200);
		const withdrawn = await app.request(
			`/airside/claims/${claim.id}/provider-key`,
			json(cookie, undefined, "DELETE"),
		);
		expect(withdrawn.status).toBe(200);
		const remaining = await db.query.providerKey.findMany({
			where: { provider: { eq: "acme-sky" }, status: { ne: "deleted" } },
		});
		expect(remaining.map((k) => k.id)).toEqual([pending.id]);
	});

	it.each([
		{
			first: "approval",
			approval: 200,
			filing: 409,
			after: { serving: "deleted", filed: "active", refiled: "deleted" },
			linked: "filed",
			pending: null,
		},
		{
			first: "filing",
			approval: 409,
			filing: 200,
			after: { serving: "active", filed: "deleted", refiled: "inactive" },
			linked: "serving",
			pending: "refiled",
		},
	])(
		"refuses the later one when a key is approved while the carrier files another ($first first)",
		async ({ first, approval, filing, after, linked, pending }) => {
			const { company, claim } = await approvedCarrier();
			stubCarrierUpstream(
				new Set(["sk-sky-serving", "sk-sky-filed", "sk-sky-refiled"]),
			);
			const file = async (apiKey: string) =>
				await app.request(
					`/airside/claims/${claim.id}/provider-key`,
					json(cookie, { apiKey }, "PUT"),
				);
			const approve = async () =>
				await app.request(
					`/admin/airside/claims/${claim.id}/provider-key/approve`,
					json(cookie),
				);
			const { model } = await (
				await createModel(
					cookie,
					company.id,
					sky("sky-large", "sk-sky-serving"),
				)
			).json();
			await app.request(
				`/admin/airside/filings/${model.pendingFiling.id}/approve`,
				json(cookie),
			);
			expect((await file("sk-sky-filed")).status).toBe(200);

			// Both queue for the claim, in this order, until it is let go.
			const { running } = await db.transaction(async (tx) => {
				await tx
					.select({ id: tables.providerClaim.id })
					.from(tables.providerClaim)
					.where(eq(tables.providerClaim.id, claim.id))
					.for("update")
					.$withCache(false);
				const waiting = async (count: number) =>
					await vi.waitUntil(
						async () => {
							// Not on `tx`: a transaction keeps the first list it reads.
							const { rows } = await db.execute<{ pid: number }>(
								sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
							);
							return rows.length === count;
						},
						{ timeout: 5000, interval: 20 },
					);
				const refile = async () => await file("sk-sky-refiled");
				const approving = first === "approval" ? approve() : undefined;
				const filingAgain = first === "filing" ? refile() : undefined;
				await waiting(1);
				const both = [approving ?? approve(), filingAgain ?? refile()];
				await waiting(2);
				// Wrapped, so the transaction does not wait for them.
				return { running: both };
			});
			const responses = await Promise.all(running);
			expect(responses.map((response) => response.status)).toEqual([
				approval,
				filing,
			]);

			const keys = await db.query.providerKey.findMany({
				where: { provider: { eq: "acme-sky" } },
			});
			const byName = new Map(
				keys.map((key) => [readProviderKey(key).replace("sk-sky-", ""), key]),
			);
			expect(
				Object.fromEntries(
					[...byName].map(([name, key]) => [name, key.status]),
				),
			).toEqual(after);
			const saved = await db.query.providerClaim.findFirst({
				where: { id: { eq: claim.id } },
			});
			expect(saved).toMatchObject({
				providerKeyId: byName.get(linked)!.id,
				pendingProviderKeyId: pending ? byName.get(pending)!.id : null,
			});
		},
	);

	it("smoke-tests a replacement provider key against a listing in service", async () => {
		const { company, claim } = await approvedCarrier();
		const upstream = stubCarrierUpstream(
			new Set(["sk-acme-sky-serving-key", "sk-acme-sky-rotated"]),
		);
		const approve = async (res: Response) => {
			const { model } = await res.json();
			const approved = await app.request(
				`/admin/airside/filings/${model.pendingFiling.id}/approve`,
				json(cookie),
			);
			expect(approved.status).toBe(200);
			return model as { id: string };
		};
		await approve(
			await createModel(
				cookie,
				company.id,
				sky("sky-large", "sk-acme-sky-serving-key"),
			),
		);
		// The newest listing is paused, so it may no longer be served upstream.
		const newest = await approve(
			await createModel(cookie, company.id, sky("sky-small")),
		);
		const paused = await app.request(
			`/airside/models/${newest.id}/pause`,
			json(cookie),
		);
		expect(paused.status).toBe(200);

		upstream.mockClear();
		const res = await app.request(
			`/airside/claims/${claim.id}/provider-key`,
			json(cookie, { apiKey: "sk-acme-sky-rotated" }, "PUT"),
		);
		expect(res.status).toBe(200);
		const targets = upstream.mock.calls.map(
			([, init]) =>
				openAirsideInference(
					JSON.parse(String(init?.body)),
					"fixture-operator-token",
				).payload.target.modelName,
		);
		expect(targets.length).toBeGreaterThan(0);
		expect(targets.every((name) => name === "sky-large")).toBe(true);
	});

	it("lets an admin set or override a carrier's provider key", async () => {
		const { company, claim } = await approvedCarrier();
		stubCarrierUpstream(new Set(["sk-admin-set"]));
		const create = async (token: string, carrierKey?: boolean) => {
			const res = await app.request(
				"/admin/provider-credentials",
				json(cookie, { provider: "acme-sky", token, carrierKey }),
			);
			expect(res.status).toBe(201);
			return (await res.json()).credential as {
				id: string;
				carrierKey: boolean;
			};
		};
		const linkedKeyId = async () =>
			(
				await db.query.providerClaim.findFirst({
					where: { id: { eq: claim.id } },
				})
			)?.providerKeyId;

		const set = await create("sk-admin-set");
		const rotatedToLegacy = await app.request(
			`/admin/provider-credentials/${set.id}`,
			json(cookie, { token: "sk-acme-sky-testing-key" }, "PATCH"),
		);
		expect(rotatedToLegacy.status).toBe(200);
		expect(set.carrierKey).toBe(true);
		expect(await linkedKeyId()).toBe(set.id);
		// The carrier no longer has to file one with its first model.
		expect(
			(await createModel(cookie, company.id, sky("sky-large"))).status,
		).toBe(201);

		// An extra key leaves the carrier's key alone.
		const extra = await create("sk-admin-extra", false);
		expect(extra.carrierKey).toBe(false);
		expect(await linkedKeyId()).toBe(set.id);

		// A previous release approved the link without settling its recorded request.
		const legacyKeyHistory = async (keyId: string) => {
			const [row] = await db
				.insert(tables.providerApprovalHistory)
				.values({
					providerCompanyId: company.id,
					providerId: "acme-sky",
					subjectId: keyId,
					type: "provider_key",
					status: "pending",
					requestedAt: new Date(),
				})
				.returning();
			return row.id;
		};
		const replacedHistoryId = await legacyKeyHistory(set.id);
		// Overriding links the new key and retires the old one.
		const override = await create("sk-admin-override", true);
		expect(await linkedKeyId()).toBe(override.id);
		const retired = await db.query.providerKey.findFirst({
			where: { id: { eq: set.id } },
		});
		expect(retired?.status).toBe("deleted");

		const deletedHistoryId = await legacyKeyHistory(override.id);
		// Deleting the linked credential unlinks it.
		const deleted = await app.request(
			`/admin/provider-credentials/${override.id}`,
			json(cookie, undefined, "DELETE"),
		);
		expect(deleted.status).toBe(200);
		expect(await linkedKeyId()).toBeNull();
		expect(
			await historyItems(
				cookie,
				company.id,
				"&type=provider_key&status=approved",
			),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: `history:${replacedHistoryId}`,
					decidedAt: null,
				}),
				expect.objectContaining({
					id: `history:${deletedHistoryId}`,
					decidedAt: null,
				}),
			]),
		);
	});

	it("does not repeat verification or accept a key override when submitting a listing", async () => {
		const { company } = await approvedCarrier();
		const upstream = stubCarrierUpstream(new Set(["sk-acme-sky-serving-key"]));
		expect(
			(
				await createModel(
					cookie,
					company.id,
					sky("sky-large", "sk-acme-sky-serving-key"),
				)
			).status,
		).toBe(201);
		expect(
			(await createModel(cookie, company.id, sky("sky-small"))).status,
		).toBe(201);
		expect(upstream).not.toHaveBeenCalled();
	});

	it("records an email-matched domain without granting it to the company", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		expect((await registerCarrier(cookie, company.id)).status).toBe(201);

		const { domains } = await (
			await app.request(`/airside/companies/${company.id}/domains`, {
				headers: { Cookie: cookie },
			})
		).json();
		const emailRow = domains.find(
			(d: { method: string }) => d.method === "email",
		);
		expect(emailRow.domain).toBe("acme-sky.ai");
		expect(emailRow.verifiedAt).not.toBeNull();

		// A record of the proof, not a company grant: it is not listed as a
		// verified domain, cannot be removed, and does not outlive the email.
		const companies = await (
			await app.request("/airside/companies", { headers: { Cookie: cookie } })
		).json();
		expect(companies.companies[0].verifiedDomains).toEqual([]);
		const removed = await app.request(
			`/airside/companies/${company.id}/domains/${emailRow.id}`,
			json(cookie, undefined, "DELETE"),
		);
		expect(removed.status).toBe(404);
		await setUserEmail("ops@elsewhere.ai");
		const res = await registerCarrier(cookie, company.id, {
			providerId: "acme-sky-two",
		});
		expect(res.status).toBe(403);
	});

	it("rejects freemail accounts and flags them on the claimable list", async () => {
		await setUserEmail("someone@hotmail.com");
		const company = await createCompany(cookie, "Personal Co");
		const res = await registerCarrier(cookie, company.id, {
			baseUrl: "https://api.hotmail.com",
		});
		expect(res.status).toBe(403);

		const claimableRes = await app.request("/airside/claimable", {
			headers: { Cookie: cookie },
		});
		const claimableBody = await claimableRes.json();
		expect(claimableBody.emailDomainIsFreemail).toBe(true);
	});

	it("rejects a base URL that already carries the endpoint path", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		for (const baseUrl of [
			"https://api.acme-sky.ai/v1",
			"https://api.acme-sky.ai/v1/chat/completions",
			"https://api.acme-sky.ai/openai/chat/completions",
		]) {
			const res = await registerCarrier(cookie, company.id, { baseUrl });
			expect(res.status).toBe(400);
			expect((await res.json()).message).toContain("base URL only");
		}
		expect(
			(
				await registerCarrier(cookie, company.id, {
					baseUrl: "https://api.acme-sky.ai/openai",
				})
			).status,
		).toBe(201);
	});

	it("rejects a base URL whose host does not resolve", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		try {
			const res = await registerCarrier(cookie, company.id);
			expect(res.status).toBe(400);
			expect((await res.json()).message).toBe(REFUSED_URL_MESSAGE);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("answers a resolver outage like any other refused base URL", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		lookupErrorCode = "EAI_AGAIN";
		try {
			const res = await registerCarrier(cookie, company.id);
			expect(res.status).toBe(400);
			expect((await res.json()).message).toBe(REFUSED_URL_MESSAGE);
		} finally {
			lookupErrorCode = "ENOTFOUND";
			vi.unstubAllEnvs();
		}
	});

	it("rejects a registration off the verified email domain", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const res = await registerCarrier(cookie, company.id, {
			baseUrl: "https://api.somebody-else.ai",
		});
		expect(res.status).toBe(403);
	});

	it("rejects catalogue and reserved carrier ids", async () => {
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		expect(
			(await registerCarrier(cookie, company.id, { providerId: "mistral" }))
				.status,
		).toBe(409);
		expect(
			(await registerCarrier(cookie, company.id, { providerId: "custom" }))
				.status,
		).toBe(409);
		expect(
			(await registerCarrier(cookie, company.id, { providerId: "Bad_Slug" }))
				.status,
		).toBe(400);
	});

	it("runs the custom carrier lifecycle: approve, credential, revoke", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@acme-sky.ai";
		await setUserEmail("ops@acme-sky.ai");
		const company = await createCompany(cookie, "Acme Sky");
		const res = await registerCarrier(cookie, company.id);
		expect(res.status).toBe(201);
		const { claim } = await res.json();

		// Approval creates the DB catalogue provider row.
		const approve = await app.request(
			`/admin/airside/claims/${claim.id}/approve`,
			json(cookie),
		);
		expect(approve.status).toBe(200);
		const providerRow = await db.query.provider.findFirst({
			where: { id: { eq: "acme-sky" } },
		});
		expect(providerRow?.name).toBe("Acme Sky");

		// The managed-credentials catalog now offers the carrier…
		const catalog = await app.request("/admin/provider-credentials/catalog", {
			headers: { Cookie: cookie },
		});
		expect(catalog.status).toBe(200);
		const catalogBody = await catalog.json();
		const entry = catalogBody.providers.find(
			(p: { id: string }) => p.id === "acme-sky",
		);
		expect(entry).toBeTruthy();
		expect(entry.configKeys).toEqual([]);

		// …and accepts a credential with no settings, but none with settings.
		const withConfig = await app.request(
			"/admin/provider-credentials",
			json(cookie, {
				provider: "acme-sky",
				token: "sk-acme-test",
				config: { baseUrl: "https://elsewhere.acme-sky.ai" },
			}),
		);
		expect(withConfig.status).toBe(400);
		const create = await app.request(
			"/admin/provider-credentials",
			json(cookie, {
				provider: "acme-sky",
				token: "sk-acme-test",
				config: {},
			}),
		);
		expect(create.status).toBe(201);

		// Revoking the claim removes the provider row again.
		const revoke = await app.request(
			`/admin/airside/claims/${claim.id}/revoke`,
			json(cookie, {}),
		);
		expect(revoke.status).toBe(200);
		const goneRow = await db.query.provider.findFirst({
			where: { id: { eq: "acme-sky" } },
		});
		expect(goneRow).toBeFalsy();
	});

	it("waives the listing fee with an admin-minted invite code", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "ops@mistral.ai";
		process.env.AIRSIDE_LISTING_PRICE_ID = "price_test_airside";
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);

		// Admin mints a single-use code.
		const minted = await app.request(
			"/admin/airside/invite-codes",
			json(cookie, { note: "Mistral partnership", maxUses: 1 }),
		);
		expect(minted.status).toBe(201);
		const { code } = await minted.json();
		expect(code.code).toMatch(/^AIR-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
		expect(code.maxUses).toBe(1);

		// Claims stay gated while the fee is unpaid.
		const gated = await app.request(
			"/airside/claims",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		expect(gated.status).toBe(402);

		// A wrong code is rejected; the right one clears the fee.
		const wrong = await app.request(
			`/airside/companies/${company.id}/invite-code`,
			json(cookie, { code: "AIR-NOPE-NOPE" }),
		);
		expect(wrong.status).toBe(400);
		const redeemed = await app.request(
			`/airside/companies/${company.id}/invite-code`,
			json(cookie, { code: code.code.toLowerCase() }),
		);
		expect(redeemed.status).toBe(200);

		const companies = await app.request("/airside/companies", {
			headers: { Cookie: cookie },
		});
		expect((await companies.json()).companies[0]).toMatchObject({
			paymentStatus: "paid",
			listingInviteCodeUsed: true,
			listingFeeAmount: null,
		});
		const claimed = await app.request(
			"/airside/claims",
			json(cookie, { providerCompanyId: company.id, providerId: "mistral" }),
		);
		expect(claimed.status).toBe(201);

		// Re-redeeming on a settled company conflicts.
		const again = await app.request(
			`/airside/companies/${company.id}/invite-code`,
			json(cookie, { code: code.code }),
		);
		expect(again.status).toBe(409);

		// The single use is spent — a second company cannot redeem it.
		const second = await createCompany(cookie, "Mistral EU");
		const exhausted = await app.request(
			`/airside/companies/${second.id}/invite-code`,
			json(cookie, { code: code.code }),
		);
		expect(exhausted.status).toBe(400);

		// The admin listing shows usage and the redeeming company.
		const listed = await app.request("/admin/airside/invite-codes", {
			headers: { Cookie: cookie },
		});
		const listedBody = await listed.json();
		expect(listedBody.codes[0]).toMatchObject({
			code: code.code,
			usedCount: 1,
			redeemedBy: [expect.objectContaining({ name: "Mistral Ops" })],
		});

		// A revoked code stops redeeming even with uses left.
		const minted2 = await app.request(
			"/admin/airside/invite-codes",
			json(cookie, { maxUses: 5 }),
		);
		const code2 = (await minted2.json()).code;
		const revoked = await app.request(
			`/admin/airside/invite-codes/${code2.id}/revoke`,
			json(cookie),
		);
		expect(revoked.status).toBe(200);
		const afterRevoke = await app.request(
			`/airside/companies/${second.id}/invite-code`,
			json(cookie, { code: code2.code }),
		);
		expect(afterRevoke.status).toBe(400);
	});

	it.each([false, true])(
		"rolls back a failed crew email and allows retry (existing account: %s)",
		async (existing) => {
			await setUserEmail("ops@mistral.ai");
			const company = await createCompany(cookie);
			const email = "copilot@mistral.ai";
			if (existing) {
				await createSecondUser(email);
			}
			vi.mocked(emailUtils.sendTransactionalEmail).mockRejectedValueOnce(
				new Error("Delivery failed"),
			);
			const invite = () =>
				app.request(
					`/airside/companies/${company.id}/members`,
					json(cookie, { email }),
				);
			const failed = await invite();
			expect(failed.status).toBe(503);
			const crew = await app.request(
				`/airside/companies/${company.id}/members`,
				{ headers: { Cookie: cookie } },
			);
			const body = await crew.json();
			expect(body.members).toHaveLength(1);
			expect(body.invites).toHaveLength(0);
			expect((await invite()).status).toBe(201);
			expect(emailUtils.sendTransactionalEmail).toHaveBeenCalledTimes(2);
		},
	);

	it("adds an existing account to the crew once its email is verified", async () => {
		vi.stubEnv("HOSTED", "true");
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		const teammateCookie = await createSecondUser("pilot@mistral.ai");
		const teammateCompanies = async (session: string) => {
			const response = await app.request("/airside/companies", {
				headers: { Cookie: session },
			});
			return ((await response.json()) as { companies: unknown[] }).companies;
		};
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.email, "pilot@mistral.ai"));

		const invited = await app.request(
			`/airside/companies/${company.id}/members`,
			json(cookie, { email: "pilot@mistral.ai" }),
		);

		expect(invited.status).toBe(201);
		expect(await invited.json()).toMatchObject({
			member: null,
			invite: { email: "pilot@mistral.ai" },
		});
		expect(emailUtils.sendTransactionalEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				to: "pilot@mistral.ai",
				text: expect.stringMatching(
					/Sign in and verify your email[^]*\/login[^]*Reset its password, which also verifies your email[^]*\/forgot-password/,
				),
			}),
		);
		expect(await teammateCompanies(teammateCookie)).toHaveLength(0);

		const { secret } = await apiAuth.$context;
		const token = await createEmailVerificationToken(
			secret,
			"pilot@mistral.ai",
		);
		const confirmed = await app.request(`/auth/verify-email?token=${token}`);
		expect(confirmed.status).toBe(200);
		const signedInAgain = await signInSecondUser("pilot@mistral.ai");
		expect(await teammateCompanies(signedInAgain)).toHaveLength(1);
	});

	it("does not promise a blocked account that a reset verifies it", async () => {
		vi.stubEnv("HOSTED", "true");
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await createSecondUser("pilot@mistral.ai");
		await db
			.update(tables.user)
			.set({ emailVerified: false, status: "deactivated" })
			.where(eq(tables.user.email, "pilot@mistral.ai"));

		const invited = await app.request(
			`/airside/companies/${company.id}/members`,
			json(cookie, { email: "pilot@mistral.ai" }),
		);

		expect(invited.status).toBe(201);
		expect(emailUtils.sendTransactionalEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				to: "pilot@mistral.ai",
				text: expect.stringContaining("Reset its password, then sign in:"),
			}),
		);
	});

	describe("crew invites on a self-hosted install", () => {
		beforeEach(async () => {
			vi.stubEnv("HOSTED", undefined);
			vi.stubEnv("ADMIN_VIEWER_EMAILS", "tower@mistral.ai");
			await setUserEmail("ops@mistral.ai");
		});

		const createUnverifiedUser = async (email: string) => {
			const teammateCookie = await createSecondUser(email);
			await db
				.update(tables.user)
				.set({ emailVerified: false })
				.where(eq(tables.user.email, email));
			return teammateCookie;
		};

		it.each([
			["pilot@mistral.ai", true],
			["tower@mistral.ai", false],
		])("adds the account of %s at once: %s", async (email, joins) => {
			const company = await createCompany(cookie);
			await createUnverifiedUser(email);

			const invited = await app.request(
				`/airside/companies/${company.id}/members`,
				json(cookie, { email }),
			);

			expect(invited.status).toBe(201);
			const { member, invite } = await invited.json();
			expect(member?.email).toBe(joins ? email : undefined);
			expect(invite?.email).toBe(joins ? undefined : email);
			const mail = vi.mocked(emailUtils.sendTransactionalEmail).mock
				.lastCall?.[0].text;
			expect(mail?.includes("Reset its password, then sign in")).toBe(!joins);
			expect(mail).not.toContain("also verifies");
		});

		it.each([
			["pilot@mistral.ai", 1],
			["tower@mistral.ai", 0],
		])("settles an earlier invite of %s: %i", async (email, count) => {
			const company = await createCompany(cookie);
			await app.request(
				`/airside/companies/${company.id}/members`,
				json(cookie, { email }),
			);
			const teammateCookie = await createUnverifiedUser(email);

			const response = await app.request("/airside/companies", {
				headers: { Cookie: teammateCookie },
			});

			expect((await response.json()).companies).toHaveLength(count);
		});
	});

	it("manages the crew: invites, cap, domain rule, removal", async () => {
		await setUserEmail("ops@mistral.ai");
		const company = await createCompany(cookie);
		await claimProvider(cookie, company.id);

		// A teammate with an existing account attaches immediately.
		const teammateCookie = await createSecondUser("pilot@mistral.ai");
		const direct = await app.request(
			`/airside/companies/${company.id}/members`,
			json(cookie, { email: "Pilot@mistral.ai" }),
		);
		expect(direct.status).toBe(201);
		const directBody = await direct.json();
		expect(directBody.member).toMatchObject({
			email: "pilot@mistral.ai",
			role: "member",
		});
		expect(directBody.invite).toBeNull();
		expect(emailUtils.sendTransactionalEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				to: "pilot@mistral.ai",
				strict: true,
				text: expect.stringContaining("/login"),
			}),
		);

		// The teammate sees the company; a stranger's crew endpoints 404.
		const theirCompanies = await app.request("/airside/companies", {
			headers: { Cookie: teammateCookie },
		});
		expect((await theirCompanies.json()).companies).toHaveLength(1);

		// Members cannot invite — owners only.
		const memberInvite = await app.request(
			`/airside/companies/${company.id}/members`,
			json(teammateCookie, { email: "third@mistral.ai" }),
		);
		expect(memberInvite.status).toBe(403);

		// Off-domain invites are refused.
		const offDomain = await app.request(
			`/airside/companies/${company.id}/members`,
			json(cookie, { email: "friend@gmail.com" }),
		);
		expect(offDomain.status).toBe(400);

		// An unknown email becomes a pending invite…
		const invited = await app.request(
			`/airside/companies/${company.id}/members`,
			json(cookie, { email: "copilot@mistral.ai" }),
		);
		expect(invited.status).toBe(201);
		const invitedBody = await invited.json();
		expect(invitedBody.member).toBeNull();
		expect(invitedBody.invite).toMatchObject({ email: "copilot@mistral.ai" });
		expect(emailUtils.sendTransactionalEmail).toHaveBeenLastCalledWith(
			expect.objectContaining({
				to: "copilot@mistral.ai",
				strict: true,
				subject: "You've been invited to Mistral Ops on AirSide",
				text: expect.stringContaining("/signup"),
			}),
		);
		expect(emailUtils.sendTransactionalEmail).toHaveBeenCalledTimes(2);
		// …and inviting the same address twice conflicts.
		expect(
			(
				await app.request(
					`/airside/companies/${company.id}/members`,
					json(cookie, { email: "copilot@mistral.ai" }),
				)
			).status,
		).toBe(409);

		// The invitee signs up later and is attached on their first listing.
		const copilotCookie = await createSecondUser("copilot@mistral.ai");
		const attached = await app.request("/airside/companies", {
			headers: { Cookie: copilotCookie },
		});
		expect((await attached.json()).companies).toHaveLength(1);

		const crew = await app.request(`/airside/companies/${company.id}/members`, {
			headers: { Cookie: cookie },
		});
		const crewBody = await crew.json();
		expect(crewBody.viewerRole).toBe("owner");
		expect(crewBody.limit).toBe(10);
		expect(crewBody.members).toHaveLength(3);
		expect(crewBody.invites).toHaveLength(0);

		// The cap counts members plus pending invites.
		for (let i = 0; i < 7; i++) {
			const fill = await app.request(
				`/airside/companies/${company.id}/members`,
				json(cookie, { email: `crew${i}@mistral.ai` }),
			);
			expect(fill.status).toBe(201);
		}
		const overflow = await app.request(
			`/airside/companies/${company.id}/members`,
			json(cookie, { email: "one-too-many@mistral.ai" }),
		);
		expect(overflow.status).toBe(400);

		// Members see the pending count but not invitee emails.
		const memberCrew = await app.request(
			`/airside/companies/${company.id}/members`,
			{ headers: { Cookie: teammateCookie } },
		);
		expect(memberCrew.status).toBe(200);
		const memberCrewBody = await memberCrew.json();
		expect(memberCrewBody.viewerRole).toBe("member");
		expect(memberCrewBody.invites).toEqual([]);
		expect(memberCrewBody.pendingInviteCount).toBe(7);
		expect(JSON.stringify(memberCrewBody)).not.toContain("crew0@mistral.ai");

		// Owners can revoke pending invites and remove members — not owners.
		const crewNow = await app.request(
			`/airside/companies/${company.id}/members`,
			{ headers: { Cookie: cookie } },
		);
		const crewNowBody = await crewNow.json();
		const pendingInvite = crewNowBody.invites[0];
		const revoked = await app.request(
			`/airside/companies/${company.id}/invites/${pendingInvite.id}`,
			{ method: "DELETE", headers: { Cookie: cookie } },
		);
		expect(revoked.status).toBe(200);
		const pilot = crewNowBody.members.find(
			(m: { email: string }) => m.email === "pilot@mistral.ai",
		);
		const removed = await app.request(
			`/airside/companies/${company.id}/members/${pilot.id}`,
			{ method: "DELETE", headers: { Cookie: cookie } },
		);
		expect(removed.status).toBe(200);
		const owner = crewNowBody.members.find(
			(m: { role: string }) => m.role === "owner",
		);
		const ownerRemoval = await app.request(
			`/airside/companies/${company.id}/members/${owner.id}`,
			{ method: "DELETE", headers: { Cookie: cookie } },
		);
		expect(ownerRemoval.status).toBe(400);

		// The removed teammate no longer sees the company.
		const afterRemoval = await app.request("/airside/companies", {
			headers: { Cookie: teammateCookie },
		});
		expect((await afterRemoval.json()).companies).toHaveLength(0);
	});
});
async function seedCarrierKey(
	claimId: string,
	providerId: string,
	token = "carrier-provider-key",
) {
	const id = `carrier-key-${crypto.randomUUID()}`;
	await db.insert(tables.providerKey).values({
		id,
		provider: providerId,
		managed: true,
		carrierSubmitted: true,
		...encryptProviderKeyForStorage(token, id, null),
	});
	await db
		.update(tables.providerClaim)
		.set({ providerKeyId: id })
		.where(eq(tables.providerClaim.id, claimId));
	return id;
}
async function verificationIdentity(
	providerId: string,
	modelName = "fixture-model",
) {
	const claim = await db.query.providerClaim.findFirst({
		where: { providerId: { eq: providerId }, status: { eq: "active" } },
	});
	if (!claim?.providerKeyId && !claim?.pendingProviderKeyId) {
		return {};
	}
	const credential = await resolveVerificationCredential(
		{ providerId, modelName } as Parameters<
			typeof resolveVerificationCredential
		>[0],
		claim,
	);
	return {
		providerKeyId: credential.providerKeyId,
		credentialFingerprint: credential.credentialFingerprint,
	};
}
