import { redirect } from "next/navigation";

import { carrySignupMethod } from "@llmgateway/shared/signup-method";

export default async function SessionsPage({
	params,
	searchParams,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
	searchParams: Promise<{ signup_method?: string | string[] }>;
}) {
	const { orgId, projectId } = await params;
	const { signup_method: signupMethod } = await searchParams;
	redirect(
		carrySignupMethod(`/dashboard/${orgId}/${projectId}/agents`, signupMethod),
	);
}
