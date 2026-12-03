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
		tags?: Record<string, string>;
		bounce?: { type?: string; message?: string };
	};
}

publicGrowthResend.post("/", async (c) => {
	const secret = process.env.GROWTH_RESEND_WEBHOOK_SECRET;
	if (!secret) {
		return c.json({ message: "Outreach webhook is not configured." }, 503);
	}
	const body = await c.req.text();
	const eventId = c.req.header("svix-id");
	if (
		!eventId ||
		!verifyResendWebhook({
			secret,
			id: eventId,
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
	// A complaint unsubscribes the address it went to even when its prospect
	// is gone, so a later import cannot email it again.
	if (event.type === "email.complained") {
		for (const address of new Set(event.data?.to ?? [])) {
			await suppressEmailCategory(address, OUTREACH_EMAIL_CATEGORY, "admin");
		}
	}
	const touch = await db.query.growthTouch.findFirst({
		where: { messageId: { eq: messageId } },
	});
	// Every outreach email carries its prospect as a tag, so an email whose
	// send was never recorded still maps back.
	const prospectId = touch?.prospectId ?? event.data?.tags?.prospect;
	if (!prospectId) {
		return c.json({ received: true });
	}
	const prospect = await db.query.growthProspect.findFirst({
		where: { id: { eq: prospectId } },
	});
	if (!prospect) {
		return c.json({ received: true });
	}

	// The contact too, if it was edited since the email went out.
	if (
		event.type === "email.complained" &&
		prospect.contactEmail &&
		!(event.data?.to ?? []).includes(prospect.contactEmail)
	) {
		await suppressEmailCategory(
			prospect.contactEmail,
			OUTREACH_EMAIL_CATEGORY,
			"admin",
		);
	}
	const hard =
		event.type === "email.complained" ||
		event.data?.bounce?.type?.toLowerCase() === "permanent";
	const next = event.type === "email.complained" ? "unsubscribed" : "bounced";
	const detail =
		event.type === "email.complained"
			? "Marked as spam by the recipient."
			: `${event.data?.bounce?.type ?? "Bounce"}: ${event.data?.bounce?.message ?? "no reason given"}`;

	// A second hard event for an already closed prospect changes nothing.
	if (hard && prospect.status === next) {
		return c.json({ received: true });
	}
	// Svix retries deliver the same event again with the same id; the unique
	// event id records it once, with its status change.
	const recorded = await db.transaction(async (tx) => {
		const [touch] = await tx
			.insert(tables.growthTouch)
			.values({
				prospectId: prospect.id,
				kind: hard ? "status" : "note",
				subject: hard ? `${prospect.status} → ${next}` : "Soft bounce",
				body: detail,
				authorEmail: "resend",
				eventId,
			})
			.onConflictDoNothing()
			.returning({ id: tables.growthTouch.id });
		if (touch && hard) {
			await tx
				.update(tables.growthProspect)
				.set({ status: next, nextFollowUpAt: null })
				.where(eq(tables.growthProspect.id, prospect.id));
		}
		return !!touch;
	});
	if (recorded) {
		logger.info("Outreach delivery event recorded", {
			type: event.type,
			prospectId: prospect.id,
		});
	}
	return c.json({ received: true });
});
