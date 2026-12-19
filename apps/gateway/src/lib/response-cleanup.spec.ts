import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { runWithResponseCleanup } from "./response-cleanup.js";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

function fakeResponse(state: { destroyed?: boolean; closed?: boolean } = {}) {
	return Object.assign(new EventEmitter(), {
		destroyed: false,
		closed: false,
		...state,
	});
}

function context(outgoing?: EventEmitter) {
	return { env: outgoing ? { outgoing } : undefined } as Context<ServerTypes>;
}

describe("runWithResponseCleanup", () => {
	it("cleans up on close, not when the handler returns", async () => {
		const outgoing = fakeResponse();
		const cleanup = vi.fn();
		await runWithResponseCleanup(context(outgoing), async () => {}, cleanup);
		expect(cleanup).not.toHaveBeenCalled();

		outgoing.emit("close");
		outgoing.emit("close");
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it.each([{ destroyed: true }, { closed: true }])(
		"cleans up after the handler when the response already closed (%j)",
		async (state) => {
			// 'close' already fired before this middleware ran; a listener added
			// now would never be called.
			const outgoing = fakeResponse(state);
			const cleanup = vi.fn();
			const next = vi.fn(async () => {
				expect(cleanup).not.toHaveBeenCalled();
			});
			await runWithResponseCleanup(context(outgoing), next, cleanup);
			expect(next).toHaveBeenCalledTimes(1);
			expect(cleanup).toHaveBeenCalledTimes(1);
			expect(outgoing.listenerCount("close")).toBe(0);
		},
	);

	it("cleans up after the handler without a raw response, even on throw", async () => {
		const cleanup = vi.fn();
		await expect(
			runWithResponseCleanup(
				context(),
				async () => {
					throw new Error("boom");
				},
				cleanup,
			),
		).rejects.toThrow("boom");
		expect(cleanup).toHaveBeenCalledTimes(1);
	});
});
