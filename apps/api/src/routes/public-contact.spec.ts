import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import {
	ENTERPRISE_CONTACT_CONFIRM_SUBJECT,
	signEnterpriseContactToken,
} from "@/lib/enterprise-contact.js";
import * as discord from "@/utils/discord.js";
import * as emailUtils from "@/utils/email.js";
import * as rateLimit from "@/utils/public-rate-limit.js";

import { db, eq, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import type * as sharedEmail from "@llmgateway/shared/email";
import type { MockInstance } from "vitest";

// Sales hears about an inquiry, and the visitor can book a call, only after
// the visitor confirms their email. The sales email must declare UTF-8 early
// and escape what the visitor typed.

const send = vi.hoisted(() => vi.fn());
let sendTransactionalEmail: MockInstance<
	typeof emailUtils.sendTransactionalEmail
>;

vi.mock("@llmgateway/shared/email", async (importOriginal) => ({
	...(await importOriginal<typeof sharedEmail>()),
	getResendClient: () => ({ emails: { send } }),
}));

const inquiry = {
	name: "김민준 <i>Renée</i>",
	email: "inquiry@acme.example",
	country: "KR<i>",
	size: "51-200<i>",
	message: "게이트웨이 도입을 검토 중입니다 <b>urgent</b>",
};

beforeEach(() => {
	send.mockReset().mockResolvedValue({ data: { id: "email-id" }, error: null });
	vi.spyOn(rateLimit, "consumeRateLimit").mockResolvedValue(true);
	vi.spyOn(discord, "notifyEnterpriseContact").mockResolvedValue();
	sendTransactionalEmail = vi
		.spyOn(emailUtils, "sendTransactionalEmail")
		.mockResolvedValue(true);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await db
		.delete(tables.enterpriseContactSubmission)
		.where(eq(tables.enterpriseContactSubmission.email, inquiry.email));
});

async function submit() {
	return await app.request("/public/contact/enterprise", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(inquiry),
	});
}

async function confirm(token: string) {
	return await app.request("/public/contact/enterprise/confirm", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ token }),
	});
}

async function loadSubmission() {
	const [row] = await db
		.select()
		.from(tables.enterpriseContactSubmission)
		.where(eq(tables.enterpriseContactSubmission.email, inquiry.email));
	return row;
}

test("a submission only mails the visitor a confirmation link", async () => {
	const response = await submit();

	expect(response.status).toBe(200);
	expect(send).not.toHaveBeenCalled();
	expect(discord.notifyEnterpriseContact).not.toHaveBeenCalled();
	expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
	const mail = sendTransactionalEmail.mock.calls[0][0];
	expect(mail.to).toBe(inquiry.email);
	const row = await loadSubmission();
	expect(row?.spamFilterStatus).toBe("unconfirmed");
	expect(mail.html).toContain("/enterprise/confirm?token=v1.");
	expect(mail.html).toContain("김민준 &lt;i&gt;Renée&lt;/i&gt;");
});

test("confirming delivers to sales once, escaped, and returns the booking prefill", async () => {
	await submit();
	const row = await loadSubmission();
	const token = signEnterpriseContactToken(row!.id);

	const first = await confirm(token);
	expect(first.status).toBe(200);
	expect(await first.json()).toMatchObject({
		success: true,
		name: inquiry.name,
		email: inquiry.email,
	});
	// A second click still lets the visitor book but does not notify again.
	expect((await confirm(token)).status).toBe(200);

	expect(send).toHaveBeenCalledTimes(1);
	expect(discord.notifyEnterpriseContact).toHaveBeenCalledTimes(1);
	expect((await loadSubmission())?.spamFilterStatus).toBe("delivered");
	const html: string = send.mock.calls[0][0].html;
	expect(Buffer.from(html).subarray(0, 1024).toString("latin1")).toMatch(
		/<head>\s*<meta charset="utf-8">/i,
	);
	expect(html).toContain("김민준 &lt;i&gt;Renée&lt;/i&gt;");
	expect(html).toContain("KR&lt;i&gt;");
	expect(html).toContain("51-200&lt;i&gt;");
	expect(html).toContain("&lt;b&gt;urgent&lt;/b&gt;");
	expect(html).not.toMatch(/<[bi]>/);
});

