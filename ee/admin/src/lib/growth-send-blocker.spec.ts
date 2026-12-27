import { describe, expect, it } from "vitest";

import { mailConfigBlocker } from "./growth-send-blocker";

const config = {
	mode: "live" as const,
	problem: null,
	mailboxProblem: null,
	sentToday: 0,
	dailyLimit: 40,
};
const problem = "Set GROWTH_FROM_EMAIL to a sender on your outreach domain.";

describe("mailConfigBlocker", () => {
	it("applies a Resend sender problem to Resend sends only", () => {
		const broken = { ...config, problem };
		expect(mailConfigBlocker(broken, { viaCrm: false, holdsSlot: false })).toBe(
			problem,
		);
		expect(
			mailConfigBlocker(broken, { viaCrm: true, holdsSlot: false }),
		).toBeNull();
	});

	it("blocks both routes without a connected mailbox, retries too", () => {
		const mailboxProblem = "Connect a mailbox first.";
		for (const viaCrm of [true, false]) {
			for (const holdsSlot of [true, false]) {
				expect(
					mailConfigBlocker(
						{ ...config, mailboxProblem },
						{ viaCrm, holdsSlot },
					),
				).toBe(mailboxProblem);
			}
		}
	});

	it("applies the daily limit to both, except when retrying an attempt", () => {
		const full = { ...config, problem, sentToday: 40 };
		expect(
			mailConfigBlocker(full, { viaCrm: true, holdsSlot: false }),
		).toContain("limit of 40");
		expect(
			mailConfigBlocker(full, { viaCrm: true, holdsSlot: true }),
		).toBeNull();
	});
});
