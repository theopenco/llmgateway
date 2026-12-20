import { createHash } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import {
	leadingZeroBits,
	readSignInChallenge,
	SIGN_IN_CHALLENGE_HEADER,
	SIGN_IN_CHALLENGE_REQUIRED_CODE,
	sha256Words,
	solveSignInChallenge,
	withSignInChallenge,
} from "./sign-in-challenge.js";

function nodeWords(input: string): number[] {
	const digest = createHash("sha256").update(input).digest();
	return Array.from({ length: 8 }, (_, i) => digest.readUInt32BE(i * 4));
}

describe("sign-in challenge", () => {
	test.each(["", "abc", "x".repeat(55), "y".repeat(56), "z".repeat(130)])(
		"sha256Words matches node:crypto for %#",
		(input) => {
			expect(Array.from(sha256Words(input))).toEqual(nodeWords(input));
		},
	);

	test("counts leading zero bits across words", () => {
		expect(leadingZeroBits([0, 0x0fffffff])).toBe(36);
		expect(leadingZeroBits([0x80000000])).toBe(0);
	});

	test("a solution meets the difficulty by the server's own hash", async () => {
		const solution = await solveSignInChallenge({
			challenge: "1.10.abcd.sig",
			difficulty: 10,
		});
		expect(solution.startsWith("1.10.abcd.sig:")).toBe(true);
		expect(leadingZeroBits(nodeWords(solution))).toBeGreaterThanOrEqual(10);
	});

	test("retries once with the solved header only when asked", async () => {
		const challenge = { challenge: "1.4.ab.sig", difficulty: 4 };
		const attempt = vi
			.fn()
			.mockResolvedValueOnce({
				error: { code: SIGN_IN_CHALLENGE_REQUIRED_CODE, challenge },
			})
			.mockResolvedValueOnce({ error: null });
		await withSignInChallenge(attempt);
		expect(attempt).toHaveBeenCalledTimes(2);
		expect(attempt.mock.calls[1]?.[0]?.[SIGN_IN_CHALLENGE_HEADER]).toMatch(
			/^1\.4\.ab\.sig:\d+$/,
		);

		const plain = vi.fn().mockResolvedValue({ error: { code: "OTHER" } });
		await withSignInChallenge(plain);
		expect(plain).toHaveBeenCalledTimes(1);
		expect(readSignInChallenge({ code: SIGN_IN_CHALLENGE_REQUIRED_CODE })).toBe(
			null,
		);
	});
});
