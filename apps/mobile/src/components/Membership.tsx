import { Text, View } from "react-native";

import { api } from "@/api/client";
import { Card, Icon, Meter, styles } from "@/components/ui";
import { useFreeModels } from "@/hooks/use-free-models";
import { useWorkspace } from "@/lib/workspace";

const names = {
	none: "Guest",
	starter: "Starter",
	plus: "Plus",
	pro: "Pro",
} as const;

/** How much of the personal allowance is left. Payments stay on the web. */
export function Membership() {
	const status = api.useQuery(
		"get",
		"/chat-plans/status",
		{},
		{ refetchOnMount: "always" },
	);
	const freeModels = useFreeModels();
	const workspace = useWorkspace();
	const plan = status.data;
	const member = !!plan && plan.chatPlan !== "none";
	const here = plan?.organizationId === workspace.data?.organizationId;
	// Without a membership it says nothing about the other workspaces.
	if (!plan?.hasPersonalOrg || (!member && !here)) {
		return null;
	}
	const limit = Number(plan.chatPlanCreditsLimit);
	const left =
		limit > 0 ? Number(plan.chatPlanCreditsRemaining) / limit : undefined;
	const renews =
		plan.chatPlanExpiresAt &&
		new Date(plan.chatPlanExpiresAt).toLocaleDateString(undefined, {
			month: "long",
			day: "numeric",
		});
	return (
		<Card>
			<View style={[styles.row, { gap: 10 }]}>
				<Icon name="diamond" size={16} color="gold" />
				<Text style={[styles.label, { flex: 1 }]}>
					{plan.chatPlan === "none"
						? "Guest access"
						: `${names[plan.chatPlan]} member`}
				</Text>
				{left !== undefined && (
					<Text style={styles.muted}>{Math.round(left * 100)}% left</Text>
				)}
			</View>
			{left !== undefined && (
				<Meter label="Allowance left" value={left} height={7} />
			)}
			<Text style={styles.caption}>
				{plan.chatPlan === "none"
					? freeModels.length
						? "Models marked Free are available to you."
						: Number(plan.regularCredits) > 0
							? "Your personal workspace is ready to use."
							: "Your personal workspace has no allowance."
					: renews
						? plan.chatPlanCancelled
							? `Ends ${renews}.`
							: `Resets ${renews}.`
						: "Your personal allowance across every studio."}
			</Text>
		</Card>
	);
}
