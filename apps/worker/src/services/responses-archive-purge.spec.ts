import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { db, eq, inArray, tables } from "@llmgateway/db";
import { deleteGcsPrefix } from "@llmgateway/shared/gcs";

import { purgeDeletedProjectResponses } from "./responses-archive-purge.js";

vi.mock("@llmgateway/shared/gcs", () => ({ deleteGcsPrefix: vi.fn() }));

const DAY_MS = 24 * 60 * 60 * 1000;
const PAST_LOOKBACK_MS = 40 * DAY_MS;
const ORGS = ["rap-org", "rap-deleted-org", "rap-held-org"];
const deletePrefix = vi.mocked(deleteGcsPrefix);

beforeEach(async () => {
	deletePrefix.mockReset().mockResolvedValue(true);
	vi.stubEnv("RESPONSES_STORAGE_PURGE_BUCKETS", "one, two");
	await db.insert(tables.organization).values([
		{ id: "rap-org", name: "org", billingEmail: "a@example.com" },
		{
			id: "rap-deleted-org",
			name: "deleted",
			billingEmail: "a@example.com",
			status: "deleted",
		},
		{
			id: "rap-held-org",
			name: "held",
			billingEmail: "a@example.com",
			legalHoldUntil: new Date(Date.now() + DAY_MS),
		},
	]);
	await db.insert(tables.project).values([
		{ id: "rap-active", name: "p", organizationId: "rap-org" },
		{
			id: "rap-deleted",
			name: "p",
			organizationId: "rap-org",
			status: "deleted",
		},
		{
			id: "rap-old",
			name: "p",
			organizationId: "rap-org",
			status: "deleted",
			updatedAt: new Date(Date.now() - PAST_LOOKBACK_MS),
		},
		{ id: "rap-of-deleted-org", name: "p", organizationId: "rap-deleted-org" },
		{
			id: "rap-held",
			name: "p",
			organizationId: "rap-held-org",
			status: "deleted",
		},
	]);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(inArray(tables.organization.id, ORGS));
});

function purgedPrefixes(bucket: string): string[] {
	return deletePrefix.mock.calls
		.filter(([name, prefix]) => name === bucket && prefix.includes("/rap-"))
		.map(([, prefix]) => prefix)
		.sort();
}

test("purges recently deleted projects from every bucket", async () => {
	await purgeDeletedProjectResponses();
	const expected = [
		"responses/v1/rap-deleted/",
		"responses/v1/rap-of-deleted-org/",
	];
	expect(purgedPrefixes("one")).toEqual(expected);
	expect(purgedPrefixes("two")).toEqual(expected);
});

test("goes on after a project fails", async () => {
	deletePrefix.mockImplementation(async (_bucket, prefix) => {
		if (prefix.includes("rap-deleted/")) {
			throw new Error("down");
		}
		return true;
	});
	await purgeDeletedProjectResponses();
	expect(purgedPrefixes("two")).toEqual(["responses/v1/rap-of-deleted-org/"]);
});

test("stops at a legal hold placed during the purge, and on shutdown", async () => {
	const answers: (boolean | undefined)[] = [];
	let stop = false;
	deletePrefix.mockImplementation(async (_bucket, prefix, options) => {
		if (!prefix.includes("/rap-deleted/")) {
			return true;
		}
		answers.push(await options.shouldContinue?.());
		await db
			.update(tables.organization)
			.set({ legalHoldUntil: new Date(Date.now() + DAY_MS) })
			.where(eq(tables.organization.id, "rap-org"));
		answers.push(await options.shouldContinue?.());
		await db
			.update(tables.organization)
			.set({ legalHoldUntil: null })
			.where(eq(tables.organization.id, "rap-org"));
		stop = true;
		answers.push(await options.shouldContinue?.());
		return false;
	});
	await purgeDeletedProjectResponses(new Date(), () => stop);
	expect(answers).toEqual([true, false, false]);
	// The second bucket is left alone.
	expect(purgedPrefixes("two")).toEqual([]);
});

test("does nothing without a bucket", async () => {
	vi.stubEnv("RESPONSES_STORAGE_PURGE_BUCKETS", "");
	expect(await purgeDeletedProjectResponses()).toBe(0);
	expect(deletePrefix).not.toHaveBeenCalled();
});
