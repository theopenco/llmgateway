import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { deleteAll } from "@/testing.js";

import { db, isEmailSuppressed, tables } from "@llmgateway/db";

const secretBytes = Buffer.from("growth-webhook-secret");

function post(
	event: unknown,
	signed = true,
	id = `msg_${crypto.randomUUID()}`,
) {
	const body = JSON.stringify(event);
	const timestamp = String(Math.floor(Date.now() / 1000));
	const signature = createHmac("sha256", secretBytes)
		.update(`${id}.${timestamp}.${body}`)
		.digest("base64");
	return app.request("/public/growth/resend", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"svix-id": id,
			"svix-timestamp": timestamp,
			"svix-signature": `v1,${signed ? signature : "forged"}`,
		},
		body,
	});
}

async function prospectWithSend(messageId: string, email: string) {
	const [prospect] = await db
		.insert(tables.growthProspect)
		.values({
			channel: "cold_email",
			name: "Acme",
			contactEmail: email,
			status: "contacted",
			sequenceStep: 1,
			nextFollowUpAt: new Date(Date.now() + 86_400_000),
		})
		.returning();
	await db.insert(tables.growthTouch).values({
		prospectId: prospect!.id,
		kind: "sent",
		step: 1,
		messageId,
	});
	return prospect!;
}

async function reload(id: string) {
	return await db.query.growthProspect.findFirst({ where: { id: { eq: id } } });
}

describe("Resend outreach webhook", () => {
	beforeEach(async () => {
		await deleteAll();
		vi.stubEnv(
			"GROWTH_RESEND_WEBHOOK_SECRET",
			`whsec_${secretBytes.toString("base64")}`,
		);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	it("rejects a forged signature", async () => {
		const res = await post(
			{ type: "email.bounced", data: { email_id: "x" } },
			false,
		);
		expect(res.status).toBe(400);
	});

	it("marks a hard bounce and stops follow-ups", async () => {
		const prospect = await prospectWithSend("email_bounce", "cto@acme.io");
		const res = await post({
			type: "email.bounced",
			data: {
				email_id: "email_bounce",
				to: ["cto@acme.io"],
				bounce: { type: "Permanent", message: "Mailbox does not exist" },
			},
		});
		expect(res.status).toBe(200);
		expect(await reload(prospect.id)).toMatchObject({
			status: "bounced",
			nextFollowUpAt: null,
		});
	});

	it("keeps a soft bounce in the sequence", async () => {
		const prospect = await prospectWithSend("email_soft", "cto@acme.io");
		await post({
			type: "email.bounced",
			data: {
				email_id: "email_soft",
				bounce: { type: "Transient", message: "Mailbox full" },
			},
		});
		const row = await reload(prospect.id);
		expect(row?.status).toBe("contacted");
		expect(row?.nextFollowUpAt).not.toBeNull();
	});

	it("records a repeated delivery of the same bounce once", async () => {
		const prospect = await prospectWithSend("email_twice", "cto@acme.io");
		const event = {
			type: "email.bounced",
			data: {
				email_id: "email_twice",
				bounce: { type: "Permanent", message: "gone" },
			},
		};
		await post(event, true, "msg_hard");
		await post(event, true, "msg_hard");
		const touches = await db.query.growthTouch.findMany({
			where: { prospectId: { eq: prospect.id }, kind: { eq: "status" } },
		});
		expect(touches).toHaveLength(1);
	});

	it("records a retried soft bounce once and distinct ones apart", async () => {
		const prospect = await prospectWithSend("email_soft_twice", "cto@acme.io");
		const event = {
			type: "email.bounced",
			data: {
				email_id: "email_soft_twice",
				bounce: { type: "Transient", message: "Mailbox full" },
			},
		};
		for (const id of ["msg_soft_1", "msg_soft_1", "msg_soft_2"]) {
			expect((await post(event, true, id)).status).toBe(200);
		}
		const notes = await db.query.growthTouch.findMany({
			where: { prospectId: { eq: prospect.id }, kind: { eq: "note" } },
		});
		expect(notes.map((note) => note.eventId).sort()).toEqual([
			"msg_soft_1",
			"msg_soft_2",
		]);
	});

	it("matches an unrecorded send through the prospect tag", async () => {
		const [prospect] = await db
			.insert(tables.growthProspect)
			.values({
				channel: "cold_email",
				name: "Globex",
				contactEmail: "vp@globex.dev",
				status: "contacted",
			})
			.returning();
		await post({
			type: "email.complained",
			data: {
				email_id: "email_unrecorded",
				to: ["vp@globex.dev"],
				tags: { prospect: prospect!.id },
			},
		});
		expect((await reload(prospect!.id))?.status).toBe("unsubscribed");
		expect(await isEmailSuppressed("vp@globex.dev", "marketing")).toBe(true);
	});

	it("unsubscribes a complaining address whose prospect was deleted", async () => {
		const res = await post({
			type: "email.complained",
			data: { email_id: "email_orphan", to: ["gone@acme.io"] },
		});
		expect(res.status).toBe(200);
		expect(await isEmailSuppressed("gone@acme.io", "marketing")).toBe(true);
	});

	it("unsubscribes the address on a spam complaint", async () => {
		const prospect = await prospectWithSend("email_spam", "cto@acme.io");
		await post({ type: "email.complained", data: { email_id: "email_spam" } });
		expect((await reload(prospect.id))?.status).toBe("unsubscribed");
		expect(await isEmailSuppressed("cto@acme.io", "marketing")).toBe(true);
	});
});
