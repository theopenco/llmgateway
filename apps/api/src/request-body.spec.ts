import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import {
	MAX_BODY_BYTES,
	MAX_BODY_BYTES_SIGNED_OUT,
} from "@/middleware/request-body.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db } from "@llmgateway/db";
import { NUL_CHARACTER_MESSAGE } from "@llmgateway/shared";

describe("request bodies", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
	});

	afterEach(async () => {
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
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				read += 64 * 1024;
				controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
			},
		});
		const response = await app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body,
			duplex: "half",
		} as RequestInit);
		return { status: response.status, read };
	}

	test("a request without a session is answered before its body is read", async () => {
		const { status, read } = await readBeforeAnswer("/orgs/any/skills");
		expect(status).toBe(401);
		expect(read).toBeLessThan(1024 * 1024);
	});

	test("a route's size limit applies while the body is read", async () => {
		const { status, read } = await readBeforeAnswer("/orgs/any/skills", {
			Cookie: token,
		});
		expect(status).toBe(413);
		expect(read).toBeLessThan(8 * 1024 * 1024);
	});

	test.each([
		"/auth/sign-up/email",
		"/beacon",
		"/public/contact/enterprise",
		"/stripe/webhook",
	])("%s reads 1 MiB without a session", async (path) => {
		const { status, read } = await readBeforeAnswer(path, {
			"stripe-signature": "t=1,v1=a",
		});
		expect(status).toBe(413);
		expect(read - MAX_BODY_BYTES_SIGNED_OUT).toBeLessThan(256 * 1024);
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
		expect(read).toBeGreaterThan(MAX_BODY_BYTES);
		expect(read - MAX_BODY_BYTES).toBeLessThan(256 * 1024);
	});

	test.each([
		["\\u0000", true],
		["\\\\\\u0000", true],
		["\\\\u0000", false],
		["\\u0001", false],
	])("finds a NUL in %s sent in small chunks: %s", async (title, isFound) => {
		const body = new TextEncoder().encode(
			`{"model":"gpt-4o-mini","title":"${title}"}`,
		);
		for (let size = 1; size < 8; size++) {
			let sent = 0;
			const response = await app.request("/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.enqueue(body.slice(sent, sent + size));
						sent += size;
						if (sent >= body.length) {
							controller.close();
						}
					},
				}),
				duplex: "half",
			} as RequestInit);
			const answer = await response.text();
			expect(answer.includes("NUL character")).toBe(isFound);
		}
	});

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

	test("the Stripe webhook decides on its own events", async () => {
		const response = await send("/stripe/webhook", '{"id":"a\\u0000"}');
		expect(await response.text()).toContain("stripe-signature");
	});
});
