import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { apiAuth } from "@/auth/config.js";
import { app } from "@/index.js";
import { requestBodyMiddleware } from "@/middleware/request-body.js";
import { heldBackBody, HOLD_MS } from "@/testing-slow-body.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";

import type { ServerTypes } from "@/vars.js";
import type { ServerType } from "@hono/node-server";
import type { AddressInfo } from "node:net";

const ORG_ID = "slow-body-org";
const CLIENT_ID = "slow-body-client";
const SCIM_TOKEN = "slow-body-directory";

const CHAT = JSON.stringify({ title: "slow", model: "gpt-4o-mini" });

let cookie: string;

beforeEach(async () => {
	cookie = await createTestUser();
	await db.insert(tables.organization).values({
		id: ORG_ID,
		name: "Test Organization",
		billingEmail: "admin@example.com",
		plan: "enterprise",
	});
	await db.insert(tables.userOrganization).values({
		userId: "test-user-id",
		organizationId: ORG_ID,
		role: "owner",
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await db.delete(tables.chatSupportConversation);
	await deleteAll();
});

const sessionHeaders = () => ({
	"Content-Type": "application/json",
	Cookie: cookie,
});

const scimHeaders = () => ({
	"Content-Type": "application/scim+json",
	Authorization: `Bearer ${SCIM_TOKEN}`,
});

async function post(
	path: string,
	headers: Record<string, string>,
	body: BodyInit,
): Promise<Response> {
	return await app.request(path, {
		method: "POST",
		headers,
		body,
		duplex: "half",
	} as RequestInit);
}

const answerOf = async (response: Response) => ({
	status: response.status,
	contentType: response.headers.get("content-type"),
	body: await response.json(),
});

const endSessions = () => db.delete(tables.session);

const updateUser = (values: Partial<typeof tables.user.$inferInsert>) =>
	db.update(tables.user).set(values).where(eq(tables.user.id, "test-user-id"));

/** Where a caller signs in: a write there, and whether it happened. */
const PLACES = {
	session: {
		path: "/chats",
		readPath: "/chats",
		headers: sessionHeaders,
		body: CHAT,
		done: 201,
		prepare: async () => {},
		written: async () => (await db.query.chat.findMany()).length > 0,
	},
	"support chat": {
		path: "/public/chat-support/resolve",
		readPath: "/public/chat-support/eligibility",
		headers: sessionHeaders,
		body: JSON.stringify({ clientId: CLIENT_ID, rating: 5 }),
		done: 200,
		prepare: async () => {
			await db.insert(tables.chatSupportConversation).values({
				clientId: CLIENT_ID,
				userId: "test-user-id",
			});
		},
		written: async () =>
			(await db.query.chatSupportConversation.findFirst())?.resolvedAt !== null,
	},
	SCIM: {
		path: "/scim/v2/Groups",
		readPath: "/scim/v2/Groups",
		headers: scimHeaders,
		body: JSON.stringify({ displayName: "Slow" }),
		done: 201,
		prepare: async () => {
			await db.insert(tables.scimToken).values({
				tokenHash: getApiKeyFingerprint(SCIM_TOKEN),
				maskedToken: "slow...tory",
				organizationId: ORG_ID,
				createdBy: "test-user-id",
			});
		},
		written: async () => (await db.query.scimGroup.findMany()).length > 0,
	},
};
type Place = keyof typeof PLACES;
const placeNames = Object.keys(PLACES) as Place[];

describe("a body that arrives slowly", () => {
	test.each<[Place, string, number, () => Promise<unknown>]>([
		["session", "the session ends", 401, endSessions],
		[
			"session",
			"the account is deactivated",
			403,
			() => updateUser({ status: "deactivated" }),
		],
		["support chat", "the session ends", 401, endSessions],
		[
			"support chat",
			"the email is no longer verified",
			403,
			() => updateUser({ emailVerified: false }),
		],
		[
			"SCIM",
			"the token is revoked",
			401,
			() => db.update(tables.scimToken).set({ status: "deleted" }),
		],
		[
			"SCIM",
			"the plan no longer covers it",
			403,
			() =>
				db
					.update(tables.organization)
					.set({ plan: "free" })
					.where(eq(tables.organization.id, ORG_ID)),
		],
	])(
		"%s: is refused like a new request once %s",
		async (name, _, status, meanwhile) => {
			const place = PLACES[name];
			await place.prepare();
			const slow = await answerOf(
				await post(
					place.path,
					place.headers(),
					heldBackBody(place.body, { meanwhile }),
				),
			);
			expect(slow.status).toBe(status);
			expect(await place.written()).toBe(false);
			// The same status, message and format as at the start of a request.
			expect(slow).toEqual(
				await answerOf(await post(place.path, place.headers(), place.body)),
			);
		},
	);

	test.each(placeNames)(
		"%s: is carried out while the caller may still act",
		async (name) => {
			const place = PLACES[name];
			await place.prepare();
			const response = await post(
				place.path,
				place.headers(),
				heldBackBody(place.body, { lastChunk: new Uint8Array() }),
			);
			expect(response.status).toBe(place.done);
			expect(await place.written()).toBe(true);
		},
	);

	function countLookups() {
		const session = vi.spyOn(apiAuth.api, "getSession");
		const token = vi.spyOn(db.query.scimToken, "findFirst");
		return () => {
			const count = session.mock.calls.length + token.mock.calls.length;
			session.mockClear();
			token.mockClear();
			return count;
		};
	}

	test.each(placeNames)(
		"%s: only a slow body costs a second lookup",
		async (name) => {
			const place = PLACES[name];
			await place.prepare();
			const lookups = countLookups();
			await app.request(place.readPath, { headers: place.headers() });
			const atStart = lookups();
			expect(atStart).toBeGreaterThan(0);

			for (const body of [
				place.body,
				heldBackBody(place.body, { holdMs: 50 }),
			]) {
				await post(place.path, place.headers(), body);
				expect(lookups()).toBe(atStart);
			}
			await post(place.path, place.headers(), heldBackBody(place.body));
			expect(lookups()).toBe(atStart + 1);
		},
	);

	test("the time before a route reads the body counts", async () => {
		const route = new Hono<ServerTypes>();
		route.use("*", requestBodyMiddleware);
		route.post("/", async (c) => {
			c.set("recheckSignIn", async () => ({ refusal: c.text("ended", 401) }));
			await delay(HOLD_MS);
			return c.text(await c.req.text());
		});
		const response = await route.request("/", { method: "POST", body: "a" });
		expect(response.status).toBe(401);
		expect(await response.text()).toBe("ended");
	});

	test("a body refused for its content costs no second lookup", async () => {
		const lookups = countLookups();
		await app.request("/chats", { headers: sessionHeaders() });
		const atStart = lookups();
		const response = await post(
			"/chats",
			sessionHeaders(),
			heldBackBody('{"model":"gpt-4o-mini","title":"a\\u0000"}'),
		);
		expect(response.status).toBe(400);
		expect(lookups()).toBe(atStart);
	});

	test.each(placeNames)(
		"%s: fails when the database does not answer at its end",
		async (name) => {
			const place = PLACES[name];
			await place.prepare();
			const unavailable = async () => {
				throw new Error("the database does not answer");
			};
			const response = await post(
				place.path,
				place.headers(),
				heldBackBody(place.body, {
					meanwhile: async () => {
						vi.spyOn(apiAuth.api, "getSession").mockImplementation(unavailable);
						vi.spyOn(db.query.scimToken, "findFirst").mockImplementation(
							unavailable as never,
						);
					},
				}),
			);
			expect(response.status).toBe(500);
			expect(await place.written()).toBe(false);
		},
	);
});

describe("Better Auth endpoints", () => {
	const send = (
		path: string,
		json: object,
		meanwhile?: () => Promise<unknown>,
	) =>
		post(
			`/auth${path}`,
			{ ...sessionHeaders(), Origin: "http://localhost:3002" },
			heldBackBody(JSON.stringify(json), { meanwhile }),
		);

	test("read the session after a slow body", async () => {
		const { name } = (await db.query.user.findFirst())!;
		expect((await send("/update-user", { name })).status).toBe(200);
		const responses = await Promise.all([
			send("/update-user", { name: "Slow" }, endSessions),
			send("/revoke-session", { token: "none" }, endSessions),
			send("/verify-password", { password: "none" }, endSessions),
			send("/link-social", { provider: "github" }, endSessions),
			send("/device/deny", { userCode: "none" }, endSessions),
			send("/passkey/update-passkey", { id: "none", name: "a" }, endSessions),
			send("/passkey/delete-passkey", { id: "none" }, endSessions),
		]);
		expect(responses.map(({ status }) => status)).toEqual(
			responses.map(() => 401),
		);
		expect((await db.query.user.findFirst())?.name).toBe(name);
	});
});

describe("a slow body on a real connection", () => {
	let server: ServerType;
	let port: number;
	let answers: Promise<Response>[];
	const unhandled = vi.fn();

	beforeEach(async () => {
		answers = [];
		unhandled.mockClear();
		process.on("unhandledRejection", unhandled);
		server = serve({
			port: 0,
			fetch: (request, bindings) => {
				const answer = Promise.resolve(app.fetch(request, bindings));
				answers.push(answer);
				return answer;
			},
		});
		await once(server, "listening");
		port = (server.address() as AddressInfo).port;
	});

	afterEach(async () => {
		process.off("unhandledRejection", unhandled);
		const closed = once(server, "close");
		server.close();
		await closed;
	});

	/** Sends the start of a chat and waits until the caller is signed in. */
	async function startChat(headers: Record<string, string | number> = {}) {
		const signIn = vi.spyOn(apiAuth.api, "getSession");
		const request = httpRequest({
			port,
			method: "POST",
			path: "/chats",
			agent: false,
			headers: { ...sessionHeaders(), ...headers },
		});
		request.write(CHAT.slice(0, 10));
		// The auth routes and the session routes each read the session.
		await vi.waitFor(
			() => {
				const { settledResults } = signIn.mock;
				expect(settledResults.map(({ type }) => type)).toEqual([
					"fulfilled",
					"fulfilled",
				]);
			},
			{ timeout: 5_000 },
		);
		return request;
	}

	test.each([
		["in chunks", {}],
		["of a known length", { "Content-Length": CHAT.length }],
	])("%s is checked at its end", async (_, headers) => {
		const request = await startChat(headers);
		const answered = once(request, "response");
		await delay(HOLD_MS + 500);
		request.write(CHAT.slice(10, 20));
		await endSessions();
		request.end(CHAT.slice(20));
		const [response] = await answered;
		expect(response.statusCode).toBe(401);
		response.resume();
		expect(await db.query.chat.findMany()).toHaveLength(0);
	});

	test("a client that goes away leaves nothing behind", async () => {
		const request = await startChat();
		request.on("error", () => {});
		await delay(HOLD_MS + 500);
		request.destroy();
		// The handler ends instead of waiting for the rest.
		await answers[0];
		await delay(50);
		expect(await db.query.chat.findMany()).toHaveLength(0);
		expect(unhandled).not.toHaveBeenCalled();

		const next = await fetch(`http://localhost:${port}/chats`, {
			method: "POST",
			headers: sessionHeaders(),
			body: CHAT,
		});
		expect(next.status).toBe(201);
	});
});
