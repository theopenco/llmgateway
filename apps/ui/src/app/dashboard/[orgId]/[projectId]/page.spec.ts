import createFetchClient from "openapi-fetch";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { DashboardClient } from "@/components/dashboard/dashboard-client";

import Dashboard from "./page.js";

import type { DehydratedState } from "@tanstack/react-query";
import type { ReactElement } from "react";

const { getUserMe, getOrganizations, getOrgProjects, apiFetch } = vi.hoisted(
	() => ({
		getUserMe: vi.fn(),
		getOrganizations: vi.fn(),
		getOrgProjects: vi.fn(),
		apiFetch: vi.fn(),
	}),
);

vi.mock("@/lib/server-api", () => ({
	getUserMe,
	getOrganizations,
	getOrgProjects,
	createServerApiClient: async () =>
		createFetchClient({ baseUrl: "http://api.test", fetch: apiFetch }),
}));

vi.mock("@/lib/timezone-server", () => ({
	getTimeZonePreference: async () => ({ timeZone: "UTC" }),
}));

vi.mock("@/components/dashboard/dashboard-client", () => ({
	DashboardClient: () => null,
}));

vi.mock("next/navigation", () => ({
	redirect: (url: string) => {
		throw new Error(`redirect ${url}`);
	},
}));

const props = {
	params: Promise.resolve({ orgId: "org-1", projectId: "project-1" }),
	searchParams: Promise.resolve({ from: "2026-01-01", to: "2026-01-07" }),
};

function jsonResponse(status: number, body: unknown) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("project dashboard page", () => {
	beforeEach(() => {
		getUserMe.mockReset();
		getOrganizations.mockReset();
		getOrgProjects.mockReset();
		getOrgProjects.mockResolvedValue({ projects: [{ id: "project-1" }] });
		apiFetch.mockReset();
	});

	test("skips the activity request without a session", async () => {
		getUserMe.mockResolvedValue(null);
		getOrganizations.mockResolvedValue(null);
		apiFetch.mockResolvedValue(jsonResponse(401, { message: "Unauthorized" }));

		const result = (await Dashboard(props)) as ReactElement<
			Record<string, unknown>
		>;

		// Streaming it would hand React a promise that rejects once the API
		// answers 401, which Next.js logs as a server render error.
		expect(result.type).toBe(DashboardClient);
		expect(result.props).not.toHaveProperty("state");
		expect(apiFetch).not.toHaveBeenCalled();
	});

	test.each([
		{ projects: "omit the project", data: { projects: [{ id: "other" }] } },
		{ projects: "cannot be loaded", data: null },
	])(
		"skips the activity request when the org's projects $projects",
		async ({ data }) => {
			getUserMe.mockResolvedValue({ user: { id: "user-1" } });
			getOrganizations.mockResolvedValue({ organizations: [] });
			getOrgProjects.mockResolvedValue(data);
			apiFetch.mockResolvedValue(jsonResponse(403, { message: "Forbidden" }));

			const result = (await Dashboard(props)) as ReactElement<
				Record<string, unknown>
			>;

			expect(result.type).toBe(DashboardClient);
			expect(apiFetch).not.toHaveBeenCalled();
		},
	);

	test.each([
		{ lookup: "succeeds", userData: { user: { id: "user-1" } } },
		{ lookup: "fails", userData: null },
	])(
		"redirects a developer before fetching activity when the user lookup $lookup",
		async ({ userData }) => {
			getUserMe.mockResolvedValue(userData);
			getOrganizations.mockResolvedValue({
				organizations: [{ id: "org-1", role: "developer" }],
			});

			await expect(Dashboard(props)).rejects.toThrow(
				"redirect /dashboard/org-1/project-1/me",
			);
			expect(apiFetch).not.toHaveBeenCalled();
		},
	);

	test("keeps the social sign-up marker on the developer redirect", async () => {
		getUserMe.mockResolvedValue({ user: { id: "user-1" } });
		getOrganizations.mockResolvedValue({
			organizations: [{ id: "org-1", role: "developer" }],
		});

		await expect(
			Dashboard({
				...props,
				searchParams: Promise.resolve({ signup_method: "github" }),
			}),
		).rejects.toThrow(
			"redirect /dashboard/org-1/project-1/me?signup_method=github&signup_carried=1",
		);
	});

	test("streams the pending activity query for a signed-in user", async () => {
		getUserMe.mockResolvedValue({ user: { id: "user-1" } });
		getOrganizations.mockResolvedValue({
			organizations: [{ id: "org-1", role: "owner" }],
		});
		apiFetch.mockResolvedValue(jsonResponse(200, { activity: [] }));

		const result = (await Dashboard(props)) as ReactElement<{
			state: DehydratedState;
		}>;

		const queries = result.props.state.queries;
		expect(queries).toHaveLength(1);
		expect(queries[0]?.queryKey).toEqual([
			"get",
			"/activity",
			{
				params: {
					query: {
						from: "2026-01-01",
						to: "2026-01-07",
						timezone: "UTC",
						projectId: "project-1",
					},
				},
			},
		]);
		await expect(queries[0]?.promise).resolves.toEqual({ activity: [] });
	});
});
