import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { CreditsDisplay } from "./credits-display";

vi.mock("@/hooks/useRefreshCredits", () => ({ useCreditChanges: vi.fn() }));

beforeAll(() => vi.stubGlobal("React", React));
afterAll(() => vi.unstubAllGlobals());

vi.mock("@/lib/fetch-client", () => ({
	useApi: () => ({ queryOptions: () => ({}) }),
}));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({}) }));

it.each([
	["0", "$0.00", "No credits remaining"],
	["0.00001", "$0.00001", "Low credits remaining"],
	["0.999", "$0.999", "Low credits remaining"],
	["0.99999999999999999", "$1.00", "Low credits remaining"],
] as const)(
	"shows the balance and warning for %s credits",
	(credits, label, warning) => {
		const html = renderToStaticMarkup(
			createElement(CreditsDisplay, {
				organization: {
					id: "org",
					name: "Organization",
					kind: "default",
					role: "owner",
					plan: "free",
					status: "active",
					retentionLevel: "retain",
					planExpiresAt: null,
					createdAt: "2026-01-01",
					updatedAt: "2026-01-01",
					credits,
				},
			}),
		);
		expect(html).toContain(label);
		expect(html).toContain(warning);
	},
);
