import { api } from "@/api/client";
import { eligibleModels } from "@/lib/models";

/** Free chat models that answer today. There are days without any. */
export function useFreeModels() {
	const models = api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000 },
	);
	return eligibleModels(models.data?.models ?? [], "text").filter(
		(model) => model.free,
	);
}

/** A free model to begin with when the personal workspace has no allowance. */
export function useFreeStart(organizationId: string) {
	const plan = api.useQuery("get", "/chat-plans/status", {});
	const [first] = useFreeModels();
	const status = plan.data;
	if (!first || !status || status.organizationId !== organizationId) {
		return undefined;
	}
	const left =
		Number(status.regularCredits) +
		(status.chatPlan === "none" ? 0 : Number(status.chatPlanCreditsRemaining));
	return left > 0 ? undefined : first.id;
}
