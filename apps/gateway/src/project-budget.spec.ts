import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";

import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const TOKEN = ["project", "budget", "token"].join("-");
const KEY_ID = "project-budget-key";
const PROJECT_ID = "project-id";

function chat() {
	return app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${TOKEN}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			model: "openai/gpt-4o-mini",
			messages: [{ role: "user", content: "hi" }],
		}),
	});
}

function embeddings() {
	return app.request("/v1/embeddings", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${TOKEN}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			model: "openai/text-embedding-3-small",
			input: "hi",
		}),
	});
}

async function errorCode(res: Response): Promise<string | undefined> {
	const body = (await res.json()) as { error?: { code?: string } };
	return body.error?.code;
}

describe("project budgets", () => {
	createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: KEY_ID,
			...hashApiKeyForStorage(TOKEN),
			projectId: PROJECT_ID,
			description: "Budget key",
			createdBy: "user-id",
		});
	});

	afterEach(async () => {
		await db
			.delete(tables.apiKeyHourlyStats)
			.where(eq(tables.apiKeyHourlyStats.projectId, PROJECT_ID));
	});

	test("blocks every entry point once the all-time limit is reached", async () => {
		// A deleted key's spend still counts toward the project.
		await db.insert(tables.apiKey).values({
			id: "project-budget-deleted-key",
			...hashApiKeyForStorage(`${TOKEN}-deleted`),
			projectId: PROJECT_ID,
			description: "Deleted key",
			createdBy: "user-id",
			status: "deleted",
			usage: "3",
		});
		await db
			.update(tables.apiKey)
			.set({ usage: "5" })
			.where(eq(tables.apiKey.id, KEY_ID));
		await db
			.update(tables.project)
			.set({ usageLimit: "8" })
			.where(eq(tables.project.id, PROJECT_ID));

		const chatRes = await chat();
		expect(chatRes.status).toBe(401);
		expect(await errorCode(chatRes)).toBe("project_usage_limit_exceeded");

		const embeddingsRes = await embeddings();
		expect(embeddingsRes.status).toBe(401);
		expect(await errorCode(embeddingsRes)).toBe("project_usage_limit_exceeded");

		// Retrieving a video adds no spend, so it is not blocked.
		const videoRes = await app.request("/v1/videos/video_missing", {
			headers: { Authorization: `Bearer ${TOKEN}` },
		});
		expect(videoRes.status).not.toBe(401);
	});

	test("enforces the period limit only over the current window", async () => {
		await db
			.update(tables.project)
			.set({
				periodUsageLimit: "2",
				periodUsageDurationValue: 1,
				periodUsageDurationUnit: "day",
			})
			.where(eq(tables.project.id, PROJECT_ID));

		// Spend from three days ago has rolled out of a one-day window.
		const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
		const old = new Date(Date.now() - threeDaysMs);
		old.setMinutes(0, 0, 0);
		await db.insert(tables.apiKeyHourlyStats).values({
			apiKeyId: KEY_ID,
			projectId: PROJECT_ID,
			hourTimestamp: old,
			cost: 50,
		});
		expect(await errorCode(await chat())).not.toBe(
			"project_usage_limit_exceeded",
		);

		const currentHour = new Date();
		currentHour.setMinutes(0, 0, 0);
		await cdb.insert(tables.apiKeyHourlyStats).values({
			apiKeyId: KEY_ID,
			projectId: PROJECT_ID,
			hourTimestamp: currentHour,
			cost: 2,
		});

		const res = await chat();
		expect(res.status).toBe(401);
		const body = (await res.json()) as {
			error: { code: string; message: string };
		};
		expect(body.error.code).toBe("project_usage_limit_exceeded");
		expect(body.error.message).toMatch(/current period usage limit/);
	});

	test("a budget edit through the cached client takes effect immediately", async () => {
		await db
			.update(tables.apiKey)
			.set({ usage: "5" })
			.where(eq(tables.apiKey.id, KEY_ID));

		// Warm the cached project row without a budget.
		expect(await errorCode(await chat())).not.toBe(
			"project_usage_limit_exceeded",
		);

		// The API writes budgets through cdb, which evicts the cached row.
		await cdb
			.update(tables.project)
			.set({ usageLimit: "5" })
			.where(eq(tables.project.id, PROJECT_ID));

		expect(await errorCode(await chat())).toBe("project_usage_limit_exceeded");
	});
});
