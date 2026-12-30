import { redirect } from "next/navigation";

import { getAuthPagePath } from "@/lib/auth-redirect";
import { getOrganizations } from "@/lib/server-api";

import { carrySignupMethod } from "@llmgateway/shared/signup-method";

import type { Route } from "next";

const REFERRALS_PATH = "/dashboard/referrals";

export default async function DashboardReferralsRedirectPage({
	searchParams,
}: {
	searchParams: Promise<{ signup_method?: string | string[] }>;
}) {
	const [data, { signup_method: signupMethod }] = await Promise.all([
		getOrganizations(),
		searchParams,
	]);
	const orgId = data?.organizations?.[0]?.id;

	if (!orgId) {
		redirect(
			carrySignupMethod(
				getAuthPagePath("/onboarding", REFERRALS_PATH),
				signupMethod,
			) as Route,
		);
	}

	redirect(
		carrySignupMethod(`/dashboard/${orgId}/org/referrals`, signupMethod),
	);
}
