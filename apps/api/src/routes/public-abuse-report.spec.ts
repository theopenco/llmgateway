import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { buildAbuseReportEmailHtml } from "@/routes/public-abuse-report.js";
import { deleteAll } from "@/testing.js";
import * as emailUtils from "@/utils/email.js";
import * as rateLimit from "@/utils/public-rate-limit.js";

import { db, tables } from "@llmgateway/db";

import type { MockInstance } from "vitest";

let sendTransactionalEmail: MockInstance<
	typeof emailUtils.sendTransactionalEmail
>;
let consumeRateLimit: MockInstance<typeof rateLimit.consumeRateLimit>;

const report = {
	category: "child_safety",
	description: "An app built on the gateway produces <b>abusive</b> content.",
	requestId: "req-123",
	apiKeyPrefix: "llmgtwy_abcd",
	url: "https://abuse.example/page",
	reporterEmail: "reporter@test.example",
};

async function submit(body: Record<string, unknown>, ip = "203.0.113.7") {
	return await app.request("/public/abuse-reports", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Client-Ip": ip,
		},
		body: JSON.stringify(body),
	});
}

async function storedReports() {
	return await db.select().from(tables.abuseReport);
}

describe("public abuse reports", () => {
	beforeEach(() => {
		vi.stubEnv("ABUSE_REPORT_EMAIL", "abuse@test.example");
		vi.stubEnv("CLIENT_IP_HEADER", "x-client-ip");
		consumeRateLimit = vi
			.spyOn(rateLimit, "consumeRateLimit")
			.mockResolvedValue(true);
		sendTransactionalEmail = vi
			.spyOn(emailUtils, "sendTransactionalEmail")
			.mockResolvedValue(true);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("stores the report and emails the abuse inbox", async () => {
		const res = await submit(report);

		expect(res.status).toBe(200);
		const body = await res.json();
		const [row] = await storedReports();
		expect(body).toMatchObject({ success: true, reference: row?.id });
		expect(row).toMatchObject({
			category: "child_safety",
			status: "new",
			requestId: "req-123",
			apiKeyPrefix: "llmgtwy_abcd",
			reporterEmail: "reporter@test.example",
		});
		expect(row?.notifiedAt).toBeInstanceOf(Date);
		expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
		const mail = sendTransactionalEmail.mock.calls[0]![0];
		expect(mail.to).toBe("abuse@test.example");
		expect(mail.subject).toContain("Child safety");
		expect(mail.html).toContain("&lt;b&gt;abusive&lt;/b&gt;");
		expect(mail.html).not.toContain("<b>abusive</b>");
	});

	test("optional fields may be left empty", async () => {
		const res = await submit({
			category: "fraud",
			description: "Someone is reselling stolen keys.",
			requestId: "",
			apiKeyPrefix: "",
			url: "",
			reporterEmail: "",
		});

		expect(res.status).toBe(200);
		const [row] = await storedReports();
		expect(row).toMatchObject({
			requestId: null,
			apiKeyPrefix: null,
			url: null,
			reporterEmail: null,
		});
	});

	test("refuses a full API key in the prefix field", async () => {
		const res = await submit({
			...report,
			apiKeyPrefix: `llmgtwy_${"x".repeat(32)}`,
		});

		expect(res.status).toBe(400);
		expect(await storedReports()).toHaveLength(0);
	});

	// Outside production, or to a reserved domain, the helper skips the send.
	test("a skipped send is not marked emailed", async () => {
		sendTransactionalEmail.mockResolvedValueOnce(false);

		expect((await submit(report)).status).toBe(200);
		const [row] = await storedReports();
		expect(row?.notifiedAt).toBeNull();
		expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
	});

	test("keeps the report when the abuse inbox is not configured", async () => {
		vi.stubEnv("ABUSE_REPORT_EMAIL", "");

		expect((await submit(report)).status).toBe(200);
		const [row] = await storedReports();
		expect(row?.notifiedAt).toBeNull();
		expect(sendTransactionalEmail).not.toHaveBeenCalled();
	});

	test("keeps the report when the email fails", async () => {
		sendTransactionalEmail.mockRejectedValueOnce(new Error("down"));

		expect((await submit(report)).status).toBe(200);
		const [row] = await storedReports();
		expect(row?.notifiedAt).toBeNull();
	});

	test("rejects honeypot and too-fast submissions without storing", async () => {
		expect((await submit({ ...report, honeypot: "bot" })).status).toBe(400);
		expect((await submit({ ...report, timestamp: Date.now() })).status).toBe(
			400,
		);
		expect(await storedReports()).toHaveLength(0);
	});

	test("rate limits per client IP", async () => {
		consumeRateLimit.mockResolvedValueOnce(false);

		expect((await submit(report)).status).toBe(429);
		expect(await storedReports()).toHaveLength(0);
		expect(consumeRateLimit.mock.calls[0]![0]).toBe(
			"abuse_report_rate_limit:203.0.113.7",
		);
	});
});

test("the admin link escapes the configured base URL path", () => {
	vi.stubEnv("ADMIN_URL", "https://admin.test.example/");
	const html = buildAbuseReportEmailHtml({
		id: "report-1",
		createdAt: new Date(),
		updatedAt: new Date(),
		category: "other",
		description: "d",
		requestId: null,
		apiKeyPrefix: null,
		url: null,
		reporterEmail: null,
		ipAddress: null,
		userAgent: null,
		notifiedAt: null,
		status: "new",
		notes: null,
		updatedByUserId: null,
	});
	vi.unstubAllEnvs();
	expect(html).toContain(
		'href="https://admin.test.example/abuse-reports/report-1"',
	);
});
