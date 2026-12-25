import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db } from "@llmgateway/db";
import {
	MAX_REQUEST_BODY_BYTES,
	NUL_CHARACTER_MESSAGE,
} from "@llmgateway/shared";

describe("NUL characters in requests", () => {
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
	])("%s answers 400", async (path, body) => {
		const response = await send(path, body);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: NUL_CHARACTER_MESSAGE,
		});
	});

	test("an oversized declaration is rejected before parsing", async () => {
		const request = new Request("http://localhost/auth/sign-up/email", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(MAX_REQUEST_BODY_BYTES + 1),
			},
			body: "{}",
		});
		const response = await app.request(request);

		expect(response.status).toBe(413);
		expect(request.bodyUsed).toBe(false);
	});

	// Counts how much of an endless body a route takes before it answers.
	async function readBeforeAnswer(path: string, cookie?: string) {
		let read = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				read += 64 * 1024;
				controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
				if (read > 20 * 1024 * 1024) {
					controller.close();
				}
			},
		});
		const response = await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(cookie ? { Cookie: cookie } : {}),
			},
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
		const { status, read } = await readBeforeAnswer("/orgs/any/skills", token);
		expect(status).toBe(413);
		expect(read).toBeLessThan(8 * 1024 * 1024);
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
