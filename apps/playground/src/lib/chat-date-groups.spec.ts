import { afterEach, describe, expect, it, vi } from "vitest";

import { formatRelativeDate, groupByDate } from "./chat-date-groups";

describe("chat timestamps", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});
	it.each([
		["2026-03-09T00:30:00", "2026-03-09T00:29:30", "today", "Just now"],
		["2026-03-09T00:30:00", "2026-03-09T00:15:00", "today", "15m ago"],
		["2026-03-09T14:00:00", "2026-03-09T03:30:00", "today", "10h ago"],
		["2026-03-09T00:30:00", "2026-03-08T23:15:00", "yesterday", "Yesterday"],
		["2026-03-09T00:30:00", "2026-03-08T00:30:00", "yesterday", "Yesterday"],
		["2026-03-09T00:30:00", "2026-03-07T21:30:00", "lastWeek", "Mar 7"],
		[
			"2026-11-01T23:45:00-05:00",
			"2026-11-01T00:15:00-04:00",
			"today",
			"24h ago",
		],
		["2026-01-01T00:30:00", "2025-12-31T23:50:00", "yesterday", "Yesterday"],
		["2026-03-09T00:30:00", "2026-02-28T15:00:00", "older", "Feb 28"],
	] as const)(
		"at %s, groups %s under %s and labels it %s",
		(now, then, group, label) => {
			vi.stubEnv("TZ", "America/New_York");
			vi.useFakeTimers();
			vi.setSystemTime(new Date(now));
			const chat = { updatedAt: new Date(then).toISOString() };
			expect(groupByDate([chat])[group]).toEqual([chat]);
			expect(formatRelativeDate(chat.updatedAt)).toBe(label);
		},
	);
});
