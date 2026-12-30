import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
	db,
	eq,
	inArray,
	ORGANIZATION_BLOCK_CATEGORIES,
	ORGANIZATION_BLOCK_SOURCES,
	tables,
} from "@llmgateway/db";
import { deleteGcsPrefix } from "@llmgateway/shared/gcs";

import { purgeDeletedProjectResponses } from "./responses-archive-purge.js";

vi.mock("@llmgateway/shared/gcs", () => ({ deleteGcsPrefix: vi.fn() }));

const DAY_MS = 24 * 60 * 60 * 1000;
const PAST_LOOKBACK_MS = 40 * DAY_MS;
const ORGS = ["rap-org", "rap-deleted-org", "rap-held-org", "rap-blocked-org"];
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
		{
			id: "rap-blocked-org",
			name: "blocked",
			billingEmail: "a@example.com",
			status: "deleted",
		},
	]);
	await db.insert(tables.organizationBlock).values({
		id: "rap-block",
		organizationId: "rap-blocked-org",
		category: ORGANIZATION_BLOCK_CATEGORIES[0],
		internalComment: "test",
		source: ORGANIZATION_BLOCK_SOURCES[0],
	});
	await db.insert(tables.project).values([
		{ id: "rap-of-blocked", name: "p", organizationId: "rap-blocked-org" },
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

test("leaves a blocked organization alone until the block is lifted", async () => {
	await purgeDeletedProjectResponses();
	const prefix = "responses/v1/rap-of-blocked/";
	expect(purgedPrefixes("one")).not.toContain(prefix);
	// Lifted, but the organization stays deleted.
	await db
		.update(tables.organizationBlock)
		.set({ unblockedAt: new Date() })
		.where(eq(tables.organizationBlock.id, "rap-block"));
	await purgeDeletedProjectResponses();
	expect(purgedPrefixes("one")).toContain(prefix);
});

test("leaves an organization blocked before block records alone", async () => {
	await db
		.update(tables.organization)
		.set({ blockReason: "Terms of service" })
		.where(eq(tables.organization.id, "rap-deleted-org"));
	await purgeDeletedProjectResponses();
	expect(purgedPrefixes("one")).toEqual(["responses/v1/rap-deleted/"]);
});

test("stops when the organization is restored during the purge", async () => {
	const answers: (boolean | undefined)[] = [];
	deletePrefix.mockImplementation(async (_bucket, prefix, options) => {
		if (!prefix.includes("/rap-of-deleted-org/")) {
			return true;
		}
		await db
			.update(tables.organization)
			.set({ status: "active" })
			.where(eq(tables.organization.id, "rap-deleted-org"));
		answers.push(await options.shouldContinue?.());
		return false;
	});
	await purgeDeletedProjectResponses();
	expect(answers).toEqual([false]);
	expect(purgedPrefixes("two")).not.toContain(
		"responses/v1/rap-of-deleted-org/",
	);
});

test("goes on in a healthy bucket while another one fails", async () => {
	deletePrefix.mockImplementation(async (bucket) => {
		if (bucket === "one") {
			throw new Error("down");
		}
		return true;
	});
	await purgeDeletedProjectResponses();
	expect(purgedPrefixes("two")).toHaveLength(2);
});

test("skips a bucket that keeps failing", async () => {
	await db
		.update(tables.organizationBlock)
		.set({ unblockedAt: new Date() })
		.where(eq(tables.organizationBlock.id, "rap-block"));
	await db.insert(tables.project).values({
		id: "rap-zz-last",
		name: "p",
		organizationId: "rap-deleted-org",
	});
	deletePrefix.mockRejectedValue(new Error("down"));
	expect(await purgeDeletedProjectResponses()).toBe(0);
	// Three per bucket, although there are four projects.
	expect(deletePrefix).toHaveBeenCalledTimes(6);
});

test("goes on after a project fails", async () => {
	deletePrefix.mockImplementation(async (_bucket, prefix) => {
		if (prefix.includes("rap-deleted/")) {
			throw new Error("down");
		}
		return true;
	});
	await purgeDeletedProjectResponses();
	expect(purgedPrefixes("two")).toEqual([
		"responses/v1/rap-deleted/",
		"responses/v1/rap-of-deleted-org/",
	]);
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
