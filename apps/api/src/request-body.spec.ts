import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import {
	JOINED_CHUNK_BYTES,
	MAX_BODY_BYTES,
	MAX_BODY_BYTES_SIGNED_OUT,
	requestBodyMiddleware,
} from "@/middleware/request-body.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { NUL_CHARACTER_MESSAGE } from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";

describe("request bodies", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await deleteAll();
	});

	async function send(
		path: string,
		body: string,
		contentType = "application/json",
	): Promise<Response> {
		return await app.request(path, {
			method: "POST",
			headers: { "Content-Type": contentType, Cookie: token },
			body,
		});
	}

	test.each([
		["/chats", '{"title":"a\\u0000","model":"gpt-4o-mini"}'],
		["/auth/sign-up/email", '{"name":"a\\u0000"}'],
		["/public/contact/enterprise", '{"message":"a\\u0000"}'],
		["/chats?q=%00", "{}"],
	])("a NUL character for %s answers 400", async (path, body) => {
		const response = await send(path, body);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: NUL_CHARACTER_MESSAGE,
		});
	});

	// Counts how much of an endless body a route takes before it answers.
	async function readBeforeAnswer(
		path: string,
		headers?: Record<string, string>,
	) {
		let read = 0;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					read += 64 * 1024;
					controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
				},
			},
			{ highWaterMark: 0 },
		);
		const response = await app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body,
			duplex: "half",
		} as RequestInit);
		return { status: response.status, read };
	}

	test.each([
		["/orgs/any/skills", 401],
		["/scim/v2/Groups", 401],
		["/stripe/webhook", 400],
	])(
		"%s answers an unknown caller before it reads the body",
		async (path, status) => {
			expect(await readBeforeAnswer(path)).toEqual({ status, read: 0 });
		},
	);

	function expectReadUpTo(maxBytes: number, read: number) {
		expect(read).toBeGreaterThan(maxBytes);
		expect(read - maxBytes).toBeLessThan(256 * 1024);
	}

	test("a route's size limit applies while the body is read", async () => {
		const { status, read } = await readBeforeAnswer("/orgs/any/skills", {
			Cookie: token,
		});
		expect(status).toBe(413);
		expect(read).toBeLessThan(8 * 1024 * 1024);
	});

	test.each(["/auth/sign-up/email", "/beacon", "/public/contact/enterprise"])(
		"%s reads 1 MiB without a session",
		async (path) => {
			const { status, read } = await readBeforeAnswer(path);
			expect(status).toBe(413);
			expectReadUpTo(MAX_BODY_BYTES_SIGNED_OUT, read);
		},
	);

	test.each([
		[413, '{"name":"'.padEnd(MAX_BODY_BYTES_SIGNED_OUT + 1, "a")],
		[400, '{"name":"a\\u0000"}'],
	])(
		"a body refused with %i on an auth route raises no error alert",
		async (status, body) => {
			const error = vi.spyOn(logger, "error");
			const consoleError = vi.spyOn(console, "error");
			const response = await app.request("/auth/sign-in/email", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
			});
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject({ error: true, status });
			expect(error).not.toHaveBeenCalled();
			expect(consoleError).not.toHaveBeenCalled();
		},
	);

	test("a Stripe event that is too large raises no error alert", async () => {
		const error = vi.spyOn(logger, "error");
		const { status, read } = await readBeforeAnswer("/stripe/webhook", {
			"stripe-signature": "t=1,v1=a",
		});
		expect(status).toBe(413);
		expectReadUpTo(MAX_BODY_BYTES_SIGNED_OUT, read);
		expect(error).not.toHaveBeenCalled();
	});

	test("a signed-in user sends up to 100 MiB", async () => {
		const response = await send(
			"/chats",
			JSON.stringify({
				title: "large",
				model: "gpt-4o-mini",
				extra: "a".repeat(5 * MAX_BODY_BYTES_SIGNED_OUT),
			}),
		);
		expect(response.status).toBe(201);

		const { status, read } = await readBeforeAnswer("/chats", {
			Cookie: token,
		});
		expect(status).toBe(413);
		expectReadUpTo(MAX_BODY_BYTES, read);
	});

	function streamInChunks(text: string, size: number) {
		const bytes = new TextEncoder().encode(text);
		let sent = 0;
		return new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(bytes.slice(sent, sent + size));
				sent += size;
				if (sent >= bytes.length) {
					controller.close();
				}
			},
		});
	}

	test("small chunks reach the route joined", async () => {
		const route = new Hono<ServerTypes>();
		route.use("*", requestBodyMiddleware);
		route.post("/", async (c) => {
			const sizes: number[] = [];
			for await (const chunk of c.req.raw.body!) {
				sizes.push(chunk.byteLength);
			}
			return c.json(sizes);
		});
		const response = await route.request("/", {
			method: "POST",
			body: streamInChunks("a".repeat(40_000), 3),
			duplex: "half",
		} as RequestInit);
		const sizes = (await response.json()) as number[];
		expect(sizes).toHaveLength(3);
		expect(sizes.reduce((sum, size) => sum + size)).toBe(40_000);
	});

	test.each([
		["application/json", "\\u0000", true],
		["application/json", "\\\\\\u0000", true],
		["application/json", "\\\\u0000", false],
		["application/json", "\\u0001", false],
		["application/x-www-form-urlencoded", "%00", true],
	])(
		"in a %s body, %s on the edge of a chunk is a NUL: %s",
		async (contentType, text, isNul) => {
			for (let before = 0; before <= text.length; before++) {
				const start = '{"name":"'.padEnd(JOINED_CHUNK_BYTES - before, "a");
				const response = await app.request("/auth/sign-up/email", {
					method: "POST",
					headers: { "Content-Type": contentType },
					body: streamInChunks(`${start}${text}"}`, 1024),
					duplex: "half",
				} as RequestInit);
				const answer = await response.text();
				expect(answer.includes("NUL character")).toBe(isNul);
			}
		},
	);

	test.each(["state=a%00", "state=a\0"])(
		"the form %j answers 400",
		async (body) => {
			const response = await send(
				"/auth/sign-up/email",
				body,
				"application/x-www-form-urlencoded",
			);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				message: NUL_CHARACTER_MESSAGE,
			});
		},
	);

	test("the escape sequence as plain text is stored", async () => {
		const title = "about \\u0000";
		const response = await send(
			"/chats",
			JSON.stringify({ title, model: "gpt-4o-mini" }),
		);
		expect(response.status).toBe(201);
		expect(await db.query.chat.findMany()).toMatchObject([{ title }]);
	});

	test("routes that read the raw request still get the body", async () => {
		const response = await send(
			"/auth/sign-in/email",
			JSON.stringify({ email: "admin@example.com", password: "wrong" }),
		);
		expect(response.status).toBe(401);
	});

	test("the text of a Stripe event is not checked", async () => {
		const response = await app.request("/stripe/webhook", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"stripe-signature": "t=1,v1=a",
			},
			body: '{"id":"a\\u0000"}',
		});
		expect(response.status).toBe(400);
		expect(await response.text()).not.toContain("NUL character");
	});
});
