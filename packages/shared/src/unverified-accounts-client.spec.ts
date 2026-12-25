import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	onEmailNotVerified,
	readErrorCode,
	reportEmailNotVerified,
} from "./unverified-accounts-client.js";
import { EMAIL_NOT_VERIFIED_CODE } from "./unverified-accounts.js";

const answer = (body: string | null, status = 503) =>
	new Response(body, {
		status,
		headers: { "content-type": "application/json" },
	});

describe("an error answer in the browser", () => {
	beforeEach(() => {
		vi.stubGlobal("window", new EventTarget());
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	test.each([null, "", "{", "<html>", "null", "[]", '"text"'])(
		"without a usable body (%j) is left to the caller",
		async (body) => {
			const listener = vi.fn();
			const stop = onEmailNotVerified(listener);
			await expect(reportEmailNotVerified(answer(body))).resolves.toBe(
				undefined,
			);
			await expect(readErrorCode(answer(body))).resolves.toBe(undefined);
			expect(listener).not.toHaveBeenCalled();
			stop();
		},
	);

	test("with the code opens the dialog and stays readable", async () => {
		const listener = vi.fn();
		const stop = onEmailNotVerified(listener);
		const response = answer(
			JSON.stringify({ code: EMAIL_NOT_VERIFIED_CODE }),
			403,
		);
		await reportEmailNotVerified(response);
		expect(listener).toHaveBeenCalledOnce();
		expect(await response.json()).toEqual({ code: EMAIL_NOT_VERIFIED_CODE });
		stop();
	});
});
