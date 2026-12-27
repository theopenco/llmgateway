import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	onEmailNotVerified,
	readErrorCode,
	reportEmailNotVerified,
	reportRefusalMessage,
} from "./unverified-accounts-client.js";
import {
	EMAIL_NOT_VERIFIED_CODE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "./unverified-accounts.js";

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
			await expect(reportEmailNotVerified(answer(body))).resolves.toBe(false);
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

	test("says whether a key was refused, and who sent the request", async () => {
		const listener = vi.fn();
		const stop = onEmailNotVerified(listener);
		const byKey = answer(
			JSON.stringify({ error: KEY_EMAIL_NOT_VERIFIED_MESSAGE }),
			403,
		);
		await expect(reportEmailNotVerified(byKey)).resolves.toBe(true);
		expect(listener).toHaveBeenLastCalledWith({ byKey: true });
		expect(reportRefusalMessage(KEY_EMAIL_NOT_VERIFIED_MESSAGE)).toBe(true);
		expect(listener).toHaveBeenLastCalledWith({ byKey: true });

		const byApi = answer(
			JSON.stringify({ code: EMAIL_NOT_VERIFIED_CODE }),
			403,
		);
		await expect(
			reportEmailNotVerified(byApi, { background: true }),
		).resolves.toBe(true);
		expect(listener).toHaveBeenLastCalledWith({ background: true });
		expect(listener).toHaveBeenCalledTimes(3);
		stop();
	});

	test("with another refusal is left to the caller", async () => {
		const listener = vi.fn();
		const stop = onEmailNotVerified(listener);
		const message = "This model is not allowed for your key.";
		await expect(
			reportEmailNotVerified(answer(JSON.stringify({ error: message }), 403)),
		).resolves.toBe(false);
		expect(reportRefusalMessage(message)).toBe(false);
		expect(listener).not.toHaveBeenCalled();
		stop();
	});
});
