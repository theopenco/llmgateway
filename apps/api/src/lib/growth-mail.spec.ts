import { createHmac } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	growthMailConfig,
	isDefiniteRejection,
	outreachFooter,
	verifyResendWebhook,
} from "./growth-mail.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("growthMailConfig", () => {
	it("records without sending until a growth Resend key is set", () => {
		vi.stubEnv("GROWTH_RESEND_API_KEY", "");
		vi.stubEnv("GROWTH_DAILY_SEND_LIMIT", "");
		expect(growthMailConfig()).toMatchObject({
			mode: "dry_run",
			problem: null,
			// A new outreach domain starts low.
			dailyLimit: 20,
		});
	});

	it("refuses live sending without an outreach sender", () => {
		vi.stubEnv("GROWTH_RESEND_API_KEY", "re_test");
		vi.stubEnv("GROWTH_FROM_EMAIL", "");
		expect(growthMailConfig().problem).toMatch(/GROWTH_FROM_EMAIL/);
	});

	it("refuses the domain that sends account email", () => {
		vi.stubEnv("GROWTH_RESEND_API_KEY", "re_test");
		vi.stubEnv("GROWTH_FROM_EMAIL", "Ismail <ismail@mail.llmgateway.io>");
		expect(growthMailConfig().problem).toMatch(/separate outreach domain/);
	});

	it("accepts a separate outreach domain and a custom daily limit", () => {
		vi.stubEnv("GROWTH_RESEND_API_KEY", "re_test");
		vi.stubEnv("GROWTH_FROM_EMAIL", "Ismail <ismail@hello.llmgateway.dev>");
		vi.stubEnv("GROWTH_DAILY_SEND_LIMIT", "35");
		expect(growthMailConfig()).toMatchObject({
			mode: "live",
			problem: null,
			dailyLimit: 35,
		});
	});
});

describe("isDefiniteRejection", () => {
	it("frees the slot only when Resend surely sent nothing", () => {
		expect(
			isDefiniteRejection({ name: "validation_error", statusCode: 422 }),
		).toBe(true);
		expect(isDefiniteRejection({ name: "validation_error" })).toBe(true);
		expect(
			isDefiniteRejection({ name: "rate_limit_exceeded", statusCode: 429 }),
		).toBe(true);
	});

	it("leaves server, network and idempotency errors unknown", () => {
		expect(
			isDefiniteRejection({ name: "internal_server_error", statusCode: 500 }),
		).toBe(false);
		expect(
			isDefiniteRejection({ name: "application_error", statusCode: null }),
		).toBe(false);
		expect(
			isDefiniteRejection({
				name: "concurrent_idempotent_requests",
				statusCode: 409,
			}),
		).toBe(false);
		expect(isDefiniteRejection({ name: "invalid_idempotent_request" })).toBe(
			false,
		);
		expect(isDefiniteRejection(null)).toBe(false);
	});
});

describe("outreachFooter", () => {
	it("carries the opt-out link and the postal address", () => {
		const footer = outreachFooter("https://api.example/unsub?token=t");
		expect(footer).toContain(
			"unsubscribe here: https://api.example/unsub?token=t",
		);
		expect(footer).toContain("Lewes, DE");
	});
});

const TEN_MINUTES_MS = 10 * 60_000;

describe("verifyResendWebhook", () => {
	const secretBytes = Buffer.from("outreach-webhook-secret");
	const secret = `whsec_${secretBytes.toString("base64")}`;
	const now = new Date("2026-11-29T12:00:00Z");
	const timestamp = String(Math.floor(now.getTime() / 1000));
	const body = '{"type":"email.bounced"}';
	const sign = (payload: string) =>
		createHmac("sha256", secretBytes)
			.update(`msg_1.${timestamp}.${payload}`)
			.digest("base64");

	it("accepts a valid Svix signature among several", () => {
		expect(
			verifyResendWebhook({
				secret,
				id: "msg_1",
				timestamp,
				signature: `v1,bogus v1,${sign(body)}`,
				body,
				now,
			}),
		).toBe(true);
	});

	it("rejects a tampered body, a stale timestamp and missing headers", () => {
		const signature = `v1,${sign(body)}`;
		expect(
			verifyResendWebhook({
				secret,
				id: "msg_1",
				timestamp,
				signature,
				body: "{}",
				now,
			}),
		).toBe(false);
		expect(
			verifyResendWebhook({
				secret,
				id: "msg_1",
				timestamp,
				signature,
				body,
				now: new Date(now.getTime() + TEN_MINUTES_MS),
			}),
		).toBe(false);
		expect(
			verifyResendWebhook({
				secret,
				id: undefined,
				timestamp,
				signature,
				body,
				now,
			}),
		).toBe(false);
	});
});
