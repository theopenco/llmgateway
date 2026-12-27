import { once } from "node:events";
import { request as httpRequest, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import { app } from "@/index.js";
import { platformSecretAuth } from "@/lib/platform-secret-auth.js";
import { requestBodyMiddleware } from "@/middleware/request-body.js";
import { heldBackBody, HOLD_MS } from "@/testing-slow-body.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
	hashTokenForStorage,
} from "@llmgateway/shared/api-key-hash";
import { ENTERPRISE_FEATURES } from "@llmgateway/shared/enterprise-features";

import type { ServerTypes } from "@/vars.js";
import type { AddressInfo } from "node:net";

const stripe = vi.hoisted(() => ({
	accounts: { create: vi.fn() },
	accountLinks: { create: vi.fn() },
	paymentMethods: { retrieve: vi.fn() },
	paymentIntents: { create: vi.fn(), retrieve: vi.fn(), confirm: vi.fn() },
}));

vi.mock(import("@/routes/payments.js"), async (importOriginal) => ({
	...(await importOriginal()),
	getStripe: () => stripe as never,
}));

const ORG_ID = "slow-key-org";
const PROJECT_ID = "slow-key-project";

/** Where a caller signs in with a key: a write there, and whether it happened. */
const PLACES = {
	"master key": {
		token: "slow-master",
		path: "/v1/master/projects",
		body: { name: "Slow" },
		done: 201,
		written: async () =>
			(await db.query.project.findMany({ where: { name: { eq: "Slow" } } }))
				.length > 0,
	},
	"platform key, sessions": {
		token: "slow-platform-sessions",
		path: "/v1/sessions",
		body: { customer: "slow-customer" },
		done: 201,
		written: async () => (await db.query.endCustomer.findMany()).length > 1,
	},
	"platform key, webhooks": {
		token: "slow-platform-webhooks",
		path: "/v1/webhooks",
		body: { url: "https://example.com/hook" },
		done: 201,
		written: async () => (await db.query.webhookEndpoint.findMany()).length > 0,
	},
	"platform key, connect": {
		token: "slow-platform-connect",
		path: "/v1/connect/onboard",
		body: {
			refreshUrl: "https://example.com/a",
			returnUrl: "https://example.com/b",
		},
		done: 200,
		written: async () => stripe.accounts.create.mock.calls.length > 0,
	},
	"end-user session": {
		token: "slow-end-user",
		path: "/v1/wallet/confirm-top-up",
		body: { paymentIntentId: "pi_slow" },
		done: 200,
		written: async () => stripe.paymentIntents.confirm.mock.calls.length > 0,
	},
};
type Place = keyof typeof PLACES;
const placeNames = Object.keys(PLACES) as Place[];
const platformPlaces = placeNames.filter((name) => name.startsWith("platform"));

