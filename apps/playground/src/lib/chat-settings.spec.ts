import { describe, expect, it } from "vitest";

import {
	createChatSettingsPersister,
	getChatSettingsUpdate,
} from "./chat-settings";

describe("getChatSettingsUpdate", () => {
	it("returns null when the stored chat is unknown", () => {
		expect(
			getChatSettingsUpdate(undefined, { model: "auto", webSearch: true }),
		).toBeNull();
		expect(
			getChatSettingsUpdate(null, { model: "auto", webSearch: true }),
		).toBeNull();
	});

	it("returns null when nothing changed", () => {
		expect(
			getChatSettingsUpdate(
				{ model: "openai/gpt-4o", webSearch: false },
				{ model: "openai/gpt-4o", webSearch: false },
			),
		).toBeNull();
	});

	it("returns a switched model", () => {
		expect(
			getChatSettingsUpdate(
				{ model: "auto", webSearch: false },
				{ model: "anthropic/claude-sonnet-4", webSearch: false },
			),
		).toEqual({ model: "anthropic/claude-sonnet-4" });
	});

	it("returns a toggled web search", () => {
		expect(
			getChatSettingsUpdate(
				{ model: "auto", webSearch: true },
				{ model: "auto", webSearch: false },
			),
		).toEqual({ webSearch: false });
	});

	it("treats a missing stored web search as off", () => {
		expect(
			getChatSettingsUpdate(
				{ model: "auto", webSearch: null },
				{ model: "auto", webSearch: false },
			),
		).toBeNull();
		expect(
			getChatSettingsUpdate(
				{ model: "auto" },
				{ model: "auto", webSearch: true },
			),
		).toEqual({ webSearch: true });
	});

	it("never clears the stored model", () => {
		expect(
			getChatSettingsUpdate(
				{ model: "auto", webSearch: false },
				{ model: "", webSearch: true },
			),
		).toEqual({ webSearch: true });
	});
});

describe("createChatSettingsPersister", () => {
	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

	it("saves a switch back while the first PATCH is in flight", async () => {
		const calls: unknown[] = [];
		let release: () => void = () => {};
		const first = new Promise<void>((resolve) => {
			release = resolve;
		});
		const persist = createChatSettingsPersister(async (_id, update) => {
			calls.push(update);
			if (calls.length === 1) {
				await first;
			}
		});
		const stored = { model: "a", webSearch: false };

		persist("chat", stored, { model: "b", webSearch: false });
		persist("chat", stored, { model: "a", webSearch: false });
		await flush();
		expect(calls).toEqual([{ model: "b" }]);

		release();
		await flush();
		expect(calls).toEqual([{ model: "b" }, { model: "a" }]);
	});

	it("retries against the stored chat after a failed PATCH", async () => {
		const calls: unknown[] = [];
		const persist = createChatSettingsPersister(async (_id, update) => {
			calls.push(update);
			if (calls.length === 1) {
				throw new Error("network");
			}
		});
		const stored = { model: "a", webSearch: false };

		persist("chat", stored, { model: "b", webSearch: false });
		await flush();
		persist("chat", stored, { model: "b", webSearch: false });
		await flush();
		expect(calls).toEqual([{ model: "b" }, { model: "b" }]);
	});
});
