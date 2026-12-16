import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { createRoute } from "@/utils/create-route.js";
import { sendTransactionalEmail } from "@/utils/email.js";
import { consumeRateLimit } from "@/utils/public-rate-limit.js";

import { db, eq, tables } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	ABUSE_REPORT_API_KEY_PREFIX_MAX,
	ABUSE_REPORT_CATEGORIES,
	ABUSE_REPORT_CATEGORY_LABELS,
	ABUSE_REPORT_DESCRIPTION_MAX,
	ABUSE_REPORT_REQUEST_ID_MAX,
	ABUSE_REPORT_URL_MAX,
} from "@llmgateway/shared/abuse-report";
import { getClientIpFromContext } from "@llmgateway/shared/client-ip";
import { escapeHtml } from "@llmgateway/shared/email-unsubscribe";

import type { ServerTypes } from "@/vars.js";

export const publicAbuseReport = new OpenAPIHono<ServerTypes>();

const REPORTS_PER_IP_PER_HOUR = 5;
const HOUR_SECONDS = 60 * 60;
const MIN_FILL_MS = 3000;
const SEND_TIMEOUT_MS = 10_000;

// Optional text fields arrive as "" from the form.
function optionalText(max: number) {
	return z
		.string()
		.trim()
		.max(max)
		.optional()
		.transform((value) => (value ? value : null));
}

const abuseReportSchema = z.object({
	category: z.enum(ABUSE_REPORT_CATEGORIES),
	description: z
		.string()
		.trim()
		.min(10, "Please describe the abuse in at least 10 characters")
		.max(ABUSE_REPORT_DESCRIPTION_MAX),
	requestId: optionalText(ABUSE_REPORT_REQUEST_ID_MAX),
	apiKeyPrefix: optionalText(ABUSE_REPORT_API_KEY_PREFIX_MAX),
	url: optionalText(ABUSE_REPORT_URL_MAX),
	reporterEmail: z
		.union([z.literal(""), z.string().trim().email("Invalid email address")])
		.optional()
		.transform((value) => (value ? value : null)),
	honeypot: z.string().max(1000).optional(),
	timestamp: z.number().optional(),
});

const responseSchema = z.object({
	success: z.boolean(),
	message: z.string(),
	reference: z.string().optional(),
});

const submitAbuseReport = createRoute({
	method: "post",
	path: "/",
	request: {
		body: { content: { "application/json": { schema: abuseReportSchema } } },
	},
	responses: {
		200: {
			content: { "application/json": { schema: responseSchema } },
			description: "Report stored and sent to the trust & safety team.",
		},
		400: {
			content: { "application/json": { schema: responseSchema } },
			description: "Rejected by spam checks.",
		},
		429: {
			content: { "application/json": { schema: responseSchema } },
			description: "Too many reports from this client.",
		},
	},
});

type AbuseReport = typeof tables.abuseReport.$inferSelect;

export function buildAbuseReportEmailHtml(report: AbuseReport): string {
	const adminUrl = (
		process.env.ADMIN_URL ?? "https://admin.llmgateway.io"
	).replace(/\/$/, "");
	const field = (label: string, value: string | null) =>
		`<p><strong>${label}:</strong> ${value ? escapeHtml(value) : "—"}</p>`;
	return `<!DOCTYPE html>
<html>
	<head>
		<meta charset="utf-8">
	</head>
	<body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
		<h2>New abuse report: ${escapeHtml(ABUSE_REPORT_CATEGORY_LABELS[report.category])}</h2>
		${field("Reference", report.id)}
		${field("Request ID", report.requestId)}
		${field("API key prefix", report.apiKeyPrefix)}
		${field("URL (not opened)", report.url)}
		${field("Reporter email", report.reporterEmail)}
		<p><strong>Description:</strong></p>
		<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(report.description)}</pre>
		<p><a href="${adminUrl}/abuse-reports/${encodeURIComponent(report.id)}">Open in the admin queue</a></p>
	</body>
</html>`;
}

async function notifyAbuseInbox(report: AbuseReport): Promise<void> {
	const to = process.env.ABUSE_REPORT_EMAIL?.trim();
	if (!to) {
		logger.error(
			"ABUSE_REPORT_EMAIL is not set; abuse report stored but not emailed",
			{ reportId: report.id },
		);
		return;
	}
	// The report is stored and shows in the admin queue either way, so a
	// failure here is logged and never fails the submission.
	try {
		await sendTransactionalEmail({
			to,
			subject: `[Abuse report] ${ABUSE_REPORT_CATEGORY_LABELS[report.category]} (${report.id})`,
			html: buildAbuseReportEmailHtml(report),
			strict: true,
			logSafe: true,
			timeoutMs: SEND_TIMEOUT_MS,
		});
		// Outside production the helper only logs the email.
		if (process.env.NODE_ENV !== "production") {
			return;
		}
		await db
			.update(tables.abuseReport)
			.set({ notifiedAt: new Date() })
			.where(eq(tables.abuseReport.id, report.id));
	} catch (error) {
		logger.error("Failed to email abuse report", toError(error));
	}
}

publicAbuseReport.openapi(submitAbuseReport, async (c) => {
	const body = c.req.valid("json");

	if (body.honeypot?.trim()) {
		return c.json({ success: false, message: "Invalid submission" }, 400);
	}
	if (body.timestamp && Date.now() - body.timestamp < MIN_FILL_MS) {
		return c.json(
			{
				success: false,
				message: "Please take your time filling out the form",
			},
			400,
		);
	}

	const ipAddress = getClientIpFromContext(c);
	const withinLimit = await consumeRateLimit(
		`abuse_report_rate_limit:${ipAddress ?? "unknown"}`,
		REPORTS_PER_IP_PER_HOUR,
		HOUR_SECONDS,
	);
	if (!withinLimit) {
		return c.json(
			{
				success: false,
				message: `Too many reports. Please try again later (max ${REPORTS_PER_IP_PER_HOUR} per hour).`,
			},
			429,
		);
	}

	const [report] = await db
		.insert(tables.abuseReport)
		.values({
			category: body.category,
			description: body.description,
			requestId: body.requestId,
			apiKeyPrefix: body.apiKeyPrefix,
			url: body.url,
			reporterEmail: body.reporterEmail,
			ipAddress,
			userAgent: c.req.header("User-Agent") ?? null,
		})
		.returning();
	if (!report) {
		throw new Error("No row returned from abuse report insert");
	}

	await notifyAbuseInbox(report);

	return c.json(
		{
			success: true,
			message: "Thank you. Our trust & safety team will review your report.",
			reference: report.id,
		},
		200,
	);
});
