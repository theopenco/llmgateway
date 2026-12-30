import { expect, it, vi } from "vitest";

import { updateGoogleTagPage } from "@/lib/google-tag";

import { GoogleTagPage } from "./google-tag";

import type * as React from "react";

const navigation = vi.hoisted(() => ({ pathname: "/a", search: "" }));

vi.mock("next/navigation", () => ({
	usePathname: () => navigation.pathname,
	useSearchParams: () => new URLSearchParams(navigation.search),
}));
vi.mock("@/lib/google-tag", () => ({
	startGoogleTag: vi.fn(),
	updateGoogleTagPage: vi.fn(),
}));
// Runs an effect when a dependency changed, like React after a render.
vi.mock("react", async (original) => {
	let last: unknown[] | undefined;
	return {
		...(await original<typeof React>()),
		useEffect: (effect: () => void, dependencies: unknown[]) => {
			if (dependencies.some((value, index) => value !== last?.[index])) {
				effect();
			}
			last = dependencies;
		},
	};
});

it("updates the page when its path or its query changes", () => {
	const updates = [
		{ pathname: "/a", search: "utm_source=news" },
		{ pathname: "/a", search: "utm_source=news" },
		{ pathname: "/a", search: "" },
		{ pathname: "/b", search: "" },
	].map((next) => {
		Object.assign(navigation, next);
		GoogleTagPage();
		return vi.mocked(updateGoogleTagPage).mock.calls.length;
	});
	expect(updates).toEqual([1, 1, 2, 3]);
});
