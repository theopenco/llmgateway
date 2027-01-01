import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { redirect } from "next/navigation";

import { DashboardClient } from "@/components/dashboard/dashboard-client";
import { getOrganizations, getOrgProjects, getUserMe } from "@/lib/server-api";
import { createServerQuery } from "@/lib/server-query";
import { getTimeZonePreference } from "@/lib/timezone-server";

import { thisWeekDayKeyRange } from "@llmgateway/shared";
import { carrySignupMethod } from "@llmgateway/shared/signup-method";

export default async function Dashboard({
	params,
	searchParams,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
	searchParams?: Promise<{
		days?: string;
		from?: string;
		to?: string;
		signup_method?: string | string[];
	}>;
}) {
	const { orgId, projectId } = await params;
	const [orgsData, userData, projectsData] = await Promise.all([
		getOrganizations(),
		getUserMe(),
		getOrgProjects(orgId),
	]);

	const searchParamsData = await searchParams;

	const role = orgsData?.organizations?.find((o) => o.id === orgId)?.role;
	if (role === "developer") {
		redirect(
			carrySignupMethod(
				`/dashboard/${orgId}/${projectId}/me`,
				searchParamsData?.signup_method,
			),
		);
	}

	// Layouts render in parallel and may redirect or show the unauthorized view.
	// Without a confirmed user and project access, leave activity to the client
	// instead of streaming a 401 or 403.
	const hasProject = projectsData?.projects.some((p) => p.id === projectId);
	if (!userData?.user || !hasProject) {
		return <DashboardClient />;
	}

	// Bucket and default the range in the user's display zone, the same key the
	// client query builds, so it picks up this prefetch instead of refetching.
	const { timeZone } = await getTimeZonePreference();
	const defaults = thisWeekDayKeyRange(new Date(), timeZone);
	const fromParam = searchParamsData?.from ?? defaults.from;
	const toParam = searchParamsData?.to ?? defaults.to;

	// Not awaited: the page renders its loading state immediately and the
	// activity data streams in, instead of holding back the first paint.
	const { queryClient, api } = await createServerQuery();
	void queryClient.prefetchQuery(
		api.queryOptions("get", "/activity", {
			params: {
				query: {
					from: fromParam,
					to: toParam,
					timezone: timeZone,
					projectId,
				},
			},
		}),
	);

	// A failed server request reaches the browser as an error; retry once there
	// with the client's own fetch, as the old null fallback did.
	return (
		<HydrationBoundary
			state={dehydrate(queryClient)}
			options={{ defaultOptions: { queries: { retry: 1 } } }}
		>
			<DashboardClient />
		</HydrationBoundary>
	);
}