beforeEach(async () => {
	vi.stubEnv("HOSTED", "true");
	vi.clearAllMocks();
	stripe.accounts.create.mockResolvedValue({ id: "acct_slow" });
	stripe.accountLinks.create.mockResolvedValue({ url: "https://example.com" });
	stripe.paymentIntents.retrieve.mockResolvedValue({
		status: "requires_confirmation",
		confirmation_method: "manual",
		metadata: {
			kind: "end_user_topup",
			walletId: "slow-wallet",
			paymentMethodId: "pm_slow",
		},
	});
	stripe.paymentIntents.confirm.mockResolvedValue({ status: "succeeded" });

	await createTestUser();
	await db.insert(tables.organization).values({
		id: ORG_ID,
		name: "Test Organization",
		billingEmail: "admin@example.com",
		plan: "enterprise",
		enterpriseFeatures: [...ENTERPRISE_FEATURES],
	});
	await db.insert(tables.userOrganization).values({
		userId: "test-user-id",
		organizationId: ORG_ID,
		role: "owner",
	});
	await db.insert(tables.project).values({
		id: PROJECT_ID,
		name: "Test Project",
		organizationId: ORG_ID,
		endUserEnabled: true,
	});
	await db.insert(tables.masterKey).values({
		tokenHash: getApiKeyFingerprint(PLACES["master key"].token),
		maskedToken: "slow...",
		description: "Master",
		organizationId: ORG_ID,
		createdBy: "test-user-id",
	});
	await db.insert(tables.apiKey).values(
		platformPlaces.map((name) => ({
			...hashApiKeyForStorage(PLACES[name].token),
			projectId: PROJECT_ID,
			description: name,
			keyType: "platform_secret" as const,
			createdBy: "test-user-id",
		})),
	);
	await db.insert(tables.endCustomer).values({
		id: "slow-end-customer",
		organizationId: ORG_ID,
		projectId: PROJECT_ID,
		externalId: "existing",
	});
	await db.insert(tables.wallet).values({
		id: "slow-wallet",
		endCustomerId: "slow-end-customer",
		projectId: PROJECT_ID,
		organizationId: ORG_ID,
	});
	await db.insert(tables.endUserSession).values({
		...hashTokenForStorage(PLACES["end-user session"].token),
		projectId: PROJECT_ID,
		organizationId: ORG_ID,
		endCustomerId: "slow-end-customer",
		walletId: "slow-wallet",
		expiresAt: new Date(Date.now() + 60_000),
		createdBy: "test-user-id",
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await deleteAll();
});

const headersOf = (name: Place) => ({
	"Content-Type": "application/json",
	Authorization: `Bearer ${PLACES[name].token}`,
});

async function send(
	name: Place,
	body: BodyInit = JSON.stringify(PLACES[name].body),
	path = PLACES[name].path,
): Promise<Response> {
	return await app.request(path, {
		method: "POST",
		headers: headersOf(name),
		body,
		duplex: "half",
	} as RequestInit);
}

const sendSlowly = (
	name: Place,
	options?: Parameters<typeof heldBackBody>[1],
) => send(name, heldBackBody(JSON.stringify(PLACES[name].body), options));

/**
 * Runs `change` once `count` bodies are about to end. A route reads its body
 * after the sign-in, so all of them have been signed in by then.
 */
function onceAllSignedIn(count: number, change: () => Promise<unknown>) {
	let waiting = 0;
	let start = () => {};
	const changed = new Promise<void>((resolve) => {
		start = resolve;
	}).then(change);
	return async () => {
		waiting++;
		if (waiting === count) {
			start();
		}
		await changed;
	};
}

const answerOf = async (response: Response) => ({
	status: response.status,
	contentType: response.headers.get("content-type"),
	body: await response.json(),
});

const updateKeys = async (status: "inactive" | "deleted") => {
	await db.update(tables.masterKey).set({ status });
	await db.update(tables.apiKey).set({ status });
	await db.update(tables.endUserSession).set({ status });
};

const updateOrganization = (
	values: Partial<typeof tables.organization.$inferInsert>,
) =>
	db
		.update(tables.organization)
		.set(values)
		.where(eq(tables.organization.id, ORG_ID));

const updateProject = (values: Partial<typeof tables.project.$inferInsert>) =>
	db
		.update(tables.project)
		.set(values)
		.where(eq(tables.project.id, PROJECT_ID));

const all = (status: number) =>
	Object.fromEntries(placeNames.map((name) => [name, status]));
const platform = (status: number) =>
	Object.fromEntries(platformPlaces.map((name) => [name, status]));

describe("a slow body sent with a key", () => {
	test.each<[string, Partial<Record<Place, number>>, () => Promise<unknown>]>([
		["the key is deleted", all(401), () => updateKeys("deleted")],
		["the key is disabled", all(401), () => updateKeys("inactive")],
		[
			"the organization is deleted",
			all(403),
			() => updateOrganization({ status: "deleted" }),
		],
		[
			"the account is held back",
			{ "master key": 403, ...platform(403) },
			async () => {
				await db.update(tables.user).set({ emailVerified: false });
				await setSignInProtection({
					unverifiedActions: "all",
					unverifiedKeys: "enforce",
				});
			},
		],
		[
			"the creator is no longer an admin",
			{ "master key": 403, "platform key, connect": 403 },
			() => db.update(tables.userOrganization).set({ role: "developer" }),
		],
		[
			"the plan no longer covers it",
			{ "master key": 403 },
			() => updateOrganization({ plan: "free", enterpriseFeatures: [] }),
		],
		[
			"the project is inactive",
			{ ...platform(403), "end-user session": 401 },
			() => updateProject({ status: "inactive" }),
		],
		[
			"the project no longer has end users",
			{ ...platform(403), "end-user session": 401 },
			() => updateProject({ endUserEnabled: false }),
		],
		[
			"the session has expired",
			{ "end-user session": 401 },
			() => db.update(tables.endUserSession).set({ expiresAt: new Date(0) }),
		],
		[
			"the wallet is frozen",
			{ "end-user session": 402 },
			() => db.update(tables.wallet).set({ status: "frozen" }),
		],
	])("is refused like a new request once %s", async (_, statuses, change) => {
		const names = placeNames.filter((name) => statuses[name]);
		const meanwhile = onceAllSignedIn(names.length, change);
		const slow = await Promise.all(
			names.map(
				async (name) => await answerOf(await sendSlowly(name, { meanwhile })),
			),
		);
		expect(
			Object.fromEntries(names.map((name, i) => [name, slow[i].status])),
		).toEqual(statuses);
		for (const [i, name] of names.entries()) {
			expect(await PLACES[name].written(), name).toBe(false);
			// The same status, message and format as at the start of a request.
			expect(slow[i], name).toEqual(await answerOf(await send(name)));
		}
	});

	test("is checked on a router that asks for a valid key alone", async () => {
		const route = new Hono<ServerTypes>();
		route.use("*", requestBodyMiddleware);
		route.use("*", platformSecretAuth());
		route.post("/", async (c) => c.text(await c.req.text()));
		const response = await route.request("/", {
			method: "POST",
			headers: headersOf("platform key, sessions"),
			body: heldBackBody("{}", { meanwhile: () => updateKeys("deleted") }),
			duplex: "half",
		} as RequestInit);
		expect(response.status).toBe(401);
	});

	test("is carried out while the key may still act", async () => {
		const meanwhile = async () => {
			// Changed, but still allowed.
			await db.update(tables.masterKey).set({ description: "Renamed" });
			await db.update(tables.apiKey).set({ description: "Renamed" });
			await updateProject({ endUserMarkupPercent: "5" });
		};
		const responses = await Promise.all(
			placeNames.map((name) =>
				sendSlowly(name, { meanwhile, lastChunk: new Uint8Array() }),
			),
		);
		for (const [i, name] of placeNames.entries()) {
			expect(responses[i].status, name).toBe(PLACES[name].done);
			expect(await PLACES[name].written(), name).toBe(true);
		}
	});

	test("is answered by the role its key's creator has at its end", async () => {
		await db.insert(tables.user).values({
			id: "other-owner",
			name: "Other Owner",
			email: "other-owner@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			id: "other-owner-membership",
			userId: "other-owner",
			organizationId: ORG_ID,
			role: "owner",
		});
		const path = "/v1/master/members/other-owner-membership/iam";
		const body = JSON.stringify({
			ruleType: "deny_models",
			ruleValue: { models: ["gpt-4o"] },
		});
		const meanwhile = () =>
			db
				.update(tables.userOrganization)
				.set({ role: "admin" })
				.where(eq(tables.userOrganization.userId, "test-user-id"));
		const slow = await answerOf(
			await send("master key", heldBackBody(body, { meanwhile }), path),
		);
		expect(slow.status).toBe(403);
		expect(await db.query.userIamRule.findMany()).toEqual([]);
		expect(slow).toEqual(await answerOf(await send("master key", body, path)));
	});

	test("is priced by the project's settings at its end", async () => {
		await db.update(tables.endCustomer).set({ stripeCustomerId: "cus_slow" });
		stripe.paymentMethods.retrieve.mockResolvedValue({
			type: "card",
			card: { country: "US" },
		});
		stripe.paymentIntents.create.mockResolvedValue({ id: "pi_slow" });
		const path = "/v1/wallet/top-up";
		const body = JSON.stringify({ amount: 10, paymentMethodId: "pm_slow" });
		const meanwhile = () =>
			updateProject({
				endUserMarkupPercent: "25",
				endUserTopUpBonusPercent: "50",
			});
		const slow = await answerOf(
			await send("end-user session", heldBackBody(body, { meanwhile }), path),
		);
		expect(slow).toMatchObject({
			status: 200,
			body: { netCredited: 8, bonusCredited: 4 },
		});
		expect(slow).toEqual(
			await answerOf(await send("end-user session", body, path)),
		);
	});

	test.each(placeNames)(
		"%s: only a slow body costs a second lookup",
		async (name) => {
			const spies = [
				vi.spyOn(db.query.masterKey, "findFirst"),
				vi.spyOn(db.query.apiKey, "findFirst"),
				vi.spyOn(db.query.endUserSession, "findFirst"),
			];
			const fingerprint = getApiKeyFingerprint(PLACES[name].token);
			const lookups = () => {
				const count = spies
					.flatMap((spy): unknown[] => spy.mock.calls)
					.filter((call) => JSON.stringify(call).includes(fingerprint)).length;
				spies.forEach((spy) => spy.mockClear());
				return count;
			};
			expect((await send(name)).status).toBe(PLACES[name].done);
			expect(lookups()).toBe(1);
			await sendSlowly(name, { holdMs: 50 });
			expect(lookups()).toBe(1);
			await sendSlowly(name);
			expect(lookups()).toBe(2);
		},
	);

	test("counts as one use and one log line", async () => {
		await db.update(tables.user).set({ emailVerified: false });
		await setSignInProtection({
			unverifiedActions: "monitor",
			unverifiedKeys: "monitor",
		});
		const update = vi.spyOn(db, "update");
		const warn = vi.spyOn(logger, "warn");
		const responses = await Promise.all(placeNames.map((n) => sendSlowly(n)));
		expect(responses.map(({ status }) => status)).toEqual(
			placeNames.map((name) => PLACES[name].done),
		);
		expect(
			update.mock.calls.filter(([table]) => table === tables.masterKey),
		).toHaveLength(1);
		const logged = warn.mock.calls.map(([message]) => message);
		expect(logged.sort()).toEqual([
			"API key of an unverified account used",
			"Action of an unverified account",
			"Action of an unverified account",
			"Action of an unverified account",
		]);
	});

	test("fails when the database does not answer at its end", async () => {
		const unavailable = async () => {
			throw new Error("the database does not answer");
		};
		const meanwhile = onceAllSignedIn(placeNames.length, async () => {
			for (const table of ["masterKey", "apiKey", "endUserSession"] as const) {
				vi.spyOn(db.query[table], "findFirst").mockImplementation(
					unavailable as never,
				);
			}
		});
		const responses = await Promise.all(
			placeNames.map((name) => sendSlowly(name, { meanwhile })),
		);
		for (const [i, name] of placeNames.entries()) {
			expect(responses[i].status, name).toBe(500);
			expect(await PLACES[name].written(), name).toBe(false);
		}
	});

	test("is checked at its end on a real connection", async () => {
		const signIns = [
			vi.spyOn(db.query.masterKey, "findFirst"),
			vi.spyOn(db.query.apiKey, "findFirst"),
		];
		const server = serve({ port: 0, fetch: app.fetch });
		await once(server, "listening");
		const { port } = server.address() as AddressInfo;
		const names: Place[] = ["master key", "platform key, sessions"];
		try {
			const requests = names.map((name) => {
				const text = JSON.stringify(PLACES[name].body);
				const request = httpRequest({
					port,
					method: "POST",
					path: PLACES[name].path,
					agent: false,
					headers: { ...headersOf(name), "Content-Length": text.length },
				});
				request.write(text.slice(0, 5));
				const answered = once(request, "response");
				// Awaited below, unless the test has failed before.
				answered.catch(() => {});
				return { request, rest: text.slice(5), answered };
			});
			await vi.waitFor(() => {
				for (const { mock } of signIns) {
					expect(mock.settledResults).toMatchObject([{ type: "fulfilled" }]);
				}
			});
			await delay(HOLD_MS);
			await updateKeys("deleted");
			const statuses = await Promise.all(
				requests.map(async ({ request, rest, answered }) => {
					request.end(rest);
					const [response] = await answered;
					response.resume();
					return response.statusCode;
				}),
			);
			expect(statuses).toEqual([401, 401]);
		} finally {
			const closed = once(server, "close");
			server.close();
			// A body that never ended would keep its connection open.
			(server as Server).closeAllConnections();
			await closed;
		}
		for (const name of names) {
			expect(await PLACES[name].written(), name).toBe(false);
		}
	});
});
