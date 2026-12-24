import { beforeEach, describe, expect, test, vi } from "vitest";

import SessionsPage from "./[orgId]/[projectId]/sessions/page.js";
import OrgPage from "./[orgId]/page.js";
import DashboardPage from "./page.js";
import ReferralsPage from "./referrals/page.js";

const { getUserMe, getOrganizations, getOrgProjects } = vi.hoisted(() => ({
	getUserMe: vi.fn(),
	getOrganizations: vi.fn(),
	getOrgProjects: vi.fn(),
}));

vi.mock("@/lib/server-api", () => ({
	getUserMe,
	getOrganizations,
	getOrgProjects,
}));

vi.mock("@/lib/last-used-project-server", () => ({
	getLastUsedProjectId: async () => undefined,
}));

vi.mock("next/navigation", () => ({
	redirect: (url: string) => {
		throw new Error(`redirect ${url}`);
	},
}));

const marker = { signup_method: "google" };
const organizations = { organizations: [{ id: "org-1" }] };
const projects = { projects: [{ id: "project-1" }] };

describe("dashboard redirects after a social sign-up", () => {
	beforeEach(() => {
		getUserMe.mockReset().mockResolvedValue({ user: { id: "user-1" } });
		getOrganizations.mockReset().mockResolvedValue(organizations);
		getOrgProjects.mockReset().mockResolvedValue(projects);
	});

	test.each([
		{ to: "/dashboard/org-1/project-1", orgs: organizations, projects },
		{ to: "/dashboard/org-1", orgs: organizations, projects: null },
		{ to: "/dashboard/org-1", orgs: organizations, projects: { projects: [] } },
		{ to: "/onboarding", orgs: { organizations: [] }, projects },
		{ to: "/onboarding", orgs: null, projects },
	])("/dashboard keeps the marker on the way to $to", async (scenario) => {
		getOrganizations.mockResolvedValue(scenario.orgs);
		getOrgProjects.mockResolvedValue(scenario.projects);

		await expect(
			DashboardPage({ searchParams: Promise.resolve(marker) }),
		).rejects.toThrow(
			`redirect ${scenario.to}?signup_method=google&signup_carried=1`,
		);
	});

	test("the organization page keeps it too", async () => {
		await expect(
			OrgPage({
				params: Promise.resolve({ orgId: "org-1" }),
				searchParams: Promise.resolve(marker),
			}),
		).rejects.toThrow(
			"redirect /dashboard/org-1/project-1?signup_method=google&signup_carried=1",
		);
	});

	test("the referrals and sessions redirects keep it too", async () => {
		const searchParams = Promise.resolve(marker);
		await expect(ReferralsPage({ searchParams })).rejects.toThrow(
			"redirect /dashboard/org-1/org/referrals?signup_method=google&signup_carried=1",
		);
		await expect(
			SessionsPage({
				params: Promise.resolve({ orgId: "org-1", projectId: "project-1" }),
				searchParams,
			}),
		).rejects.toThrow(
			"redirect /dashboard/org-1/project-1/agents?signup_method=google&signup_carried=1",
		);

		getOrganizations.mockResolvedValue({ organizations: [] });
		await expect(ReferralsPage({ searchParams })).rejects.toThrow(
			"redirect /onboarding?redirect=%2Fdashboard%2Freferrals&signup_method=google&signup_carried=1",
		);
	});

	test.each([{}, { signup_method: "https://evil.example" }])(
		"an ordinary visit or unknown value adds nothing: %j",
		async (searchParams) => {
			await expect(
				DashboardPage({ searchParams: Promise.resolve(searchParams) }),
			).rejects.toThrow(/^redirect \/dashboard\/org-1\/project-1$/);
		},
	);
});
