import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { db, inArray, tables, eq } from "@llmgateway/db";

const ORGS = ["refund-backfill-org", "refund-backfill-other"];
interface Report {
	changes: Array<{ id: string; after: string }>;
	skipped: Array<{ id: string; reason: string }>;
	upToDate: number;
}

function runBackfill(...args: string[]): Report {
	const url = new URL(process.env.DATABASE_URL!);
	if (
		!["localhost", "127.0.0.1", "postgres"].includes(url.hostname) ||
		!url.pathname.includes("test")
	) {
		throw new Error("Backfill test requires the isolated test database");
	}
	return JSON.parse(
		execFileSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"packages/scripts/src/backfill-refund-descriptions.ts",
				"--json",
				`--org=${ORGS[0]}`,
				...args,
			],
			{
				encoding: "utf8",
				timeout: 60000,
				maxBuffer: 8 * 1024 * 1024,
				env: { ...process.env, DATABASE_URL: url.toString() },
			},
		),
	) as Report;
}

describe("refund description backfill CLI", () => {
	let reportDir: string;
	beforeEach(async () => {
		reportDir = mkdtempSync(join(tmpdir(), "refund-backfill-"));
		await db.insert(tables.organization).values(
			ORGS.map((id) => ({
				id,
				name: "Test Organization",
				billingEmail: "test@example.com",
			})),
		);
		await db.insert(tables.transaction).values([
			{
				id: "backfill-original",
				organizationId: ORGS[0],
				type: "dev_plan_start",
				amount: "20",
				description: "DevPass Pro",
			},
			{
				id: "backfill-foreign-original",
				organizationId: ORGS[1],
				type: "chat_plan_start",
				amount: "20",
				description: "Other organization's purchase",
			},
			{
				id: "backfill-partial",
				organizationId: ORGS[0],
				type: "credit_refund",
				amount: "5",
				description: "Credit refund [backfilled]",
				relatedTransactionId: "backfill-original",
			},
			{
				id: "backfill-subscription",
				organizationId: ORGS[0],
				type: "subscription_refund",
				amount: "5",
				description:
					"Subscription refund: $5.00 (25.0% of original purchase) [backfilled]",
				relatedTransactionId: "backfill-original",
			},
			{
				id: "backfill-failed-original",
				organizationId: ORGS[0],
				type: "credit_topup",
				amount: "20",
				status: "failed",
				description: "Credit top-up failed via Stripe",
			},
			{
				id: "backfill-failed-refund",
				organizationId: ORGS[0],
				type: "credit_refund",
				amount: "5",
				description: "Credit refund: $5.00 (25.0% of original purchase)",
				relatedTransactionId: "backfill-failed-original",
			},
			{
				id: "backfill-full",
				organizationId: ORGS[0],
				type: "credit_refund",
				amount: "20",
				description: "Credit refund",
				relatedTransactionId: "backfill-original",
			},
			{
				id: "backfill-custom",
				organizationId: ORGS[0],
				type: "credit_refund",
				amount: "5",
				description: "Enterprise license fee refund: $5.00",
				relatedTransactionId: "backfill-original",
			},
			{
				id: "backfill-no-link",
				organizationId: ORGS[0],
				type: "credit_refund",
				amount: "5",
				description: "Keep legacy wording",
			},
			{
				id: "backfill-missing",
				organizationId: ORGS[0],
				type: "credit_refund",
				amount: "5",
				description: "Keep legacy wording",
				relatedTransactionId: "missing-original",
			},
			{
				id: "backfill-cross-org",
				organizationId: ORGS[0],
				type: "credit_refund",
				amount: "5",
				description: "Keep legacy wording",
				relatedTransactionId: "backfill-foreign-original",
			},
			{
				id: "backfill-other-refund",
				organizationId: ORGS[1],
				type: "credit_refund",
				amount: "20",
				description: "Do not modify",
				relatedTransactionId: "backfill-foreign-original",
			},
		]);
	});
	afterEach(async () => {
		rmSync(reportDir, { recursive: true, force: true });
		await db
			.delete(tables.transaction)
			.where(inArray(tables.transaction.organizationId, ORGS));
		await db
			.delete(tables.organization)
			.where(inArray(tables.organization.id, ORGS));
	});

	it("dry-runs without writes and commits only same-org descriptions idempotently", async () => {
		const before = await db.query.transaction.findMany({
			where: { organizationId: { in: ORGS } },
			orderBy: { id: "asc" },
		});
		const dry = runBackfill();
		expect(dry.changes).toHaveLength(3);
		expect(dry.skipped).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "backfill-no-link",
					reason: "no_related_transaction",
				}),
				expect.objectContaining({
					id: "backfill-missing",
					reason: "original_missing",
				}),
				expect.objectContaining({
					id: "backfill-cross-org",
					reason: "original_organization_mismatch",
				}),
				expect.objectContaining({
					id: "backfill-custom",
					reason: "custom_description",
				}),
				expect.objectContaining({
					id: "backfill-failed-refund",
					reason: "original_not_completed",
				}),
			]),
		);
		expect(
			await db.query.transaction.findMany({
				where: { organizationId: { in: ORGS } },
				orderBy: { id: "asc" },
			}),
		).toEqual(before);
		expect(() => runBackfill("--commit")).toThrow();
		const reportPath = join(reportDir, "applied.json");
		const applied = runBackfill("--commit", `--out=${reportPath}`);
		expect(JSON.parse(readFileSync(reportPath, "utf8"))).toEqual(
			expect.objectContaining({ commit: true, changes: applied.changes }),
		);
		expect(applied.changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "backfill-partial",
					after: "Partial refund (25.0%): DevPass Pro [backfilled]",
				}),
				expect.objectContaining({
					id: "backfill-full",
					after: "Refund: DevPass Pro",
				}),
				expect.objectContaining({
					id: "backfill-subscription",
					after: "Partial refund (25.0%): DevPass Pro [backfilled]",
				}),
			]),
		);
		const after = await db.query.transaction.findMany({
			where: { organizationId: { in: ORGS } },
			orderBy: { id: "asc" },
		});
		expect(
			after.map((row, index) => ({
				...row,
				description: before[index].description,
				updatedAt: before[index].updatedAt,
			})),
		).toEqual(before);
		for (const row of after.filter(
			(row) => !applied.changes.some((change) => change.id === row.id),
		)) {
			expect(row).toEqual(before.find((original) => original.id === row.id));
		}
		for (const change of applied.changes) {
			expect(after.find((row) => row.id === change.id)?.description).toBe(
				change.after,
			);
		}
		const repeated = runBackfill(
			"--commit",
			`--out=${join(reportDir, "repeated.json")}`,
		);
		expect(repeated.changes).toEqual([]);
		expect(repeated.upToDate).toBe(3);
	}, 120000);

	it("flushes large JSON reports through a pipe", async () => {
		await db
			.update(tables.transaction)
			.set({ description: "Purchase ".repeat(20000) })
			.where(eq(tables.transaction.id, "backfill-original"));
		const report = runBackfill();
		expect(report.changes).toHaveLength(3);
		expect(report.changes.every((change) => change.after.length > 100000)).toBe(
			true,
		);
	}, 60000);

	it("skips cross-org originals in the Stripe reconciliation backfill before any API call", async () => {
		await db
			.update(tables.transaction)
			.set({ type: "dev_plan_start" })
			.where(eq(tables.transaction.id, "backfill-foreign-original"));
		await db
			.update(tables.transaction)
			.set({ stripePaymentIntentId: "pi_cross_org_fixture" })
			.where(eq(tables.transaction.id, "backfill-cross-org"));
		const blockNetwork =
			'import https from "node:https"; https.request = () => { throw new Error("Network forbidden in refund fixture"); };';
		// Pass 2 lists every Stripe refund, so only pass 1 must finish offline.
		const { stdout } = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"--import",
				`data:text/javascript,${encodeURIComponent(blockNetwork)}`,
				"packages/scripts/src/backfill-stripe-refunds.ts",
				"--payment-intent=pi_cross_org_fixture",
			],
			{
				encoding: "utf8",
				timeout: 60000,
				env: {
					...process.env,
					STRIPE_SECRET_KEY: ["sk", "test", "refund_fixture"].join("_"),
				},
			},
		);
		const [pass1, pass2] = stdout.split("=== Pass 2");
		expect(pass1).toContain("Skipping 1 non-DevPass legacy refund row(s).");
		expect(pass1).toContain("No legacy DevPass refund rows to backfill.");
		expect(pass2).toBeDefined();
	}, 60000);

	it("caps examined rows", () => {
		const report = runBackfill("--limit=1");
		expect(
			report.changes.length + report.skipped.length + report.upToDate,
		).toBe(1);
	}, 60000);
});
