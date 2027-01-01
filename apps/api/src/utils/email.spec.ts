import { beforeEach, describe, expect, test, vi } from "vitest";

import { sendTransactionalEmail } from "./email.js";

const { resendSendMock } = vi.hoisted(() => ({
	resendSendMock: vi.fn(),
}));

vi.mock("@llmgateway/db", () => ({
	isOrgOwnerEmailVerified: vi.fn(async () => true),
}));

vi.mock("@llmgateway/logger", () => ({
	logger: {
		error: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
	},
}));

vi.mock("@llmgateway/shared/email", () => ({
	fromEmail: "LLMGateway <contact@mail.llmgateway.io>",
	getResendClient: () => ({
		emails: { send: resendSendMock },
	}),
	replyToEmail: "contact@llmgateway.io",
}));

describe("sendTransactionalEmail", () => {
	beforeEach(() => {
		vi.stubEnv("NODE_ENV", "production");
		resendSendMock.mockReset();
		resendSendMock.mockResolvedValue({ data: { id: "email-id" }, error: null });
	});

	test.each([
		"admin@example.com",
		"admin@sub.example.net",
		"admin@example.org",
		"admin@example",
		"admin@invalid",
		"admin@service.test",
		"admin@example.com".replace(".", "。"),
		"admin@example.com".replace("example.com", "Sub.EXAMPLE。COM."),
		"admin@localhost",
	])("skips reserved production domains (case %#)", async (to) => {
		await expect(
			sendTransactionalEmail({
				to,
				subject: "Reset your password",
				text: "Reset link",
				strict: true,
			}),
		).resolves.toBe(false);

		expect(resendSendMock).not.toHaveBeenCalled();
	});

	test("sends production email to a deliverable domain", async () => {
		await expect(
			sendTransactionalEmail({
				to: "user@llmgateway.io",
				subject: "Reset your password",
				text: "Reset link",
				strict: true,
			}),
		).resolves.toBe(true);

		expect(resendSendMock).toHaveBeenCalledOnce();
	});

	test("leaves a non-reserved recipient unchanged", async () => {
		const to = ["member", "Bücher.DE."].join("@");
		await sendTransactionalEmail({ to, subject: "Verify", text: "Link" });
		expect(resendSendMock).toHaveBeenCalledWith(
			expect.objectContaining({ to: [to] }),
		);
	});

	test("does not send outside production", async () => {
		vi.stubEnv("NODE_ENV", "development");
		await expect(
			sendTransactionalEmail({
				to: "user@llmgateway.io",
				subject: "Reset your password",
				text: "Reset link",
				strict: true,
			}),
		).resolves.toBe(false);

		expect(resendSendMock).not.toHaveBeenCalled();
	});

	test("strips line breaks from the subject", async () => {
		await sendTransactionalEmail({
			to: "user@llmgateway.io",
			subject: "You've been invited to Acme\r\n Corp\n on LLM Gateway",
			text: "Join",
			strict: true,
		});

		expect(resendSendMock).toHaveBeenCalledWith(
			expect.objectContaining({
				subject: "You've been invited to Acme Corp on LLM Gateway",
			}),
		);
	});

	test("rejects when Resend exceeds timeoutMs", async () => {
		resendSendMock.mockReturnValue(new Promise(() => {}));
		await expect(
			sendTransactionalEmail({
				to: "user@llmgateway.io",
				subject: "Crew invite",
				text: "Join the crew",
				strict: true,
				timeoutMs: 10,
			}),
		).rejects.toThrow("Resend did not respond within 10ms");
	});
});