test("a submission with only an email and a size is stored with derived fields", async () => {
	const response = await app.request("/public/contact/enterprise", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-client-region": "de",
		},
		body: JSON.stringify({ email: inquiry.email, size: "51-200" }),
	});

	expect(response.status).toBe(200);
	expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
	const row = await loadSubmission();
	expect(row).toMatchObject({
		name: inquiry.email,
		country: "DE",
		message: "",
		spamFilterStatus: "unconfirmed",
	});

	await confirm(signEnterpriseContactToken(row!.id));
	const html: string = send.mock.calls[0][0].html;
	expect(html).toContain("No message");
});

test("a name derived from the email is not spam-checked", async () => {
	const email = "bitcoin-ops@acme.example";
	const response = await app.request("/public/contact/enterprise", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email, size: "51-200" }),
	});
	await db
		.delete(tables.enterpriseContactSubmission)
		.where(eq(tables.enterpriseContactSubmission.email, email));

	expect(response.status).toBe(200);
	expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
});

async function submitWith(answers: { seats: string; needs: string[] }) {
	return await app.request("/public/contact/enterprise", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ ...inquiry, ...answers }),
	});
}

test.each([
	{ seats: "1-3", needs: ["sso"] },
	{ seats: "11-25", needs: ["gateway_api", "embed"] },
])(
	"an inquiry the free plan covers never reaches sales (%o)",
	async (answers) => {
		const response = await submitWith(answers);

		expect(response.status).toBe(400);
		expect(sendTransactionalEmail).not.toHaveBeenCalled();
		expect(await loadSubmission()).toMatchObject({
			spamFilterStatus: "rejected",
			rejectionReason: "free_plan_fit",
		});
	},
);

test("legacy seat buckets from forms opened before a deploy still work", async () => {
	expect((await submitWith({ seats: "1-2", needs: ["sso"] })).status).toBe(400);
	expect((await submitWith({ seats: "3-10", needs: ["sso"] })).status).toBe(
		200,
	);
	const rows = await db
		.select({ seats: tables.enterpriseContactSubmission.seats })
		.from(tables.enterpriseContactSubmission)
		.where(eq(tables.enterpriseContactSubmission.email, inquiry.email));
	expect(rows.map((r) => r.seats).sort()).toEqual(["1-3", "4-10"]);
});

test("reselling alone goes to sales, since it needs written permission", async () => {
	expect((await submitWith({ seats: "4-10", needs: ["resell"] })).status).toBe(
		200,
	);
});

test("seats and needs are stored and reach sales", async () => {
	const response = await submitWith({
		seats: "11-25",
		needs: ["sso", "resell", "sso"],
	});

	expect(response.status).toBe(200);
	const row = await loadSubmission();
	expect(row).toMatchObject({ seats: "11-25", needs: ["sso", "resell"] });

	await confirm(signEnterpriseContactToken(row!.id));
	const html: string = send.mock.calls[0][0].html;
	expect(html).toContain("11-25");
	expect(html).toContain("SSO (SAML / OIDC) and SCIM, Reselling API access");
	expect(discord.notifyEnterpriseContact).toHaveBeenCalledWith(
		expect.objectContaining({ seats: "11-25" }),
	);
});

test("a failed sales delivery is retried on the next click", async () => {
	await submit();
	const row = await loadSubmission();
	const token = signEnterpriseContactToken(row!.id);
	send.mockResolvedValueOnce({ data: null, error: { message: "down" } });

	expect((await confirm(token)).status).toBe(200);
	expect((await loadSubmission())?.spamFilterStatus).toBe("delivery_failed");

	expect((await confirm(token)).status).toBe(200);
	expect(send).toHaveBeenCalledTimes(2);
	expect((await loadSubmission())?.spamFilterStatus).toBe("delivered");
});

test("a failed confirmation email leaves the request unconfirmed", async () => {
	sendTransactionalEmail.mockRejectedValueOnce(new Error("down"));

	expect((await submit()).status).toBe(500);
	expect(await loadSubmission()).toMatchObject({
		spamFilterStatus: "unconfirmed",
		rejectionReason: "confirmation_send_failed",
	});
});

