import { OpenAPIHono } from "@hono/zod-openapi";

import {
	OUTREACH_EMAIL_CATEGORY,
	verifyResendWebhook,
} from "@/lib/growth-mail.js";

import { db, eq, suppressEmailCategory, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import type { ServerTypes } from "@/vars.js";

/**
 * Resend delivery events for outreach email. A hard bounce marks the prospect
 * bounced; a spam complaint unsubscribes the address and the prospect, so no
 * follow-up ever goes out to either.
 */
export const publicGrowthResend = new OpenAPIHono<ServerTypes>();

interface ResendEvent {
	type?: string;
	data?: {
		email_id?: string;
		to?: string[];
		bounce?: { type?: string; message?: string };
	};
}

publicGrowthResend.post("/", async (c) => {
	const secret = process.env.GROWTH_RESEND_WEBHOOK_SECRET;
	if (!secret) {
		return c.json({ message: "Outreach webhook is not configured." }, 503);
	}
	const body = await c.req.text();
	if (
		!verifyResendWebhook({
			secret,
			id: c.req.header("svix-id"),
			timestamp: c.req.header("svix-timestamp"),
			signature: c.req.header("svix-signature"),
			body,
		})
	) {
		return c.json({ message: "Invalid signature." }, 400);
	}
	const event = JSON.parse(body) as ResendEvent;
	const messageId = event.data?.email_id;
	if (
		!messageId ||
		(event.type !== "email.bounced" && event.type !== "email.complained")
	) {
		return c.json({ received: true });
	}
	const touch = await db.query.growthTouch.findFirst({
		where: { messageId: { eq: messageId } },
	});
	if (!touch) {
		return c.json({ received: true });
	}
	const prospect = await db.query.growthProspect.findFirst({
		where: { id: { eq: touch.prospectId } },
	});
	if (!prospect) {
		return c.json({ received: true });
	}

	if (event.type === "email.complained") {
		const address = prospect.contactEmail ?? event.data?.to?.[0];
		if (address) {
			await suppressEmailCategory(address, OUTREACH_EMAIL_CATEGORY, "admin");
		}
	}
	const hard =
		event.type === "email.complained" ||
		event.data?.bounce?.type?.toLowerCase() === "permanent";
	const next = event.type === "email.complained" ? "unsubscribed" : "bounced";
	const detail =
		event.type === "email.complained"
			? "Marked as spam by the recipient."
			: `${event.data?.bounce?.type ?? "Bounce"}: ${event.data?.bounce?.message ?? "no reason given"}`;

	await db.transaction(async (tx) => {
		if (hard && prospect.status !== next) {
			await tx
				.update(tables.growthProspect)
				.set({ status: next, nextFollowUpAt: null })
				.where(eq(tables.growthProspect.id, prospect.id));
		}
		await tx.insert(tables.growthTouch).values({
			prospectId: prospect.id,
			kind: hard ? "status" : "note",
			subject: hard ? `${prospect.status} → ${next}` : "Soft bounce",
			body: detail,
			authorEmail: "resend",
		});
	});
	logger.info("Outreach delivery event recorded", {
		type: event.type,
		prospectId: prospect.id,
	});
	return c.json({ received: true });
});
