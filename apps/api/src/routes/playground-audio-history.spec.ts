import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db } from "@llmgateway/db";

describe("audio history recovery", () => {
	let cookie: string;
	beforeEach(async () => {
		cookie = await createTestUser();
	});
	afterEach(deleteAll);
	const save = (id: string, ownerId = "test-user-id", prompt = "A greeting") =>
		app.request("/playground/audio-history", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				id,
				ownerId,
				prompt,
				voice: "onyx",
				models: [
					{
						modelId: "tts",
						modelName: "Voice",
						audio: { base64: "YQ==", mediaType: "audio/wav" },
						cost: 0.000123,
					},
				],
			}),
		});
	test("concurrent saves after a lost response keep one clip and award points once", async () => {
		const id = crypto.randomUUID();
		const results = await Promise.all([save(id), save(id)]);
		for (const result of results) {
			expect(result.status).toBe(201);
			expect((await result.json()).item).toMatchObject({
				id,
				models: [{ cost: 0.000123 }],
			});
		}
		expect(await db.query.playgroundAudioHistory.findMany()).toHaveLength(1);
		expect(await db.query.loungePointEvent.findMany()).toHaveLength(1);
		expect((await save(id, "test-user-id", "Different clip")).status).toBe(409);
	});
	test("rejects recovery after switching users", async () => {
		expect((await save(crypto.randomUUID(), "other-user")).status).toBe(403);
		expect(await db.query.playgroundAudioHistory.findMany()).toHaveLength(0);
	});
});
