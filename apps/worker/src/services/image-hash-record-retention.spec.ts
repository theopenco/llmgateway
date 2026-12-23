import { afterEach, describe, expect, test } from "vitest";

import { db, eq, tables } from "@llmgateway/db";

import {
	cleanupExpiredImageHashRecords,
	IMAGE_HASH_RECORD_RETENTION_DAYS,
} from "./image-hash-record-retention.js";

const ORG = "retention-image-hash-org";
const DAY_MS = 86_400_000;

function row(id: string, createdAt: Date) {
	return {
		id,
		createdAt,
		requestId: `req-${id}`,
		organizationId: ORG,
		projectId: "project",
		apiKeyId: "key",
		endpoint: "chat",
		direction: "input",
		imageIndex: 0,
		sha256: "a".repeat(64),
		md5: "b".repeat(32),
	};
}

describe("cleanupExpiredImageHashRecords", () => {
	afterEach(async () => {
		await db
			.delete(tables.imageHashRecord)
			.where(eq(tables.imageHashRecord.organizationId, ORG));
		await db.delete(tables.organization).where(eq(tables.organization.id, ORG));
	});

	test("deletes records older than the retention period and keeps newer ones", async () => {
		const now = new Date("2026-12-20T00:00:00Z");
		const retentionMs = IMAGE_HASH_RECORD_RETENTION_DAYS * DAY_MS;
		await db
			.insert(tables.imageHashRecord)
			.values([
				row("old", new Date(now.getTime() - retentionMs - DAY_MS)),
				row("new", new Date(now.getTime() - retentionMs + DAY_MS)),
			]);
		expect(await cleanupExpiredImageHashRecords(now)).toBe(1);
		const left = await db.query.imageHashRecord.findMany({
			where: { organizationId: { eq: ORG } },
		});
		expect(left.map((entry) => entry.id)).toEqual(["new"]);
	});

	test("keeps records of an organization on legal hold", async () => {
		const now = new Date("2026-12-20T00:00:00Z");
		await db.insert(tables.organization).values({
			id: ORG,
			name: "Held",
			billingEmail: "held@example.com",
			legalHoldUntil: new Date(now.getTime() + DAY_MS),
		});
		const twoRetentionPeriods = 2 * IMAGE_HASH_RECORD_RETENTION_DAYS * DAY_MS;
		await db
			.insert(tables.imageHashRecord)
			.values(row("held", new Date(now.getTime() - twoRetentionPeriods)));
		expect(await cleanupExpiredImageHashRecords(now)).toBe(0);
	});
});
