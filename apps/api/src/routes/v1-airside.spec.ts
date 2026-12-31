import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import { AIRSIDE_ERRORS } from "@/lib/airside-errors.js";
import { publicIncidents, publicStats } from "@/lib/airside-public-traffic.js";
import {
	publicApproval,
	publicPreflight,
	publicProvider,
} from "@/lib/airside-public.js";
import { resolveVerificationCredential } from "@/lib/model-verification.js";
import { AIRSIDE_API_PATH, v1Airside } from "@/routes/v1-airside.js";
import {
	secretsOf,
	seedAirsideCompany,
	seedAirsideKey,
	seedTraffic,
	type SeededCompany,
	setAutoApprove,
} from "@/testing-airside.js";
import { buildPdf } from "@/testing-pdf.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as discordUtils from "@/utils/discord.js";

import { db, eq, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

const OWNER_ID = "test-user-id";
const OTHER_OWNER_ID = "other-owner-id";

let cookie: string;
let own: SeededCompany;
let other: SeededCompany;

async function call(
	token: string | undefined,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
) {
	return await app.request(`${AIRSIDE_API_PATH}${path}`, {
		method: method.toUpperCase(),
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
			...headers,
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

async function newestWrite() {
	return (await db.query.providerCompanyApiWrite.findFirst({
		orderBy: { createdAt: "desc" },
	}))!;
}

beforeEach(async () => {
	vi.spyOn(discordUtils, "notifyAirsideFiling").mockResolvedValue(undefined);
	vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
	cookie = await createTestUser();
	await db.insert(tables.user).values({
		id: OTHER_OWNER_ID,
		name: "Other Owner",
		email: "other@example.com",
		emailVerified: true,
	});
	own = await seedAirsideCompany({ ownerId: OWNER_ID, providerId: "mistral" });
	other = await seedAirsideCompany({
		ownerId: OTHER_OWNER_ID,
		providerId: "groq",
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await deleteAll();
});

const failedPreflight = (text: string) =>
	publicPreflight({
		id: "run",
		status: "failed",
		checks: [
			{
				id: "basic",
				label: "Basic completion",
				status: "failed",
				feedback: text,
				optionalWarnings: [text],
			},
		],
		summary: text,
		demotedCapabilities: null,
		createdAt: "",
		startedAt: null,
		completedAt: null,
	});

/** The largest number, which stands for every stored price beyond it. */
const HUGEST = `17976931348623157${"0".repeat(292)}`;
const HUGEST_PER_MILLION = `${HUGEST}000000`;

const PRICES = { inputPerMillion: "0.4", outputPerMillion: "1.2" };

/**
 * How each operation is aimed at another company's data. "404" must be refused
 * like a missing resource; "own" must answer without a trace of that company.
 * A new operation fails the test below until it is classified here.
 */
const FOREIGN: Record<
	string,
	(foreign: SeededCompany) => {
		path: string;
		body?: unknown;
		answer: "404" | "own";
	}
> = {
	airside_key_retrieve: () => ({ path: "/key", answer: "own" }),
	airside_providers_list: () => ({ path: "/providers", answer: "own" }),
	airside_providers_retrieve: ({ providerId }) => ({
		path: `/providers/${providerId}`,
		answer: "404",
	}),
	airside_preflights_create: ({ providerId }) => ({
		path: "/preflights",
		body: { providerId, modelId: "stolen-1", pricing: PRICES },
		answer: "404",
	}),
	airside_preflights_retrieve: ({ preflightId }) => ({
		path: `/preflights/${preflightId}`,
		answer: "404",
	}),
	airside_models_list: ({ providerId }) => ({
		path: `/models?providerId=${providerId}`,
		answer: "own",
	}),
	airside_models_retrieve: ({ listingId }) => ({
		path: `/models/${listingId}`,
		answer: "404",
	}),
	airside_models_create: ({ providerId, preflightId }) => ({
		path: "/models",
		body: {
			providerId,
			preflightId,
			modelId: "stolen-1",
			family: "example",
			pricing: PRICES,
		},
		answer: "404",
	}),
	airside_models_update: ({ listingId }) => ({
		path: `/models/${listingId}`,
		body: { description: "Changed" },
		answer: "404",
	}),
	airside_models_image_limit_update: ({ listingId }) => ({
		path: `/models/${listingId}/image-limit`,
		body: { maxChatInputImages: null },
		answer: "404",
	}),
	airside_models_delete: ({ listingId }) => ({
		path: `/models/${listingId}`,
		answer: "404",
	}),
	airside_models_pause: ({ listingId }) => ({
		path: `/models/${listingId}/pause`,
		answer: "404",
	}),
	airside_models_resume: ({ listingId }) => ({
		path: `/models/${listingId}/resume`,
		answer: "404",
	}),
	airside_models_relist_create: ({ listingId }) => ({
		path: `/models/${listingId}/relist`,
		answer: "404",
	}),
	airside_models_relist_delete: ({ listingId }) => ({
		path: `/models/${listingId}/relist`,
		answer: "404",
	}),
	airside_models_preflights_list: ({ listingId }) => ({
		path: `/models/${listingId}/preflights`,
		answer: "404",
	}),
	airside_models_preflights_create: ({ listingId }) => ({
		path: `/models/${listingId}/preflights`,
		body: {},
		answer: "404",
	}),
	airside_models_price_filings_create: ({ listingId }) => ({
		path: `/models/${listingId}/price-filings`,
		body: PRICES,
		answer: "404",
	}),
	airside_models_regions_delete: ({ listingId }) => ({
		path: `/models/${listingId}/regions/eu`,
		answer: "404",
	}),
	airside_landing_fees_list: () => ({ path: "/landing-fees", answer: "own" }),
	airside_landing_fee_filings_create: ({ providerId }) => ({
		path: `/providers/${providerId}/landing-fee-filings`,
		body: { landingFee: 0.3, trafficDiscount: 0 },
		answer: "404",
	}),
	airside_filings_list: ({ listingId }) => ({
		path: `/filings?listingId=${listingId}`,
		answer: "own",
	}),
	airside_approval_history_list: () => ({
		path: "/approval-history",
		answer: "own",
	}),
	airside_filings_retrieve: ({ liveFilingId }) => ({
		path: `/filings/${liveFilingId}`,
		answer: "404",
	}),
	airside_stats_retrieve: ({ providerId }) => ({
		path: `/stats?providerId=${providerId}`,
		answer: "404",
	}),
	airside_incidents_list: ({ providerId }) => ({
		path: `/incidents?providerId=${providerId}`,
		answer: "404",
	}),
	airside_incidents_errors_list: ({ providerId }) => ({
		path: `/incidents/errors?providerId=${providerId}`,
		answer: "404",
	}),
	airside_payouts_list: () => ({ path: "/payouts", answer: "own" }),
	airside_payouts_retrieve: ({ payoutId }) => ({
		path: `/payouts/${payoutId}`,
		answer: "404",
	}),
	airside_payouts_report: ({ payoutId }) => ({
		path: `/payouts/${payoutId}/report`,
		answer: "404",
	}),
};

const operations = v1Airside.openAPIRegistry.definitions.flatMap(
	(definition) =>
		definition.type === "route"
			? [
					{
						id: definition.route.operationId ?? definition.route.path,
						method: definition.route.method,
						path: definition.route.path,
						route: definition.route as typeof definition.route & {
							"x-access-level"?: string;
							"x-codeSamples"?: { source: string }[];
						},
					},
				]
			: [],
);

describe("every operation of the public Airside API", () => {
	it("is a documented operation with a company check on file", () => {
		const served = v1Airside.routes
			.filter(({ path }) => !path.endsWith("*"))
			.map(({ method, path }) => `${method} ${path}`)
			.sort();
		const documented = operations
			.map(
				({ method, path }) =>
					`${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ":$1")}`,
			)
			.sort();
		expect([...new Set(served)]).toEqual(documented);
		expect(Object.keys(FOREIGN).sort()).toEqual(
			operations.map(({ id }) => id).sort(),
		);
	});

	it.each(operations)(
		"$id: access level, key and company",
		async ({ id, method, route }) => {
			const access = method === "get" ? "read" : "read_write";
			expect(route["x-access-level"]).toBe(access);
			expect(route["x-codeSamples"]?.[0].source).toMatch(
				/^curl [^<]+(<<JSON[^<]+)?$/,
			);
			const { path, body, answer } = FOREIGN[id](other);

			const anonymous = await call(undefined, method, path, body);
			expect(anonymous.status).toBe(401);
			expect(await anonymous.json()).toMatchObject({
				error: true,
				status: 401,
				code: "invalid_api_key",
				requestId: anonymous.headers.get("x-request-id"),
			});

			const reader = await seedAirsideKey(own, "read");
			const writer = await seedAirsideKey(own);
			if (access === "read_write") {
				const refused = await call(reader.token, method, path, body);
				expect(refused.status).toBe(403);
				expect(await refused.json()).toMatchObject({ code: "read_only_key" });
			}
			const res = await call(writer.token, method, path, body);
			const text = await res.text();
			if (answer === "404") {
				expect(res.status).toBe(404);
				expect(JSON.parse(text)).toMatchObject({ code: "not_found" });
			} else {
				expect(res.status).toBe(200);
			}
			for (const trace of [
				other.id,
				other.providerId,
				other.listingId,
				other.draftId,
				other.modelId,
				other.liveFilingId,
				other.preflightId,
				other.payoutId,
				...secretsOf(other),
			]) {
				expect(text.includes(trace)).toBe(false);
			}
			// The same answer as for something nobody has.
			if (answer === "404") {
				const missing = FOREIGN[id]({
					...other,
					providerId: "no-such-provider",
					listingId: "none",
					liveFilingId: "none",
					payoutId: "none",
					preflightId: "none",
				});
				const nobody = await call(
					writer.token,
					method,
					missing.path,
					missing.body,
				);
				expect(nobody.status).toBe(404);
				expect((await nobody.json()).message).toBe(JSON.parse(text).message);
			}
		},
	);

	it("leaves the other company untouched", async () => {
		const { token } = await seedAirsideKey(own);
		for (const { id, method } of operations) {
			const { path, body } = FOREIGN[id](other);
			await call(token, method, path, body);
		}
		const listing = await db.query.providerDraftModel.findFirst({
			where: { id: { eq: other.listingId } },
			with: { priceFilings: true, modelVerifications: true },
		});
		expect(listing).toMatchObject({
			status: "active",
			description: null,
			pausedAt: null,
			relistRequestedAt: null,
		});
		expect(listing?.priceFilings).toHaveLength(1);
		expect(listing?.modelVerifications).toHaveLength(1);
		expect(
			await db.query.providerRoutingFiling.findMany({
				where: { providerCompanyId: { eq: other.id } },
			}),
		).toEqual([]);
	});

	it("answers an unknown path in its own shape", async () => {
		const { token } = await seedAirsideKey(own);
		const res = await call(token, "get", "/nope");
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ error: true, code: "not_found" });
	});
});

describe("Airside API keys at the door", () => {
	async function refusal(token: string) {
		const res = await call(token, "get", "/models");
		return { status: res.status, code: (await res.json()).code as string };
	}

	it("accepts a live key and records its use", async () => {
		const key = await seedAirsideKey(own, "read");
		const res = await call(key.token, "get", "/key");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			key: { name: "read key", access: "read", expiresAt: null },
			company: { name: `${own.id} Inc` },
		});
		await vi.waitFor(async () => {
			const row = await db.query.providerCompanyApiKey.findFirst({
				where: { id: { eq: key.id } },
			});
			expect(row?.lastUsedAt).not.toBeNull();
		});
	});

	it("refuses unknown, revoked and expired keys", async () => {
		expect(await refusal("llmgair_unknown")).toEqual({
			status: 401,
			code: "invalid_api_key",
		});
		expect(await refusal(own.upstreamKey)).toEqual({
			status: 401,
			code: "invalid_api_key",
		});
		const revoked = await seedAirsideKey(own);
		await db
			.update(tables.providerCompanyApiKey)
			.set({ revokedAt: new Date() })
			.where(eq(tables.providerCompanyApiKey.id, revoked.id));
		expect(await refusal(revoked.token)).toEqual({
			status: 401,
			code: "invalid_api_key",
		});
		const expired = await seedAirsideKey(
			own,
			"read",
			new Date(Date.now() - 1000),
		);
		expect(await refusal(expired.token)).toEqual({
			status: 401,
			code: "api_key_expired",
		});
	});

	it.each([
		[
			"is only a member now",
			() =>
				db
					.update(tables.providerCompanyMember)
					.set({ role: "member" })
					.where(eq(tables.providerCompanyMember.userId, OWNER_ID)),
		],
		[
			"left the company",
			() =>
				db
					.delete(tables.providerCompanyMember)
					.where(eq(tables.providerCompanyMember.userId, OWNER_ID)),
		],
		[
			"was blocked",
			() =>
				db
					.update(tables.user)
					.set({ status: "deactivated" })
					.where(eq(tables.user.id, OWNER_ID)),
		],
		[
			"has an unverified address",
			() =>
				db
					.update(tables.user)
					.set({ emailVerified: false })
					.where(eq(tables.user.id, OWNER_ID)),
		],
		[
			"deleted their account",
			() => db.delete(tables.user).where(eq(tables.user.id, OWNER_ID)),
		],
	])("refuses a key whose creator %s", async (_, change) => {
		const { token } = await seedAirsideKey(own);
		await change();
		expect(await refusal(token)).toEqual({
			status: 403,
			code: "key_creator_not_owner",
		});
	});

	it("stops while the company has no approved provider", async () => {
		const { token } = await seedAirsideKey(own);
		const setStatus = (status: "active" | "revoked") =>
			db
				.update(tables.providerClaim)
				.set({ status })
				.where(eq(tables.providerClaim.id, own.claimId));
		await setStatus("revoked");
		expect(await refusal(token)).toEqual({
			status: 403,
			code: "no_active_provider",
		});
		await setStatus("active");
		expect((await call(token, "get", "/models")).status).toBe(200);
	});

	it("revokes the former owner's keys when ownership moves", async () => {
		const former = await seedAirsideKey(own);
		const res = await app.request(`/admin/airside/companies/${own.id}/owner`, {
			method: "PUT",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({ email: "other@example.com" }),
		});
		expect(res.status).toBe(200);
		// Back in charge, the old key must stay dead.
		await db
			.update(tables.providerCompanyMember)
			.set({ role: "owner" })
			.where(eq(tables.providerCompanyMember.userId, OWNER_ID));
		expect(await refusal(former.token)).toEqual({
			status: 401,
			code: "invalid_api_key",
		});
	});

	it("limits requests per key and says when to come back", async () => {
		const key = await seedAirsideKey(own);
		const first = await call(key.token, "get", "/key");
		expect(first.headers.get("ratelimit-limit")).toBe("120");
		expect(first.headers.get("ratelimit-remaining")).toBe("119");
		await redisClient.set(`airside_api:read:${key.id}`, "120", "EX", 30);
		const limited = await call(key.token, "get", "/key");
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(await limited.json()).toMatchObject({ code: "rate_limit_exceeded" });
		// Another key of the company has its own allowance.
		const second = await seedAirsideKey(own);
		expect((await call(second.token, "get", "/key")).status).toBe(200);
	});

	it("limits wrong keys per address and never a key that works", async () => {
		const { token } = await seedAirsideKey(own);
		const expired = await seedAirsideKey(
			own,
			"read",
			new Date(Date.now() - 1000),
		);
		const from = (address: string, value?: string) =>
			call(value, "get", "/key", undefined, { "X-Forwarded-For": address });
		const counter = "airside_api:wrong_key:203.0.113.7";
		await redisClient.del(counter);
		await from("203.0.113.7");
		await from("203.0.113.7", token);
		expect(await redisClient.get(counter)).toBeNull();

		for (let attempt = 0; attempt < 60; attempt++) {
			const wrong = attempt % 2 ? expired.token : "llmgair_unknown";
			expect((await from("203.0.113.7", wrong)).status).toBe(401);
		}
		expect((await from("203.0.113.7", token)).status).toBe(200);
		for (const wrong of [expired.token, "llmgair_unknown"]) {
			const limited = await from("203.0.113.7", wrong);
			expect(limited.status).toBe(429);
			expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
			expect(await limited.json()).toMatchObject({
				code: "rate_limit_exceeded",
			});
		}
		expect((await from("203.0.113.8", "llmgair_unknown")).status).toBe(401);
		const created = await seedAirsideKey(own);
		expect((await from("203.0.113.7", created.token)).status).toBe(200);
		await from("2001:db8:1:2::1", "llmgair_unknown");
		await from("2001:db8:1:2::2", "llmgair_unknown");
		const network = "airside_api:wrong_key:2001:db8:1:2::/64";
		expect(await redisClient.get(network)).toBe("2");
		await redisClient.del(
			counter,
			network,
			"airside_api:wrong_key:203.0.113.8",
		);
	});

	it("limits writes, error details and preflights apart", async () => {
		const { id, token } = await seedAirsideKey(own);
		await redisClient.set(`airside_api:write:${id}`, "30", "EX", 30);
		const write = await call(token, "post", `/models/${own.listingId}/pause`);
		expect(write.status).toBe(429);
		expect(await db.query.providerCompanyApiWrite.findMany()).toEqual([]);
		await redisClient.del(`airside_api:write:${id}`);
		await redisClient.set(`airside_api:errors:${own.id}`, "10", "EX", 30);
		expect((await call(token, "get", "/incidents/errors")).status).toBe(429);
		expect((await call(token, "get", "/incidents")).status).toBe(200);
		await redisClient.set(`airside_api:preflights:${own.id}`, "100", "EX", 30);
		const preflight = await call(
			token,
			"post",
			`/models/${own.listingId}/preflights`,
			{},
		);
		expect(preflight.status).toBe(429);
	});
});

describe("changes through the public Airside API", () => {
	let token: string;
	let keyId: string;

	beforeEach(async () => {
		({ token, id: keyId } = await seedAirsideKey(own));
	});

	const asStaff = async (path: string) =>
		await (await app.request(path, { headers: { Cookie: cookie } })).json();

	it("files prices for approval, visible in the console and to our admins", async () => {
		const res = await call(
			token,
			"post",
			`/models/${own.listingId}/price-filings`,
			{ ...PRICES, cachedInputPerMillion: "0.04", note: "Cheaper now" },
		);
		expect(res.status).toBe(201);
		const { filing } = await res.json();
		expect(filing).toMatchObject({
			type: "prices",
			status: "pending",
			statusReason: "review_required",
			listingId: own.listingId,
			modelId: own.modelId,
			note: "Cheaper now",
			pricing: {
				inputPerMillion: "0.4",
				outputPerMillion: "1.2",
				cachedInputPerMillion: "0.04",
				perRequest: null,
				regions: [],
			},
		});
		const { model } = await (
			await call(token, "get", `/models/${own.listingId}`)
		).json();
		expect(model.pricing.inputPerMillion).toBe("0.5");
		expect(model.pendingFiling.id).toBe(filing.id);

		const inConsole = await asStaff(
			`/airside/filings?providerCompanyId=${own.id}&status=pending`,
		);
		expect(
			inConsole.items.find(
				(row: { id: string }) => row.id === `price:${filing.id}`,
			),
		).toMatchObject({
			newValue: { inputPrice: "0.4e-6", outputPrice: "1.2e-6" },
			requestedApiKey: "read_write key",
		});
		const inAdmin = await asStaff("/admin/airside/filings?status=pending");
		expect(
			inAdmin.filings.some((row: { id: string }) => row.id === filing.id),
		).toBe(true);
		expect(discordUtils.notifyAirsideFiling).toHaveBeenCalledWith(
			expect.objectContaining({ kind: "update", id: filing.id }),
		);

		expect(await newestWrite()).toMatchObject({
			providerCompanyId: own.id,
			apiKeyId: keyId,
			userId: OWNER_ID,
			action: "models_price_filings_create",
			resourceId: own.listingId,
			filingId: filing.id,
			statusCode: 201,
			requestId: res.headers.get("x-request-id"),
			changes: {
				prices: {
					old: { inputPerMillion: "0.5", outputPerMillion: "1.5" },
					new: { inputPerMillion: "0.4", outputPerMillion: "1.2" },
				},
			},
		});
		const activity = await asStaff(
			`/admin/airside/companies/${own.id}/api-activity`,
		);
		expect(activity.writes[0]).toMatchObject({
			action: "models_price_filings_create",
			filingId: filing.id,
			keyName: "read_write key",
			userEmail: "admin@example.com",
		});
		expect(JSON.stringify(activity).includes(token)).toBe(false);
	});

	it("applies prices at once only for a provider we trust to", async () => {
		await setAutoApprove(own);
		const res = await call(
			token,
			"post",
			`/models/${own.listingId}/price-filings`,
			PRICES,
		);
		expect((await res.json()).filing).toMatchObject({
			status: "approved",
			statusReason: "automatic_approval",
		});
	});

	it.each([
		{ console: true, api: false, inConsole: "approved", inApi: "pending" },
		{ console: true, api: true, inConsole: "approved", inApi: "approved" },
		{ console: false, api: false, inConsole: "pending", inApi: "pending" },
	])(
		"with automatic approval $console and for the API $api: console $inConsole, API $inApi",
		async ({ console: first, api, inConsole, inApi }) => {
			const admin = async (method: string, path: string, body: object) => {
				const res = await app.request(`/admin/airside${path}`, {
					method,
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				expect(res.status, path).toBe(200);
				return await res.json();
			};
			const viaConsole = async (method: string, path: string, body: object) => {
				const res = await app.request(`/airside${path}`, {
					method,
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				expect(res.status, path).toBe(201);
				return (await res.json()).filing.status;
			};
			const viaApi = async (path: string, body: object) => {
				const res = await call(token, "post", path, body);
				expect(res.status, path).toBe(201);
				const { filing } = await res.json();
				expect(filing.statusReason).toBe(
					filing.status === "pending"
						? "review_required"
						: "automatic_approval",
				);
				return filing;
			};
			const { claim } = await admin(
				"PATCH",
				`/claims/${own.claimId}/settings`,
				{
					...(first ? { autoApproveFares: true } : {}),
					autoApproveApiFares: api,
				},
			);
			expect(claim).toMatchObject({
				autoApproveFares: first,
				autoApproveApiFares: api,
			});
			const { provider } = await (
				await call(token, "get", "/providers/mistral")
			).json();
			expect(provider).toMatchObject({
				autoApprovesPrices: first,
				autoApprovesApiPrices: first && api,
			});

			const price = await viaApi(
				`/models/${own.listingId}/price-filings`,
				PRICES,
			);
			expect(price.status).toBe(inApi);
			const { model } = await (
				await call(token, "get", `/models/${own.listingId}`)
			).json();
			expect(model.pricing.inputPerMillion).toBe(
				inApi === "approved" ? "0.4" : "0.5",
			);
			const fee = await viaApi("/providers/mistral/landing-fee-filings", {
				landingFee: 0.3,
				trafficDiscount: 0,
			});
			expect(fee.status).toBe(inApi);
			if (inApi === "pending") {
				await admin("POST", `/filings/${price.id}/reject`, {});
				await admin("POST", `/routing-filings/${fee.id}/reject`, {});
			}

			expect(
				await viaConsole("POST", `/models/${own.listingId}/price-filings`, {
					inputPrice: "0.3e-6",
					outputPrice: "1e-6",
				}),
			).toBe(inConsole);
			expect(
				await viaConsole("PUT", "/routing-settings/mistral", {
					providerCompanyId: own.id,
					discountPercent: 0,
					marginPercent: 0.4,
				}),
			).toBe(inConsole);
		},
	);

	it("turns the API switch off together with the first one", async () => {
		await setAutoApprove(own);
		const save = async (body: object) => {
			const res = await app.request(
				`/admin/airside/claims/${own.claimId}/settings`,
				{
					method: "PATCH",
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				},
			);
			expect(res.status).toBe(200);
			return (await res.json()).claim;
		};
		expect(await save({ autoApproveFares: false })).toMatchObject({
			autoApproveFares: false,
			autoApproveApiFares: false,
		});
		expect(await save({ autoApproveFares: true })).toMatchObject({
			autoApproveFares: true,
			autoApproveApiFares: false,
		});
	});

	it("does not take the API switch while the first one is off", async () => {
		for (const body of [
			{ autoApproveApiFares: true },
			{ autoApproveFares: false, autoApproveApiFares: true },
		]) {
			const res = await app.request(
				`/admin/airside/claims/${own.claimId}/settings`,
				{
					method: "PATCH",
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				},
			);
			expect(res.status).toBe(409);
		}
		expect(
			await db.query.providerClaim.findFirst({
				where: { id: { eq: own.claimId } },
			}),
		).toMatchObject({ autoApproveFares: false, autoApproveApiFares: false });
	});

	it("records who of us changed the switches, for our admins only", async () => {
		await db
			.update(tables.providerClaim)
			.set({ autoApproveFares: true })
			.where(eq(tables.providerClaim.id, own.claimId));
		const res = await app.request(
			`/admin/airside/claims/${own.claimId}/settings`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ autoApproveApiFares: true }),
			},
		);
		expect(res.status).toBe(200);
		const row = await db.query.providerApprovalHistory.findFirst({
			where: { type: { eq: "carrier_settings" } },
		});
		expect(row).toMatchObject({
			decidedByUserId: OWNER_ID,
			oldValue: { automaticApiFareApproval: false },
			newValue: { automaticApiFareApproval: true },
		});
		const inApi = await (
			await call(token, "get", "/approval-history?type=provider_settings")
		).text();
		const inConsole = await (
			await app.request(
				`/airside/filings?providerCompanyId=${own.id}&type=carrier_settings`,
				{ headers: { Cookie: cookie } },
			)
		).text();
		expect(JSON.parse(inApi).approvals).toMatchObject([
			{
				decidedBy: "LLM Gateway",
				oldValue: { autoApprovesApiPrices: false },
				newValue: { autoApprovesApiPrices: true },
			},
		]);
		for (const text of [inApi, inConsole]) {
			expect(text).toContain("LLM Gateway");
			expect(text).not.toContain(OWNER_ID);
			expect(text).not.toContain("admin@example.com");
		}
	});

	it("does not file twice when a request is repeated", async () => {
		await setAutoApprove(own);
		const path = `/models/${own.listingId}/price-filings`;
		const headers = { "Idempotency-Key": "retry-1" };
		const first = await call(token, "post", path, PRICES, headers);
		const again = await call(token, "post", path, PRICES, headers);
		expect(first.status).toBe(201);
		expect(again.status).toBe(201);
		expect(first.headers.get("idempotency-replayed")).toBeNull();
		expect(again.headers.get("idempotency-replayed")).toBe("true");
		expect(await again.json()).toEqual(await first.json());
		const filings = await db.query.providerPriceFiling.findMany({
			where: { draftModelId: { eq: own.listingId } },
		});
		expect(filings).toHaveLength(2);
		expect(await db.query.providerCompanyApiWrite.findMany()).toHaveLength(1);

		const reused = await call(
			token,
			"post",
			path,
			{ ...PRICES, inputPerMillion: "0.3" },
			headers,
		);
		expect(reused.status).toBe(422);
		expect(await reused.json()).toMatchObject({
			code: "idempotency_key_reused",
		});
		// Another key of the company has its own values.
		const second = await seedAirsideKey(own);
		const other = await call(second.token, "post", path, PRICES, headers);
		expect(other.headers.get("idempotency-replayed")).toBeNull();
	});

	it("runs two copies of a request at the same time once", async () => {
		await setAutoApprove(own);
		const path = `/models/${own.listingId}/price-filings`;
		const headers = { "Idempotency-Key": "race-1" };
		const answers = await Promise.all(
			[1, 2, 3].map(() => call(token, "post", path, PRICES, headers)),
		);
		expect(
			answers.every((res) => res.status === 201 || res.status === 409),
		).toBe(true);
		expect(
			await db.query.providerPriceFiling.findMany({
				where: { draftModelId: { eq: own.listingId } },
			}),
		).toHaveLength(2);
	});

	it("does not run a request again when its answer was lost", async () => {
		const path = `/models/${own.listingId}`;
		const headers = { "Idempotency-Key": "lost-1" };
		const { set } = redisClient;
		vi.spyOn(redisClient, "set").mockImplementation(((
			...args: Parameters<typeof set>
		) =>
			String(args[1]).includes('"answer"')
				? Promise.reject(new Error("down"))
				: set.apply(redisClient, args)) as typeof set);
		const first = await call(token, "patch", path, { maxRpm: 60 }, headers);
		expect(first.status).toBe(200);
		const [slot] = await redisClient.keys(`airside_api:idempotency:${keyId}:*`);
		expect(await redisClient.ttl(slot)).toBeGreaterThan(86_000);
		await call(token, "patch", path, { maxRpm: null });
		const late = await call(token, "patch", path, { maxRpm: 60 }, headers);
		expect(late.status).toBe(409);
		expect(await late.json()).toMatchObject({
			code: "idempotency_in_progress",
		});
	});

	it("lets a refused request be sent again with the same value", async () => {
		const path = `/models/${own.draftId}/price-filings`;
		const headers = { "Idempotency-Key": "refused-1" };
		expect((await call(token, "post", path, PRICES, headers)).status).toBe(409);
		await db
			.update(tables.providerPriceFiling)
			.set({ status: "rejected" })
			.where(eq(tables.providerPriceFiling.id, own.draftFilingId));
		expect((await call(token, "post", path, PRICES, headers)).status).toBe(201);
	});

	it("files metadata of a live model and edits a draft in place", async () => {
		const live = await call(token, "patch", `/models/${own.listingId}`, {
			description: "Fast",
			maxRpm: 60,
		});
		const { model } = await live.json();
		expect(model.description).toBeNull();
		expect(model.pendingFiling).toMatchObject({
			type: "model_details",
			status: "pending",
			pricing: null,
			changes: { description: "Fast", maxRpm: 60 },
		});
		expect(await newestWrite()).toMatchObject({
			filingId: model.pendingFiling.id,
			changes: {
				description: { old: null, new: "Fast" },
				maxRpm: { old: null, new: 60 },
			},
		});
		const draft = await call(token, "patch", `/models/${own.draftId}`, {
			description: "Draft",
		});
		expect((await draft.json()).model.description).toBe("Draft");
	});

	it("asks for a preflight before a model claims more", async () => {
		const res = await call(token, "patch", `/models/${own.listingId}`, {
			vision: true,
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			code: "preflight_required",
			message:
				"Run a preflight of the model with these capabilities and let it pass first.",
		});
		expect((await newestWrite()).statusCode).toBe(409);
	});

	it.each([
		["status", { status: "active" }],
		["billing mode", { billingMode: "payout" }],
		["company", { providerCompanyId: "x" }],
		["certification", { certified: true }],
		["prices", { pricing: PRICES }],
	])("refuses %s in a model change", async (_, body) => {
		const res = await call(token, "patch", `/models/${own.listingId}`, body);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid_request" });
	});

	it("submits a new model with its preflight, as a draft under review", async () => {
		const claim = await db.query.providerClaim.findFirst({
			where: { id: { eq: own.claimId } },
		});
		const credential = await resolveVerificationCredential(
			{ providerId: "mistral", modelName: "api-made-1" } as Parameters<
				typeof resolveVerificationCredential
			>[0],
			claim!,
		);
		const preflightBody = {
			providerId: "mistral",
			modelId: "api-made-1",
			contextSize: 128_000,
			pricing: PRICES,
		};
		const queued = await call(token, "post", "/preflights", preflightBody);
		expect(queued.status).toBe(202);
		const { preflight } = await queued.json();
		expect(preflight.status).toBe("queued");
		const submit = () =>
			call(token, "post", "/models", {
				...preflightBody,
				preflightId: preflight.id,
				family: "example",
			});
		expect((await submit()).status).toBe(409);
		const row = await db.query.providerModelVerification.findFirst({
			where: { id: { eq: preflight.id } },
		});
		await db
			.update(tables.providerModelVerification)
			.set({
				status: "passed",
				target: {
					...row!.target,
					gatewayExecutionVersion: 1,
					providerKeyId: credential.providerKeyId,
					credentialFingerprint: credential.credentialFingerprint,
				},
				checks: ["basic", "message_content", "post_quantum_tls"].map((id) => ({
					id,
					label: id,
					status: "passed" as const,
				})),
			})
			.where(eq(tables.providerModelVerification.id, preflight.id));
		const created = await submit();
		expect(created.status).toBe(201);
		const { model } = await created.json();
		expect(model).toMatchObject({
			modelId: "api-made-1",
			status: "draft",
			pricing: null,
			pendingFiling: { type: "new_model", status: "pending" },
		});
		expect(await newestWrite()).toMatchObject({
			action: "models_create",
			resourceId: model.id,
			filingId: model.pendingFiling.id,
		});
	});

	it("pauses, resumes and delists at once", async () => {
		const path = `/models/${own.listingId}`;
		const paused = await call(token, "post", `${path}/pause`);
		expect((await paused.json()).model.pausedAt).not.toBeNull();
		expect((await newestWrite()).changes).toEqual({
			paused: { old: false, new: true },
		});
		const again = await call(token, "post", `${path}/pause`);
		expect(again.status).toBe(409);
		expect(await again.json()).toMatchObject({ code: "already_paused" });
		// Nothing changed, and the log does not claim it did.
		expect((await newestWrite()).changes).toEqual({});
		const resumed = await call(token, "post", `${path}/resume`);
		expect((await resumed.json()).model.pausedAt).toBeNull();
		const removed = await call(token, "delete", path);
		expect(await removed.json()).toEqual({ status: "delisted" });
		expect((await call(token, "post", `${path}/relist`)).status).toBe(409);
	});

	it("files a landing fee without touching the live one", async () => {
		const path = "/providers/mistral/landing-fee-filings";
		const res = await call(token, "post", path, {
			landingFee: 0.3,
			trafficDiscount: 0.1,
		});
		expect(res.status).toBe(201);
		expect((await res.json()).filing).toMatchObject({
			type: "landing_fee",
			status: "pending",
			landingFee: 0.3,
			trafficDiscount: 0.1,
		});
		const fees = await (await call(token, "get", "/landing-fees")).json();
		expect(fees.providers[0]).toMatchObject({
			providerId: "mistral",
			landingFee: 0.2,
			trafficDiscount: 0,
			pendingFiling: { landingFee: 0.3 },
		});
		expect((await newestWrite()).changes).toEqual({
			landingFee: { old: 0.2, new: 0.3 },
			trafficDiscount: { old: 0, new: 0.1 },
		});
		const tooHigh = await call(token, "post", path, {
			landingFee: 0.99,
			trafficDiscount: 0,
		});
		expect(tooHigh.status).toBe(400);
	});

	it("pages through filings of both kinds without gaps or repeats", async () => {
		const createdAt = new Date("2026-12-01T00:00:00Z");
		await db.insert(tables.providerPriceFiling).values(
			[1, 2, 3].map((n) => ({
				id: `price-${n}`,
				draftModelId: own.listingId,
				providerCompanyId: own.id,
				inputPrice: "1e-6",
				outputPrice: "1e-6",
				status: "approved" as const,
				createdAt,
			})),
		);
		await db.insert(tables.providerRoutingFiling).values(
			[1, 2, 3].map((n) => ({
				id: `fee-${n}`,
				providerCompanyId: own.id,
				providerId: "mistral",
				discountPercent: "0",
				marginPercent: "0.3",
				status: "approved" as const,
				createdAt,
			})),
		);
		const seen: string[] = [];
		let cursor: string | null = "";
		while (cursor !== null) {
			const page = await (
				await call(
					token,
					"get",
					`/filings?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
				)
			).json();
			seen.push(...page.filings.map(({ id }: { id: string }) => id));
			cursor = page.pagination.nextCursor;
		}
		expect(seen).toHaveLength(8);
		expect(new Set(seen).size).toBe(8);
		expect(seen.slice(2)).toEqual([
			"price-3",
			"price-2",
			"price-1",
			"fee-3",
			"fee-2",
			"fee-1",
		]);
		const fees = await (
			await call(token, "get", "/filings?type=landing_fee")
		).json();
		expect(fees.filings).toHaveLength(3);
		const broken = await call(token, "get", "/filings?cursor=nope");
		expect(broken.status).toBe(400);
	});

	it.each([
		[
			"a price that takes megabytes to write out",
			{ inputPerMillion: "1e-10000000" },
		],
		["a price without end", { inputPerMillion: "1".repeat(41) }],
		["an infinite price", { inputPerMillion: "1e999" }],
		["a negative price", { inputPerMillion: "-1" }],
		["a price too small to store", { inputPerMillion: "1e-98" }],
		["a price too long to store", { inputPerMillion: `0.${"1".repeat(38)}` }],
	])("refuses %s", async (_, price) => {
		const res = await call(
			token,
			"post",
			`/models/${own.listingId}/price-filings`,
			{ ...PRICES, ...price },
		);
		expect(res.status).toBe(400);
	});

	it.each([
		["a tiny exponent", "1e-100000000", "0", "0"],
		["a huge exponent", "1e100000000", HUGEST, HUGEST_PER_MILLION],
		["endless digits", "1".repeat(200_000), HUGEST, HUGEST_PER_MILLION],
		["endless decimals", `0.5${"0".repeat(200_000)}1`, "0.5", "500000"],
	])(
		"reads a price stored with %s in normal time and memory",
		async (_, stored, perRequest, perMillion) => {
			const prices = {
				inputPrice: stored,
				outputPrice: stored,
				cachedInputPrice: stored,
				requestPrice: stored,
			};
			for (const id of [own.liveFilingId, own.draftFilingId]) {
				await db
					.update(tables.providerPriceFiling)
					.set({
						...prices,
						regionPrices: [{ region: "eu", ...prices }],
						historyOldValue: prices,
					})
					.where(eq(tables.providerPriceFiling.id, id));
			}
			await db
				.update(tables.providerModelVerification)
				.set({
					target: sql`${tables.providerModelVerification.target} || ${JSON.stringify({ pricing: prices })}::jsonb`,
				})
				.where(eq(tables.providerModelVerification.id, own.preflightId));

			const cpu = process.cpuUsage();
			const peakKb = process.resourceUsage().maxRSS;
			const read = async (path: string) => {
				const res = await call(token, "get", path);
				const text = await res.text();
				expect(res.status, path).toBe(200);
				expect(text.length, path).toBeLessThan(50_000);
				return JSON.parse(text);
			};
			const shown = {
				inputPerMillion: perMillion,
				outputPerMillion: perMillion,
				cachedInputPerMillion: perMillion,
				perRequest,
			};
			const pricing = { ...shown, regions: [{ region: "eu", ...shown }] };

			const { models } = await read("/models");
			const byId = (id: string) =>
				models.find((model: { id: string }) => model.id === id);
			expect(byId(own.listingId).pricing).toEqual(pricing);
			expect(byId(own.draftId).pendingFiling.pricing).toEqual(pricing);
			const { model } = await read(`/models/${own.listingId}`);
			expect(model.pricing).toEqual(pricing);
			const draft = await read(`/models/${own.draftId}`);
			expect(draft.model.pendingFiling.pricing).toEqual(pricing);
			const { filings } = await read("/filings");
			expect(filings).toHaveLength(2);
			for (const filing of filings) {
				expect(filing.pricing).toEqual(pricing);
			}
			const { filing } = await read(`/filings/${own.liveFilingId}`);
			expect(filing.pricing).toEqual(pricing);
			const { approvals } = await read("/approval-history?type=new_model");
			expect(approvals).toHaveLength(2);
			for (const approval of approvals) {
				expect(approval.newValue).toEqual({ pricing });
				expect(approval.oldValue).toEqual({
					pricing: { ...shown, regions: [] },
				});
			}
			await read(`/models/${own.listingId}/preflights`);
			await read(`/preflights/${own.preflightId}`);

			expect(process.cpuUsage(cpu).user).toBeLessThan(5_000_000);
			expect(process.resourceUsage().maxRSS - peakKb).toBeLessThan(200_000);
		},
	);

	it.each([
		["0.12345678901234567891", "0.12345678901234567891"],
		["1.5e-30", `0.${"0".repeat(29)}15`],
	])("shows a filed price of %s to its last digit", async (price, shown) => {
		const res = await call(
			token,
			"post",
			`/models/${own.listingId}/price-filings`,
			{ ...PRICES, inputPerMillion: price },
		);
		expect(res.status).toBe(201);
		expect((await res.json()).filing.pricing.inputPerMillion).toBe(shown);
	});

	it("refuses numbers its columns cannot hold", async () => {
		const res = await call(token, "patch", `/models/${own.draftId}`, {
			maxRpm: 3_000_000_000,
		});
		expect(res.status).toBe(400);
	});

	it.each([
		["year zero", ["0000-01-01 00:00:00", "a"]],
		["a day that does not exist", ["2026-02-30 00:00:00", "a"]],
		["a NUL character", ["2026-01-01 00:00:00", "a\u0000"]],
		["another shape", { at: 1 }],
	])("refuses a cursor with %s", async (_, cursor) => {
		const encoded = Buffer.from(JSON.stringify(cursor)).toString("base64url");
		for (const path of ["/models", "/filings", "/payouts"]) {
			const res = await call(token, "get", `${path}?cursor=${encoded}`);
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ code: "invalid_request" });
		}
	});

	it("keeps its error shape for bodies refused before the route", async () => {
		const path = `/models/${own.listingId}`;
		const headers = {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		};
		const send = (body: string, type = "application/json") =>
			app.request(`${AIRSIDE_API_PATH}${path}`, {
				method: "PATCH",
				headers: { ...headers, "Content-Type": type },
				body,
			});
		const cases: [Response, number, string][] = [
			[
				await send(JSON.stringify({ description: "x".repeat(1024 * 1024) })),
				413,
				"request_too_large",
			],
			[
				await send(JSON.stringify({ description: "a\u0000" })),
				400,
				"invalid_request",
			],
			[await send("{"), 400, "invalid_request"],
			[await send('{"maxRpm":60}', "text/plain"), 400, "invalid_request"],
			[
				await app.request(`${AIRSIDE_API_PATH}/models/%00`, { headers }),
				400,
				"invalid_request",
			],
		];
		for (const [res, status, code] of cases) {
			expect(res.status).toBe(status);
			expect(await res.json()).toMatchObject({
				error: true,
				status,
				code,
				requestId: res.headers.get("x-request-id"),
			});
		}
	});

	it("counts only preflights that were queued against the daily limit", async () => {
		const start = () =>
			call(token, "post", `/models/${own.listingId}/preflights`, {});
		expect((await start()).status).toBe(202);
		expect((await start()).status).toBe(409);
		expect(await redisClient.get(`airside_api:preflights:${own.id}`)).toBe("1");
	});

	it("logs the filing a change made or took back, and no other", async () => {
		await call(token, "patch", `/models/${own.draftId}`, { maxRpm: 60 });
		expect((await newestWrite()).filingId).toBeNull();

		const path = `/models/${own.listingId}`;
		const filed = await (
			await call(token, "patch", path, { maxRpm: 60 })
		).json();
		const { id } = filed.model.pendingFiling;
		for (const again of [{}, { maxRpm: 60 }]) {
			await call(token, "patch", path, again);
			expect(await newestWrite()).toMatchObject({
				filingId: null,
				changes: {},
			});
		}
		await call(token, "patch", path, { maxRpm: null });
		expect(await newestWrite()).toMatchObject({
			filingId: id,
			changes: { filing: { old: "pending", new: "withdrawn" } },
		});
	});

	it("changes nothing when a live model gets the same change again", async () => {
		const path = `/models/${own.listingId}`;
		const body = {
			description: "Fast",
			maxRpm: 60,
			supportedToolChoices: ["auto", "none"],
		};
		const patch = async (value: object, headers = {}) =>
			(await (await call(token, "patch", path, value, headers)).json()).model;
		const first = await patch(body);
		const again = await patch(
			Object.fromEntries(Object.entries(body).reverse()),
		);
		expect(again).toEqual(first);
		expect(discordUtils.notifyAirsideFiling).toHaveBeenCalledTimes(1);
		const filings = await (await call(token, "get", "/filings")).json();
		expect(filings.filings).toHaveLength(3);
	});

	it("takes an Idempotency-Key for a change as for a POST", async () => {
		const path = `/models/${own.listingId}`;
		const headers = { "Idempotency-Key": "patch-1" };
		const first = await call(token, "patch", path, { maxRpm: 60 }, headers);
		await call(token, "patch", path, { maxRpm: null });
		// A late repeat of the first request must not file it again.
		const late = await call(token, "patch", path, { maxRpm: 60 }, headers);
		expect(late.headers.get("idempotency-replayed")).toBe("true");
		expect(await late.text()).toBe(await first.text());
		const { model } = await (await call(token, "get", path)).json();
		expect(model.pendingFiling).toBeNull();
		const other = await call(token, "patch", path, { maxRpm: 70 }, headers);
		expect(other.status).toBe(422);
	});

	it("refuses writes while it cannot count them, and still answers reads", async () => {
		vi.spyOn(redisClient, "eval").mockRejectedValue(new Error("down"));
		const path = `/models/${own.listingId}`;
		const write = await call(token, "post", `${path}/pause`);
		expect(write.status).toBe(503);
		expect(await write.json()).toMatchObject({
			code: "temporarily_unavailable",
		});
		const read = await call(token, "get", path);
		expect(read.status).toBe(200);
		expect((await read.json()).model.pausedAt).toBeNull();
	});

	it("names the reason of a refusal in words that need no console", async () => {
		const live = `/models/${own.listingId}`;
		const draft = `/models/${own.draftId}`;
		const fees = "/providers/mistral/landing-fee-filings";
		const code = async (method: string, path: string, body?: unknown) => {
			const res = await call(token, method, path, body);
			const answer = await res.json();
			expect(AIRSIDE_ERRORS).toHaveProperty(answer.code, res.status);
			expect(answer.message).not.toMatch(
				/reload|fare|carrier|settings|verification|mapping|—/i,
			);
			return answer.code;
		};
		expect(await code("post", `${draft}/price-filings`, PRICES)).toBe(
			"filing_pending",
		);
		expect(await code("post", `${live}/resume`)).toBe("not_paused");
		expect(await code("post", `${draft}/pause`)).toBe("model_not_active");
		expect(await code("post", `${live}/relist`)).toBe("model_not_delisted");
		expect(
			await code("put", `${draft}/image-limit`, { maxChatInputImages: 2 }),
		).toBe("invalid_request");
		expect(await code("delete", `${live}/regions/eu`)).toBe("not_found");
		expect(
			await code("post", fees, { landingFee: 0.2, trafficDiscount: 0 }),
		).toBe("no_change");
		const fee = { landingFee: 0.3, trafficDiscount: 0 };
		expect((await call(token, "post", fees, fee)).status).toBe(201);
		expect(await code("post", fees, fee)).toBe("filing_pending");
		await call(token, "post", `${live}/preflights`, {});
		expect(await code("post", `${live}/preflights`, {})).toBe(
			"preflight_running",
		);
		expect(
			await code("post", "/models", {
				providerId: "mistral",
				modelId: own.modelId,
				preflightId: own.preflightId,
				family: "example",
				pricing: PRICES,
			}),
		).toBe("model_exists");
		expect((await call(token, "delete", live)).status).toBe(200);
		expect(await code("patch", live, { maxRpm: 1 })).toBe("model_delisted");
		expect(await code("delete", `${live}/relist`)).toBe("no_relist_request");
		expect(await code("post", `${live}/relist`)).toMatch(/^preflight_/);
		expect(
			await code(
				"get",
				"/approval-history?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z",
			),
		).toBe("invalid_request");
	});

	it("reports traffic with one name for models, windows and money", () => {
		const counts = { requestCount: 3, errorCount: 1, outputTokens: 5 };
		const report = publicStats("7d", {
			days: 7,
			providerIds: ["mistral"],
			totals: {
				...counts,
				cacheCount: 0,
				inputTokens: 4,
				totalTokens: 9,
				cost: 0.1 + 0.2,
			},
			byModel: [
				{
					...counts,
					providerId: "mistral",
					model: "live-1:eu",
					inputTokens: 4,
					cost: 1e-7,
				},
			],
			daily: [{ ...counts, day: "2026-12-01T00:00:00.000Z", cost: 1e21 }],
		});
		expect(report.window).toBe("7d");
		expect(report.totals.billedAmount).toBe("0.3");
		expect(report.models[0]).toMatchObject({
			modelId: "live-1",
			region: "eu",
			billedAmount: "0",
		});
		expect(report.daily[0].billedAmount).toBe(`1${"0".repeat(21)}`);
		const incidents = publicIncidents("3d", {
			windowHours: 72,
			providerIds: ["mistral"],
			mapping: null,
			mappings: [
				{
					providerId: "mistral",
					providerName: "Mistral",
					usedModel: "mistral/live-1:eu",
					modelId: "live-1",
					region: "eu",
					requestCount: 2,
					errorCount: 1,
					upstreamErrorCount: 1,
					gatewayErrorCount: 0,
					errorRate: 0.5,
				},
			],
		});
		expect(incidents).toMatchObject({
			window: "3d",
			models: [{ modelId: "live-1", region: "eu", errorRate: 0.5 }],
		});
		expect(JSON.stringify(incidents)).not.toContain("usedModel");
	});

	it("finds incidents and traffic of one model and region", async () => {
		const hour = new Date();
		hour.setMinutes(0, 0, 0);
		await seedTraffic(own.providerId, hour, [
			`mistral/${own.modelId}`,
			`mistral/${own.modelId}:eu`,
			"mistral/another-1",
		]);
		const models = async (query: string) =>
			(
				await (await call(token, "get", `/incidents?${query}`)).json()
			).models.map(
				({ modelId, region }: { modelId: string; region: string | null }) => [
					modelId,
					region,
				],
			);
		expect(await models("window=4h")).toHaveLength(3);
		expect((await models(`modelId=${own.modelId}`)).sort()).toEqual([
			[own.modelId, null],
			[own.modelId, "eu"],
		]);
		expect(await models(`modelId=${own.modelId}&region=eu`)).toEqual([
			[own.modelId, "eu"],
		]);
		// Worse mappings elsewhere must not push the region out of the list.
		await db.insert(tables.projectHourlyModelStats).values(
			Array.from({ length: 200 }, (_, index) => ({
				projectId: "test-project-id",
				hourTimestamp: hour,
				usedModel: `mistral/busy-${index}:us`,
				usedProvider: own.providerId,
				requestCount: 1,
				upstreamErrorCount: 1,
			})),
		);
		expect(await models("region=eu")).toEqual([[own.modelId, "eu"]]);
		await db
			.delete(tables.projectHourlyModelStats)
			.where(sql`${tables.projectHourlyModelStats.usedModel} LIKE '%:us'`);
		expect((await call(token, "get", "/incidents?window=7h")).status).toBe(400);
		const stats = await (await call(token, "get", "/stats?window=24h")).json();
		expect(stats.window).toBe("24h");
		expect(stats.totals).toMatchObject({
			requestCount: 6,
			billedAmount: "0.75",
		});
		expect(stats.models).toHaveLength(3);
	});

	it("never repeats a prompt or key from a provider's error answer", async () => {
		const prompt = "My patient Jane Roe, born 1981";
		const key = "ab12***yz89";
		const quoted = `Incorrect API key provided: ${key}. Message: ${prompt}`;
		const hour = new Date();
		hour.setMinutes(0, 0, 0);
		const usedModel = `mistral/${own.modelId}`;
		await seedTraffic(own.providerId, hour, [usedModel]);
		await db.insert(tables.log).values(
			[
				{ statusCode: 500, reason: "upstream_error" },
				{ statusCode: 500, reason: "upstream_error" },
				{ statusCode: 401, reason: "gateway_error" },
				{ statusCode: 0, reason: "upstream_error" },
				{ statusCode: 400, reason: "upstream_error", said: prompt },
				{ statusCode: 400, reason: "gateway_error", said: prompt },
			].map(({ statusCode, reason, said = quoted }, index) => ({
				requestId: `failed-${index}`,
				organizationId: "test-org-id",
				projectId: "test-project-id",
				apiKeyId: "test-api-key-id",
				duration: 1,
				requestedModel: usedModel,
				requestedProvider: "mistral",
				usedModel,
				usedProvider: "mistral",
				responseSize: 0,
				hasError: true,
				mode: "credits" as const,
				usedMode: "credits" as const,
				finishReason: `${reason} ${said}`,
				unifiedFinishReason: reason,
				errorDetails: {
					statusCode,
					statusText: `${said} ${index}`,
					responseText: JSON.stringify({ error: `${said} ${index}` }),
					cause: `${said} ${index}`,
				},
			})),
		);
		await db
			.update(tables.providerModelVerification)
			.set({
				status: "failed",
				summary: quoted,
				checks: [
					{
						id: "basic",
						label: "Basic completion",
						status: "failed",
						feedback: quoted,
						warning: quoted,
						optionalWarnings: [quoted],
						probes: [{ label: "Once", status: "failed", feedback: quoted }],
					},
				],
			})
			.where(eq(tables.providerModelVerification.id, own.preflightId));
		await call(token, "patch", `/models/${own.listingId}`, { maxRpm: 60 });

		const res = await call(token, "get", "/incidents/errors?window=24h");
		expect(res.status).toBe(200);
		const { errors } = await res.json();
		expect(errors).toHaveLength(5);
		expect(errors[0]).toMatchObject({
			statusCode: 500,
			statusPhrase: "Internal Server Error",
			classification: "upstream_error",
			count: 2,
			timeline: [{ startedAt: expect.any(String), count: 2 }],
			models: [{ modelId: own.modelId, count: 2 }],
		});
		expect(errors.slice(1)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					statusCode: 401,
					statusPhrase: "Unauthorized",
				}),
				expect.objectContaining({ statusCode: null, statusPhrase: null }),
			]),
		);

		// Groups that differ only in our classification keep one order.
		expect(
			errors
				.filter((error: { statusCode: number }) => error.statusCode === 400)
				.map((error: { classification: string }) => error.classification),
		).toEqual(["gateway_error", "upstream_error"]);

		const idOf = (operation: string) => {
			if (operation.includes("payouts")) {
				return own.payoutId;
			}
			if (operation.includes("filings")) {
				return own.liveFilingId;
			}
			return operation === "airside_preflights_retrieve"
				? own.preflightId
				: own.listingId;
		};
		const answers = [
			JSON.stringify(await db.query.providerCompanyApiWrite.findMany()),
		];
		for (const { id, method, path } of operations) {
			if (method !== "get") {
				continue;
			}
			const answer = await call(
				token,
				"get",
				path.replace("{providerId}", own.providerId).replace("{id}", idOf(id)),
			);
			expect(answer.status, path).toBe(200);
			answers.push(await answer.text());
		}
		for (const answer of answers) {
			expect(answer).not.toContain(prompt);
			expect(answer).not.toContain(key);
		}
		const { preflight } = await (
			await call(token, "get", `/preflights/${own.preflightId}`)
		).json();
		expect(preflight.checks[0]).toMatchObject({
			status: "failed",
			feedback:
				"Your API refused our credential. Your own logs hold its answer.",
		});
	});

	it.each([
		[
			"Unknown JSON key 'answer' in the reply",
			"Unknown JSON key 'answer' in the reply",
		],
		["Invalid token count: 12", "Invalid token count: 12"],
		[
			"qwen3-235b-a22b-thinking-2507 failed, see req_011CSHoEeqs5C35K2UUqR7Fy",
			"qwen3-235b-a22b-thinking-2507 failed, see req_011CSHoEeqs5C35K2UUqR7Fy",
		],
		["Incorrect token provided: abc", null],
		["Your auth token is not valid", null],
		["Invalid key.", null],
		["Invalid key: ab_cd1234", null],
		["Invalid provider key: ab_cd1234", null],
		["Invalid JSON key: answer", "Invalid JSON key: answer"],
		["Unknown key: answer", "Unknown key: answer"],
		[
			"Model not enabled for account zq12***wv89",
			"Model not enabled for account [hidden]",
		],
		["No access for sk-proj-Ab12Cd34Ef56", "No access for [hidden]"],
		["No access for hf_aBcDeFgHiJkLmNoPqRsTuVwX1234", "No access for [hidden]"],
		[
			"The model `xai-grok-4-fast` does not exist",
			"The model `xai-grok-4-fast` does not exist",
		],
		[
			"Unknown model hf_meta-llama-3, or key_frame_2x",
			"Unknown model hf_meta-llama-3, or key_frame_2x",
		],
		[
			"Unknown model deepseekr1distillqwen3235bthinking",
			"Unknown model deepseekr1distillqwen3235bthinking",
		],
		[
			"This model requires a private key exchange",
			"This model requires a private key exchange",
		],
		["Rejected 9fK2mQ7xT4bN8cV1zR6wL3pD", "Rejected [hidden]"],
	])("shows a preflight outcome of %j without keys", (text, shown) => {
		const { checks, summary } = failedPreflight(text);
		const expected =
			shown ??
			"Your API refused our credential. Your own logs hold its answer.";
		expect([summary, checks[0].feedback, checks[0].optionalWarnings]).toEqual([
			expected,
			expected,
			[expected],
		]);
	});

	it("cuts a very long preflight outcome", () => {
		expect(failedPreflight("x".repeat(200_000)).summary).toHaveLength(1000);
	});

	it("keeps keys, bank details and upstream credentials out of answers and logs", async () => {
		const logged: unknown[] = [];
		for (const level of ["debug", "info", "warn", "error"] as const) {
			vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				logged.push(...args);
			});
		}
		const answers: string[] = [];
		for (const { id, method } of operations) {
			const { path, body } = FOREIGN[id](own);
			const res = await call(token, method, path, body);
			expect(res.status).toBeLessThan(500);
			answers.push(await res.text());
		}
		const writes = await db.query.providerCompanyApiWrite.findMany();
		expect(writes.length).toBeGreaterThan(5);
		const everything = [
			...answers,
			JSON.stringify(writes),
			...logged.map((entry) =>
				entry instanceof Error ? String(entry.stack) : JSON.stringify(entry),
			),
		].join("\n");
		const key = await db.query.providerCompanyApiKey.findFirst({
			where: { id: { eq: keyId } },
		});
		const upstream = await db.query.providerKey.findFirst({
			where: { id: { eq: own.upstreamKeyId } },
		});
		for (const secret of [
			token,
			key!.tokenHash,
			key!.tokenMasked,
			upstream!.tokenMasked!,
			...secretsOf(own),
		]) {
			expect(everything.includes(secret)).toBe(false);
		}
	});
});

describe("the approval history of the public Airside API", () => {
	const MEMBER = "Other Owner";
	const KEY = "read_write key";
	let key: string;

	beforeEach(async () => {
		key = (await seedAirsideKey(other)).token;
	});

	async function read(path: string) {
		const res = await call(key, "get", path);
		expect(res.status, path).toBe(200);
		return await res.json();
	}

	async function change(method: string, path: string, body?: unknown) {
		const res = await call(key, method, path, body);
		expect(res.status, path).toBeLessThan(300);
		return await res.json();
	}

	async function admin(path: string, body: unknown = {}) {
		const res = await app.request(`/admin/airside${path}`, {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(res.status, path).toBe(200);
	}

	const listing = () => `/models/${other.listingId}`;

	it("attributes a certificate only to the reviewed upload, within its company", async () => {
		const profile = {
			legalEntity: "Example",
			headquarters: "NL",
			apiTraining: false,
			promptLogging: false,
			retentionPeriod: "None",
			gdpr: null,
			soc2: null,
			iso27001: true,
			hipaa: null,
		};
		await db
			.update(tables.providerClaim)
			.set({ kind: "custom", ...profile })
			.where(eq(tables.providerClaim.id, own.claimId));
		const headers = { Cookie: cookie, "Content-Type": "application/json" };
		const upload = async (version: string, previousReportId?: string) => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
			const response = await app.request(
				`/airside/claims/${own.claimId}/profile`,
				{
					method: "PATCH",
					headers,
					body: JSON.stringify({
						auditReports: {
							iso27001: {
								previousReportId,
								fileName: "private.pdf",
								contentBase64: buildPdf([
									[`Private audit ${version}`],
								]).toString("base64"),
							},
						},
					}),
				},
			);
			expect(response.status).toBe(200);
			return (await response.json()).claim.auditReports[0];
		};
		const replaced = await upload("old");
		const reviewed = await upload("reviewed", replaced.id);
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		const issue = (previousCertificateId?: string) =>
			admin(`/claims/${own.claimId}/certification`, {
				previousCertificateId,
				attested: profile,
				reviewNote: "Internal evidence",
				auditReportIds: [reviewed.id],
			});
		await issue();
		const first = await db.query.providerCertification.findFirst({
			where: { providerClaimId: { eq: own.claimId } },
		});
		await issue(first!.id);
		await upload("later", reviewed.id);
		const reader = (await seedAirsideKey(own, "read")).token;
		const history = async (filter: string) => {
			const path = `/approval-history?${filter}`;
			expect((await read(path)).approvals).toEqual([]);
			const response = await call(reader, "get", path);
			expect(response.status).toBe(200);
			return (await response.json()).approvals;
		};
		const consoleHistory = async (option: string) => {
			const res = await app.request(
				`/airside/filings?providerCompanyId=${own.id}${option}`,
				{ headers },
			);
			expect(res.status).toBe(200);
			const { items } = await res.json();
			return items.map(({ status }: { status: string }) => status);
		};
		const apiHistory = async (option: string) => {
			const res = await call(reader, "get", `/approval-history?${option}`);
			expect(res.status).toBe(200);
			const { approvals } = await res.json();
			return approvals.map(({ status }: { status: string }) => status);
		};
		for (const list of [consoleHistory, apiHistory]) {
			const legacy = await list("");
			expect(legacy).not.toContain("superseded");
			expect(legacy).not.toContain("uploaded");
			expect(await list("&auditHistory=true")).toEqual(
				expect.arrayContaining(["superseded", "uploaded"]),
			);
		}
		const uploads = await history("type=audit_report&status=uploaded");
		expect(uploads).toHaveLength(3);
		const certs = await history("type=certification&status=approved");
		expect(certs).toHaveLength(2);
		expect(certs[0]).toMatchObject({
			requestedAt: null,
			requestedBy: "LLM Gateway",
		});
		expect(certs[1]).toMatchObject({
			requestedAt: uploads[1].requestedAt,
			requestedBy: "Test User",
			decidedBy: "LLM Gateway",
			filingId: null,
		});
		expect(new Date(certs[1].requestedAt).toISOString()).toBe(
			reviewed.uploadedAt,
		);
		expect(uploads[1].newValue).toEqual({
			reportType: "iso27001",
			certificate: certs[1].newValue.certificate,
		});
		expect(uploads[2].newValue).toEqual({ reportType: "iso27001" });
		expect(await history("status=superseded")).toMatchObject([
			{ oldValue: { certificate: certs[1].newValue.certificate } },
		]);
		const text = JSON.stringify([uploads, certs]);
		expect(text).not.toMatch(
			/private.pdf|Private audit|Internal evidence|JVBER|admin@example.com/,
		);
		expect(text).not.toContain(replaced.id);
		expect(text).not.toContain(reviewed.id);
	});

	it("names who asked, with which key, and our decision", async () => {
		const { filing } = await change("post", `${listing()}/price-filings`, {
			...PRICES,
			note: "Lower serving cost",
		});
		const [asked] = (await read("/approval-history")).approvals;
		expect(asked).toMatchObject({
			type: "prices",
			filingId: filing.id,
			status: "pending",
			providerId: other.providerId,
			modelId: other.modelId,
			requestedBy: MEMBER,
			requestedApiKey: KEY,
			note: "Lower serving cost",
			reviewNote: null,
			decidedAt: null,
			decidedBy: null,
			decidedApiKey: null,
			oldValue: {
				pricing: { inputPerMillion: "0.5", outputPerMillion: "1.5" },
			},
			newValue: {
				pricing: { inputPerMillion: "0.4", outputPerMillion: "1.2" },
			},
		});

		await admin(`/filings/${filing.id}/reject`, { reviewNote: "Too low" });
		const history = await read("/approval-history?type=prices&status=rejected");
		expect(history.approvals).toEqual([
			expect.objectContaining({
				id: asked.id,
				decidedBy: "LLM Gateway",
				decidedApiKey: null,
				decisionMode: "manual",
				note: "Lower serving cost",
				reviewNote: "Too low",
			}),
		]);
		for (const hidden of [OWNER_ID, OTHER_OWNER_ID, "@example.com"]) {
			expect(JSON.stringify(history)).not.toContain(hidden);
		}
	});

	it("keeps replaced and withdrawn filings under their id", async () => {
		const file = async (maxRpm: number | null) =>
			(await change("patch", listing(), { maxRpm })).model.pendingFiling;
		const first = await file(60);
		expect((await file(60)).id).toBe(first.id);
		expect(discordUtils.notifyAirsideFiling).toHaveBeenCalledTimes(1);
		const second = await file(70);
		expect(second.id).not.toBe(first.id);
		expect(await file(null)).toBeNull();

		const { filing } = await read(`/filings/${first.id}`);
		expect(filing).toMatchObject({
			type: "model_details",
			status: "withdrawn",
			listingId: other.listingId,
			modelId: other.modelId,
			changes: { maxRpm: 60 },
			pricing: null,
			reviewNote: null,
			createdAt: first.createdAt,
		});
		const ids = async (query: string) =>
			(await read(`/filings?${query}`)).filings.map(
				(entry: { id: string }) => entry.id,
			);
		expect(await ids("status=withdrawn")).toEqual([second.id, first.id]);
		const recorded = await read("/approval-history?type=model_details");
		expect(
			recorded.approvals.map(({ filingId }: { filingId: string }) => filingId),
		).toEqual([second.id, first.id]);
		expect(await ids("status=rejected")).toEqual([]);
		expect(await ids("type=model_details")).toEqual([second.id, first.id]);
		const all = await ids(`listingId=${other.listingId}`);
		expect(all).toEqual([second.id, first.id, other.liveFilingId]);
		const paged: string[] = [];
		let cursor: string | null = null;
		do {
			const page = await read(
				`/filings?listingId=${other.listingId}&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
			);
			paged.push(...page.filings.map((entry: { id: string }) => entry.id));
			cursor = page.pagination.nextCursor;
		} while (cursor);
		expect(paged).toEqual(all);

		const { approvals } = await read("/approval-history?type=model_details");
		expect(approvals).toHaveLength(2);
		for (const approval of approvals) {
			expect(approval).toMatchObject({
				status: "withdrawn",
				requestedBy: MEMBER,
				requestedApiKey: KEY,
				decidedBy: MEMBER,
				decidedApiKey: KEY,
				oldValue: { maxRpm: null },
			});
		}

		const stranger = await seedAirsideKey(own);
		const foreign = await call(stranger.token, "get", `/filings/${first.id}`);
		expect(foreign.status).toBe(404);
	});

	it("does not repeat a filing that is replaced between two pages", async () => {
		const query = `/filings?listingId=${other.listingId}&limit=1`;
		const { model } = await change("patch", listing(), { maxRpm: 60 });
		const first = await read(query);
		expect(first.filings[0].id).toBe(model.pendingFiling.id);
		await change("patch", listing(), { maxRpm: 70 });
		const second = await read(`${query}&cursor=${first.pagination.nextCursor}`);
		expect(second.filings.map(({ id }: { id: string }) => id)).toEqual([
			other.liveFilingId,
		]);
		expect(second.pagination.hasMore).toBe(false);
	});

	it("shows a company its owners by name, never by address", () => {
		const { oldValue, newValue, requestedBy } = publicApproval({
			id: "history:1",
			type: "ownership",
			status: "approved",
			providerId: null,
			modelName: null,
			requestedAt: null,
			requestedBy: "someone@example.com",
			requestedApiKey: null,
			decidedAt: null,
			decidedBy: "LLM Gateway",
			decidedApiKey: null,
			decisionMode: "manual",
			oldValue: { owners: ["Ada", "ada@example.com"], internal: "x" },
			newValue: { owners: ["Bo"] },
			note: null,
			requestNote: null,
		});
		expect(oldValue).toEqual({ owners: ["Ada", "Company member"] });
		expect(newValue).toEqual({ owners: ["Bo"] });
		expect(requestedBy).toBe("Company member");
	});

	it("shows a filing of a deleted draft as withdrawn", async () => {
		await change("delete", `/models/${other.draftId}`);
		const { filing } = await read(`/filings/${other.draftFilingId}`);
		expect(filing).toMatchObject({
			type: "new_model",
			status: "withdrawn",
			listingId: other.draftId,
			pricing: { inputPerMillion: "0.5" },
			changes: null,
		});
	});

	it("tells a delisting by the carrier from a rejection by us", async () => {
		const { filing } = await change(
			"post",
			`${listing()}/price-filings`,
			PRICES,
		);
		await change("delete", listing());
		expect(await change("delete", listing())).toEqual({ status: "delisted" });

		const shown = async () => {
			const { status, reviewNote } = (await read(`/filings/${filing.id}`))
				.filing;
			const { approvals } = await read("/approval-history?type=prices");
			const listed = await read(`/filings?status=${status}`);
			expect(listed.filings.map(({ id }: { id: string }) => id)).toContain(
				filing.id,
			);
			return { status, reviewNote, history: approvals[0].status };
		};
		const withdrawn = {
			status: "withdrawn",
			reviewNote: null,
			history: "withdrawn",
		};
		expect(await shown()).toEqual(withdrawn);
		const { approvals } = await read("/approval-history");
		expect(approvals.slice(0, 2)).toEqual([
			expect.objectContaining({
				type: "delisting",
				filingId: null,
				status: "approved",
				requestedBy: MEMBER,
				requestedApiKey: KEY,
			}),
			expect.objectContaining({
				type: "prices",
				filingId: filing.id,
				decidedBy: MEMBER,
				decidedApiKey: KEY,
			}),
		]);

		const older = (reviewedBy: string | null) =>
			db
				.update(tables.providerPriceFiling)
				.set({ carrierWithdrawal: null, reviewedBy })
				.where(eq(tables.providerPriceFiling.id, filing.id));
		await older(null);
		expect(await shown()).toEqual(withdrawn);
		await older(OWNER_ID);
		expect(await shown()).toEqual({
			status: "rejected",
			reviewNote: "Model delisted",
			history: "rejected",
		});
	});

	it("keeps the previous fee and discount as numbers", async () => {
		await setAutoApprove(other);
		await change("post", `/providers/${other.providerId}/landing-fee-filings`, {
			landingFee: 0.3,
			trafficDiscount: 0.05,
		});
		await change("post", `/providers/${other.providerId}/landing-fee-filings`, {
			landingFee: 0.25,
			trafficDiscount: 0,
		});
		const { approvals } = await read("/approval-history?type=landing_fee");
		expect(approvals).toHaveLength(2);
		const { filing } = await read(`/filings/${approvals[0].filingId}`);
		expect(filing).toMatchObject({ type: "landing_fee", landingFee: 0.25 });
		expect(approvals[0]).toMatchObject({
			status: "approved",
			decisionMode: "automatic",
			requestedBy: MEMBER,
			requestedApiKey: KEY,
			oldValue: { landingFee: 0.3, trafficDiscount: 0.05 },
			newValue: { landingFee: 0.25, trafficDiscount: 0 },
		});
	});

	it("hides our note on a revocation and shows it on a rejection", async () => {
		const [claim] = await db
			.insert(tables.providerClaim)
			.values({
				providerCompanyId: other.id,
				providerId: "cerebras",
				matchedDomain: "example.com",
				status: "active",
			})
			.returning();
		await admin(`/claims/${claim.id}/revoke`, {
			reviewNote: "Internal reason",
		});
		const text = JSON.stringify([
			await read("/approval-history"),
			await read("/providers"),
		]);
		expect(text).toContain("claim_revocation");
		expect(text).not.toContain("Internal reason");
		const shown = (status: "rejected" | "revoked") =>
			publicProvider({ ...claim, status, reviewNote: "Reason" }, new Map())
				.reviewNote;
		expect(shown("revoked")).toBeNull();
		expect(shown("rejected")).toBe("Reason");
	});

	it("pages without gaps or repeats and refuses crafted values", async () => {
		await change("patch", listing(), { maxRpm: 60 });
		await change("patch", listing(), { maxRpm: 70 });
		await change("delete", listing());
		const all = await read("/approval-history");
		expect(all.recordedSince).toEqual(expect.any(String));
		const paged: string[] = [];
		let cursor: string | null = null;
		do {
			const page = await read(
				`/approval-history?limit=1${cursor ? `&cursor=${cursor}` : ""}`,
			);
			expect(page.pagination.limit).toBe(1);
			expect(page.pagination.hasMore).toBe(page.pagination.nextCursor !== null);
			paged.push(...page.approvals.map(({ id }: { id: string }) => id));
			cursor = page.pagination.nextCursor;
		} while (cursor);
		expect(paged).toEqual(all.approvals.map(({ id }: { id: string }) => id));
		expect(new Set(paged).size).toBe(paged.length);
		expect(paged.length).toBeGreaterThan(4);

		const crafted = [
			["0000-01-01T00:00:00Z", "a"],
			["2026-01-01T00:00:00Z", "a\u0000"],
			{ at: 1 },
		].map(
			(value) =>
				`cursor=${Buffer.from(JSON.stringify(value)).toString("base64url")}`,
		);
		for (const query of [
			...crafted,
			"from=0000-01-01T00:00:00Z",
			`to=2026-01-01T00:00:00.${"1".repeat(200)}Z`,
			"from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z",
			"type=nope",
		]) {
			const res = await call(key, "get", `/approval-history?${query}`);
			expect(res.status, query).toBe(400);
			expect(await res.json()).toMatchObject({ code: "invalid_request" });
		}
	});
});