test("a forged, expired or rejected link cannot book a call", async () => {
	await submit();
	const row = await loadSubmission();

	const forged = await confirm(`${signEnterpriseContactToken(row!.id)}x`);
	expect(forged.status).toBe(400);
	expect(await forged.json()).toMatchObject({ invalidLink: true });

	const eightDaysAgo = new Date();
	eightDaysAgo.setDate(eightDaysAgo.getDate() - 8);
	const expired = signEnterpriseContactToken(row!.id, eightDaysAgo);
	expect((await confirm(expired)).status).toBe(400);

	await db
		.update(tables.enterpriseContactSubmission)
		.set({ spamFilterStatus: "rejected" })
		.where(eq(tables.enterpriseContactSubmission.id, row!.id));
	expect((await confirm(signEnterpriseContactToken(row!.id))).status).toBe(400);

	expect(send).not.toHaveBeenCalled();
});

describe("what the server logs", () => {
	// A deliverable domain, so production mode really hands the mail over.
	const lead = {
		name: "Leadname Probe",
		email: "lead.probe@acme-inquiry.dev",
		country: "DE",
		size: "51-200",
		message: "Privatemessage about our rollout",
	};
	const quoted = `${lead.name} <${lead.email}>: ${lead.message}`;
	const rejection = {
		data: null,
		error: { name: "validation_error", statusCode: 422, message: quoted },
	};

	/** Everything an argument carries, error messages and causes included. */
	const flatten = (value: unknown): unknown =>
		value && typeof value === "object"
			? Object.fromEntries(
					Object.getOwnPropertyNames(value).map((key) => [
						key,
						flatten((value as Record<string, unknown>)[key]),
					]),
				)
			: value;
	let lines: unknown[][];
	const said = (message: string) =>
		lines.filter(([text]) => text === message).map(([, detail]) => detail);

	beforeEach(() => {
		vi.mocked(rateLimit.consumeRateLimit).mockRestore();
		vi.mocked(discord.notifyEnterpriseContact).mockRestore();
		sendTransactionalEmail.mockRestore();
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "contact-log-test-secret");
		vi.stubEnv(
			"DISCORD_ENTERPRISE_NOTIFICATION_URL",
			"https://discord.invalid",
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 204 })),
		);
		lines = [];
		for (const level of ["debug", "info", "warn", "error"] as const) {
			vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				lines.push(args);
			});
		}
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		await db.execute(sql`DROP FUNCTION IF EXISTS refuse_inquiry() CASCADE`);
		await db
			.delete(tables.enterpriseContactSubmission)
			.where(eq(tables.enterpriseContactSubmission.email, lead.email));
		const keys = await redisClient.keys("*contact_*rate_limit:*");
		keys.push(...(await redisClient.keys("enterprise_contact_confirmation:*")));
		if (keys.length > 0) {
			await redisClient.del(...keys);
		}
	});

	const post = async (path: string, body: object) =>
		await app.request(`/public/contact/enterprise${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	const stored = async () =>
		(await db.query.enterpriseContactSubmission.findFirst({
			where: { email: lead.email },
		}))!;
	const confirmLead = async () => {
		await post("", lead);
		const { id } = await stored();
		await post("/confirm", { token: signEnterpriseContactToken(id) });
		// The Discord message is not awaited by the request.
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 20));
	};

	const cases: [string, string, () => Promise<unknown>][] = [
		["success", "Transactional email sent successfully", confirmLead],
		[
			"success outside production",
			"Email content (not sent in non-production)",
			async () => {
				vi.stubEnv("NODE_ENV", "development");
				await post("", lead);
			},
		],
		[
			"an address on a reserved domain",
			"Skipping transactional email to reserved domain",
			async () => {
				const email = "lead.probe@acme.example";
				await post("", { ...lead, email });
				await db
					.delete(tables.enterpriseContactSubmission)
					.where(eq(tables.enterpriseContactSubmission.email, email));
			},
		],
		[
			"an inquiry that cannot be stored",
			"Failed to persist enterprise contact submission",
			async () => {
				await db.execute(
					sql.raw(`CREATE FUNCTION refuse_inquiry() RETURNS trigger AS $$
						BEGIN RAISE EXCEPTION 'refused %', NEW; END $$ LANGUAGE plpgsql`),
				);
				await db.execute(
					sql.raw(`CREATE TRIGGER refuse_inquiry
						BEFORE INSERT ON enterprise_contact_submission
						FOR EACH ROW EXECUTE FUNCTION refuse_inquiry()`),
				);
				expect((await post("", lead)).status).toBe(500);
				expect(said("Failed to persist enterprise contact submission")).toEqual(
					[{ error: "DrizzleQueryError", code: "P0001" }],
				);
			},
		],
		[
			"a confirmation the mail service refuses",
			"Failed to send enterprise contact confirmation",
			async () => {
				send.mockResolvedValue(rejection);
				expect((await post("", lead)).status).toBe(500);
			},
		],
		[
			"a confirmation that cannot be sent",
			"Failed to send transactional email",
			async () => {
				send.mockRejectedValue(new Error(quoted));
				expect((await post("", lead)).status).toBe(500);
			},
		],
		[
			"a sales email the mail service refuses",
			"Failed to send enterprise contact email",
			async () => {
				await post("", lead);
				const { id } = await stored();
				send.mockResolvedValue(rejection);
				await post("/confirm", { token: signEnterpriseContactToken(id) });
				expect((await stored()).spamFilterStatus).toBe("delivery_failed");
			},
		],
		[
			"a sales email that cannot be sent",
			"Failed to send enterprise contact email",
			async () => {
				await post("", lead);
				const { id } = await stored();
				send.mockRejectedValue(new Error(quoted));
				await post("/confirm", { token: signEnterpriseContactToken(id) });
				expect((await stored()).spamFilterStatus).toBe("delivery_failed");
			},
		],
		[
			"a Discord message that is refused",
			"Failed to send Discord notification",
			async () => {
				vi.stubGlobal(
					"fetch",
					vi.fn(async () => new Response(quoted, { status: 400 })),
				);
				await confirmLead();
			},
		],
		[
			"a rate limit check that fails",
			"Public rate limit check failed",
			async () => {
				// Redis errors carry the command and its arguments.
				vi.spyOn(redisClient, "eval").mockImplementation(async (...args) => {
					throw Object.assign(new Error("OOM"), {
						command: { name: "eval", args },
					});
				});
				await post("", lead);
			},
		],
	];

	test.each(cases)(
		"holds nothing the visitor typed: %s",
		async (_name, message, run) => {
			await run();
			expect(said(message).length).toBeGreaterThan(0);
			const text = JSON.stringify(lines.map(flatten)).toLowerCase();
			for (const typed of [
				"lead.probe",
				lead.name,
				lead.message,
				ENTERPRISE_CONTACT_CONFIRM_SUBJECT,
			]) {
				expect(text).not.toContain(typed.toLowerCase());
			}
		},
	);

	test.each(["plain", "wrapped"])(
		"keeps only the database's code when saving fails: %s error",
		async (kind) => {
			const refusal = Object.assign(new Error(quoted), {
				code: "23505",
				detail: quoted,
				query: quoted,
				parameters: [lead.email],
			});
			vi.spyOn(db, "insert").mockImplementationOnce(() => {
				throw kind === "plain"
					? refusal
					: Object.assign(new Error(quoted, { cause: refusal }), {
							code: quoted,
						});
			});
			expect((await post("", lead)).status).toBe(500);
			expect(said("Failed to persist enterprise contact submission")).toEqual([
				{ error: "Error", code: "23505" },
			]);
		},
	);

	test("keeps the status of a refused Discord message", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(quoted, { status: 400 })),
		);
		await confirmLead();
		expect(said("Failed to send Discord notification")).toEqual([
			{ error: "Error", status: 400 },
		]);
	});

	test("keeps what a failure is traced by", async () => {
		await post("", lead);
		const { id: submissionId } = await stored();
		expect(said("Transactional email sent successfully")).toEqual([
			expect.objectContaining({
				kind: "enterprise_contact_confirmation",
				submissionId,
				messageId: "email-id",
			}),
		]);
		send.mockResolvedValue(rejection);
		await post("/confirm", { token: signEnterpriseContactToken(submissionId) });
		expect(said("Failed to send enterprise contact email")).toEqual([
			{
				submissionId,
				error: "EmailRejectedError",
				code: "validation_error",
				status: 422,
			},
		]);
	});
});
