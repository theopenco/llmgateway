import { expect, test, vi } from "vitest";

import { logger } from "@llmgateway/logger";

import { registeredOauthApp } from "./app-oauth.js";

test("reports malformed app registrations without logging their contents", () => {
	const report = vi.spyOn(logger, "error");
	try {
		for (const raw of [
			"invalid JSON",
			JSON.stringify([{ id: "incomplete" }]),
		]) {
			vi.stubEnv("APP_OAUTH_CLIENTS", raw);
			expect(
				registeredOauthApp("editor", "https://editor.example.com/callback"),
			).toBeNull();
		}
		expect(report.mock.calls).toEqual([
			["APP_OAUTH_CLIENTS is not valid JSON"],
			["APP_OAUTH_CLIENTS must be an array of valid app registrations"],
		]);
	} finally {
		report.mockRestore();
		vi.unstubAllEnvs();
	}
});
