import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { db, eq, tables } from "@llmgateway/db";

import { materializeAirsideModel } from "./airside-catalogue.js";

const PROVIDER_ID = "materialize-test-carrier";
const MODEL_ID = "materialize-test-model";
const COMPANY_ID = "materialize-test-company";

async function cleanUp() {
	await db
		.delete(tables.providerCompany)
		.where(eq(tables.providerCompany.id, COMPANY_ID));
	await db.delete(tables.provider).where(eq(tables.provider.id, PROVIDER_ID));
	await db.delete(tables.model).where(eq(tables.model.id, MODEL_ID));
}

async function materialize() {
	const [listing] = await db
		.insert(tables.providerDraftModel)
		.values({
			providerCompanyId: COMPANY_ID,
			providerId: PROVIDER_ID,
			modelName: MODEL_ID,
			externalId: MODEL_ID,
			status: "active",
		})
		.returning();
	await materializeAirsideModel(listing, {
		inputPrice: "1e-6",
		outputPrice: "2e-6",
		cachedInputPrice: null,
		requestPrice: null,
	});
}

async function readProvider() {
	return await db.query.provider.findFirst({
		where: { id: { eq: PROVIDER_ID } },
	});
}

describe("materializeAirsideModel", () => {
	beforeEach(async () => {
		await cleanUp();
		await db
			.insert(tables.providerCompany)
			.values({ id: COMPANY_ID, name: "Test Carrier" });
	});

	afterEach(cleanUp);

	it("reactivates an inactive provider row and keeps its other fields", async () => {
		await db.insert(tables.provider).values({
			id: PROVIDER_ID,
			name: "Test Carrier",
			description: "Kept",
			color: "#123456",
			status: "inactive",
		});
		const before = await readProvider();

		await materialize();

		expect(await readProvider()).toEqual({
			...before,
			status: "active",
			updatedAt: expect.any(Date),
		});
		expect(
			await db.query.modelProviderMapping.findFirst({
				where: { providerId: { eq: PROVIDER_ID } },
			}),
		).toMatchObject({ source: "airside", status: "active" });
	});

	it("does not write a provider row that is already active", async () => {
		await db.insert(tables.provider).values({
			id: PROVIDER_ID,
			name: "Test Carrier",
			description: "Kept",
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		});
		const before = await readProvider();

		await materialize();

		expect(await readProvider()).toEqual(before);
	});
});
