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
	const save = (id: string, ownerId = "test-user-id", base64 = "YQ==") =>
		app.request("/playground/audio-history", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({
				id,
				ownerId,
				prompt: "A greeting",
				voice: "onyx",
				models: [
					{
						modelId: "tts",
						modelName: "Voice",
						audio: { base64, mediaType: "audio/wav" },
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
		expect((await save(id, "test-user-id", "Yg==")).status).toBe(409);
	});
	test("a delayed comparison completes a partial save without changing delivered clips or awarding twice", async () => {
		const id = crypto.randomUUID();
		const send = (clips: (string | null)[]) =>
			app.request("/playground/audio-history", {
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					id,
					ownerId: "test-user-id",
					prompt: "One pair",
					models: clips.map((base64) => ({
						modelId: "tts",
						modelName: "Voice",
						audio: base64 ? { base64, mediaType: "audio/wav" } : null,
						...(base64 ? { cost: 0.000123 } : { error: "No result" }),
					})),
				}),
			});
		const first = [null, "Yg==", null];
		expect((await send(first)).status).toBe(201);
		const saves = await Promise.all([
			send(["YQ==", "Yg==", null]),
			send([null, "Yg==", "Yw=="]),
		]);
		expect(saves.map((result) => result.status)).toEqual([201, 201]);
		const stale = await send(first);
		expect(stale.status).toBe(201);
		expect((await stale.json()).item.models).toMatchObject(
			["YQ==", "Yg==", "Yw=="].map((base64) => ({
				audio: { base64 },
				cost: 0.000123,
			})),
		);
		expect((await send([null, "Zg==", null])).status).toBe(409);
		expect(await db.query.playgroundAudioHistory.findMany()).toHaveLength(1);
		expect(await db.query.loungePointEvent.findMany()).toHaveLength(1);
	});
	test("recovery keeps a renamed clip and never restores a deletion", async () => {
		const id = crypto.randomUUID();
		await save(id);
		const url = "/playground/audio-history/" + id;
		const headers = { Cookie: cookie, "Content-Type": "application/json" };
		const rename = () =>
			app.request(url, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ prompt: "My edit" }),
			});
		expect((await rename()).status).toBe(200);
		expect((await (await save(id)).json()).item.prompt).toBe("My edit");
		expect((await app.request(url, { method: "DELETE", headers })).status).toBe(
			200,
		);
		expect((await save(id)).status).toBe(410);
		expect((await rename()).status).toBe(404);
		const list = await app.request("/playground/audio-history", { headers });
		expect((await list.json()).items).toHaveLength(0);
		const row = await db.query.playgroundAudioHistory.findFirst({
			where: { id },
		});
		expect(row).toMatchObject({
			models: [],
			prompt: "",
			voice: null,
			organizationId: null,
		});
		expect(await db.query.loungePointEvent.findMany()).toHaveLength(1);
	});
	test("rejects recovery after switching users", async () => {
		expect((await save(crypto.randomUUID(), "other-user")).status).toBe(403);
		expect(await db.query.playgroundAudioHistory.findMany()).toHaveLength(0);
	});
});
