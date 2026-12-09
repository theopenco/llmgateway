import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { app } from "@/index.js";

import { db, eq, tables } from "@llmgateway/db";

const MODEL_ID = "inference-location-spec-model";
const PROVIDER_ID = "aws-bedrock";

describe("GET /internal/models inference location", () => {
	let insertedProvider = false;

	beforeAll(async () => {
		const inserted = await db
			.insert(tables.provider)
			.values({ id: PROVIDER_ID, name: "AWS Bedrock", description: "spec" })
			.onConflictDoNothing()
			.returning({ id: tables.provider.id });
		insertedProvider = inserted.length > 0;
		await db.insert(tables.model).values({ id: MODEL_ID, family: "spec" });
		await db.insert(tables.modelProviderMapping).values(
			[null, "eu", "eu-west-2"].map((region) => ({
				id: `${MODEL_ID}-${region ?? "root"}`,
				modelId: MODEL_ID,
				providerId: PROVIDER_ID,
				externalId: "spec.model",
				region,
			})),
		);
	});

	afterAll(async () => {
		await db.delete(tables.model).where(eq(tables.model.id, MODEL_ID));
		if (insertedProvider) {
			await db
				.delete(tables.provider)
				.where(eq(tables.provider.id, PROVIDER_ID));
		}
	});

	test("derives inferenceLocation and regionLabel from the region", async () => {
		const res = await app.request("/internal/models");
		expect(res.status).toBe(200);
		const { models } = (await res.json()) as {
			models: {
				id: string;
				mappings: {
					region: string | null;
					inferenceLocation: string;
					regionLabel: string | null;
				}[];
			}[];
		};
		const mappings = models.find((model) => model.id === MODEL_ID)?.mappings;
		const byRegion = Object.fromEntries(
			(mappings ?? []).map((mapping) => [
				mapping.region ?? "root",
				{
					inferenceLocation: mapping.inferenceLocation,
					regionLabel: mapping.regionLabel,
				},
			]),
		);
		expect(byRegion).toEqual({
			root: { inferenceLocation: "global", regionLabel: null },
			eu: { inferenceLocation: "eu", regionLabel: "EU" },
			"eu-west-2": { inferenceLocation: "uk", regionLabel: "EU (London)" },
		});
	});
});
