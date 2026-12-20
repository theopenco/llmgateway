import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, eq, openChildSafetyReviewCase, tables } from "@llmgateway/db";

import { processChildSafetyReviewEmails } from "./child-safety-review-emails.js";

import type { ChildSafetyEmail } from "./child-safety-review-emails.js";

const ORG_ID = "cs-email-org";

async function cleanup() {
	await db.delete(tables.childSafetyReviewHit);
	await db.delete(tables.childSafetyReviewCase);
	await db
		.delete(tables.platformAuditLog)
		.where(
			eq(tables.platformAuditLog.resourceType, "child_safety_review_case"),
		);
	await db
		.delete(tables.userOrganization)
		.where(eq(tables.userOrganization.organizationId, ORG_ID));
	await db.delete(tables.user).where(eq(tables.user.id, "cs-owner"));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

describe("processChildSafetyReviewEmails", () => {
	let sent: ChildSafetyEmail[];
	const send = async (email: ChildSafetyEmail) => {
		sent.push(email);
	};

	beforeEach(async () => {
		await cleanup();
		sent = [];
		vi.stubEnv("CHILD_SAFETY_REVIEW_ALERT_EMAILS", "tns@example.com");
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Email Org",
			billingEmail: "billing@example.com",
		});
		await db.insert(tables.user).values({
			id: "cs-owner",
			name: "Owner",
			email: "owner@example.com",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "cs-owner",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await cleanup();
	});

	const evidence = {
		organizationId: ORG_ID,
		source: "content_filter",
		trigger: "image_sexual_and_minors",
		requestId: "req-email",
		score: 0.95,
	};

	test("alerts reviewers once per case, without owners when not suspended", async () => {
		const { caseId } = await openChildSafetyReviewCase(evidence);
		await processChildSafetyReviewEmails(send);
		await processChildSafetyReviewEmails(send);

		expect(sent).toHaveLength(1);
		expect(sent[0].to).toEqual(["tns@example.com"]);
		expect(sent[0].text).toContain(caseId);
		expect(sent[0].text).toContain(ORG_ID);
	});

	test("notifies owners of a suspension with a neutral notice", async () => {
		await openChildSafetyReviewCase(evidence, { autoSuspend: true });
		await processChildSafetyReviewEmails(send);
		await processChildSafetyReviewEmails(send);

		const owner = sent.filter((email) =>
			email.to.includes("owner@example.com"),
		);
		expect(owner).toHaveLength(1);
		expect(owner[0].text).toContain("Email Org");
		expect(/child|minor|csam/i.test(owner[0].text + owner[0].subject)).toBe(
			false,
		);
	});

	test("a hit that arrives while an alert is sent is alerted again", async () => {
		const { caseId } = await openChildSafetyReviewCase(evidence);
		let raced = false;
		await processChildSafetyReviewEmails(async (email) => {
			sent.push(email);
			if (!raced) {
				raced = true;
				// A list match joins the case and resets the alert meanwhile.
				await openChildSafetyReviewCase(
					{ ...evidence, requestId: "req-email-2" },
					{ matchAlertKeys: ["confirmed:image-a:list-a"] },
				);
			}
		});
		const [row] = await db
			.select()
			.from(tables.childSafetyReviewCase)
			.where(eq(tables.childSafetyReviewCase.id, caseId));
		expect(row.reviewersAlertedAt).toBeNull();
		await processChildSafetyReviewEmails(send);
		expect(sent).toHaveLength(2);
		expect(sent[1].text).toContain("Hits so far: 2");
	});

	test("a hit that asks for no new alert while one is sent sends no second email", async () => {
		await openChildSafetyReviewCase(evidence);
		let raced = false;
		await processChildSafetyReviewEmails(async (email) => {
			sent.push(email);
			if (!raced) {
				raced = true;
				await openChildSafetyReviewCase({
					...evidence,
					requestId: "req-email-3",
				});
			}
		});
		await processChildSafetyReviewEmails(send);
		expect(sent).toHaveLength(1);
	});

	test("new confirmed images on one list wait for the daily repeat, which counts them", async () => {
		const keys = (image: number) => [`confirmed:image-${image}:list-a`];
		const at = (day: number, hour: number, minute = 0) =>
			new Date(Date.UTC(2026, 11, day, hour, minute));
		const hit = (image: number, now: Date) =>
			openChildSafetyReviewCase(
				{ ...evidence, requestId: `req-image-${image}-${now.getTime()}` },
				{ matchAlertKeys: keys(image), now },
			);
		await hit(0, at(1, 10));
		await processChildSafetyReviewEmails(send, at(1, 10, 1));
		expect(sent).toHaveLength(1);
		expect(sent[0].text).toContain("Confirmed images: 1");
		// Nine more confirmed images, ten in all: still one alert.
		for (let image = 1; image <= 9; image++) {
			await hit(image, at(1, 11, image));
		}
		await processChildSafetyReviewEmails(send, at(1, 12));
		expect(sent).toHaveLength(1);
		// A day after the alert, a resent image alerts with the nine new ones.
		await hit(0, at(2, 10, 1));
		await processChildSafetyReviewEmails(send, at(2, 10, 2));
		expect(sent).toHaveLength(2);
		expect(sent[1].text).toContain(
			"New confirmed images since the last alert: 9",
		);
		// The repeat is acknowledged: the next pass sends nothing.
		await processChildSafetyReviewEmails(send, at(2, 10, 3));
		expect(sent).toHaveLength(2);
		// The next repeat counts only what came after that alert.
		await hit(10, at(2, 11));
		await hit(3, at(3, 10, 3));
		await processChildSafetyReviewEmails(send, at(3, 10, 4));
		expect(sent).toHaveLength(3);
		expect(sent[2].text).toContain(
			"New confirmed images since the last alert: 1",
		);
	});

	test("a list match from before alert keys counts: an unconfirmed one sends no second email", async () => {
		await openChildSafetyReviewCase({
			...evidence,
			trigger: "image_csam_match",
			requestId: "req-legacy",
		});
		await processChildSafetyReviewEmails(send);
		await openChildSafetyReviewCase(
			{ ...evidence, trigger: "image_unconfirmed_match", requestId: "req-new" },
			{ matchAlertKeys: ["unconfirmed:image-1:list-a"] },
		);
		await processChildSafetyReviewEmails(send);
		expect(sent).toHaveLength(1);
	});

	test("keeps a case pending when no reviewer address is configured", async () => {
		vi.stubEnv("CHILD_SAFETY_REVIEW_ALERT_EMAILS", "");
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
		const { caseId } = await openChildSafetyReviewCase(evidence);
		await processChildSafetyReviewEmails(send);
		expect(sent).toHaveLength(0);
		const [row] = await db
			.select()
			.from(tables.childSafetyReviewCase)
			.where(eq(tables.childSafetyReviewCase.id, caseId));
		expect(row.reviewersAlertedAt).toBeNull();
	});
});
