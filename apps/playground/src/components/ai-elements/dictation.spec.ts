import { describe, expect, it, vi } from "vitest";

import { bindDictation, dictationKey } from "./dictation";

describe("conversation dictation", () => {
	it("keeps the recognizer across renders, not across drafts or modes", () => {
		const draft = dictationKey("first", null, false);
		expect(dictationKey("first", null, false)).toBe(draft);
		expect(dictationKey("second", null, false)).not.toBe(draft);
		expect(dictationKey("first", null, true)).not.toBe(draft);
		expect(dictationKey("first", "saved", false)).not.toBe(draft);
		expect(dictationKey("second", null, true)).not.toBe(
			dictationKey("first", null, true),
		);
	});

	it("drops final results during stop and callbacks queued before a switch", () => {
		const append = vi.fn();
		const recognition = {
			onresult: null as ((text: string) => void) | null,
			stop: vi.fn((): void => recognition.onresult?.("during stop")),
		};
		const dispose = bindDictation(recognition, append);
		const queued = recognition.onresult;
		queued?.("first");
		queued?.("second");
		dispose();
		expect(recognition.stop).toHaveBeenCalledOnce();
		expect(recognition.onresult).toBeNull();
		queued?.("late");
		expect(append.mock.calls).toEqual([["first"], ["second"]]);
	});
});
