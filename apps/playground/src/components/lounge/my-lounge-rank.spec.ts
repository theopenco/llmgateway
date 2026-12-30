import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { MyLoungeRank } from "./my-lounge-rank";

const member = vi.hoisted(() => ({
	username: "sam",
	leaderboardKey: "owner",
	profilePublic: true,
}));
vi.mock("@/hooks/useUser", () => ({ useUser: () => ({ user: member }) }));
beforeAll(() => vi.stubGlobal("React", React));
afterAll(() => vi.unstubAllGlobals());
const entry = {
	username: "sam",
	leaderboardKey: "owner",
	name: "Sam",
	image: null,
	points: 711,
	level: 3,
	levelTitle: "Resident",
	rank: 8,
};

it("uses the displayed public row for rank, level and points", () => {
	const html = renderToStaticMarkup(
		createElement(MyLoungeRank, {
			entries: [{ ...entry, username: "someone", rank: 1 }, entry],
		}),
	);
	expect(html).toContain("711");
	expect(html).toContain("Lv 3");
	expect(html).toContain("#8");
});

it("does not borrow a different row or substitute live totals when unlisted", () => {
	const html = renderToStaticMarkup(
		createElement(MyLoungeRank, {
			entries: [{ ...entry, username: "someone" }],
		}),
	);
	expect(html).not.toContain("711");
	expect(html).toContain("View my profile");
});

it("does not assign a recycled username's cached stats to the new owner", () => {
	const html = renderToStaticMarkup(
		createElement(MyLoungeRank, {
			entries: [{ ...entry, leaderboardKey: "former" }],
		}),
	);
	expect(html).not.toContain("711");
});
