import { render, screen } from "@testing-library/react-native";

import { api } from "@/api/client";
import { Membership } from "@/components/Membership";
import { useWorkspace } from "@/lib/workspace";

jest.mock("@/api/client", () => ({ api: { useQuery: jest.fn() } }));
jest.mock("@/lib/workspace", () => ({ useWorkspace: jest.fn() }));

const none = {
	hasPersonalOrg: true,
	chatPlan: "none",
	chatPlanCreditsLimit: "0",
	chatPlanCreditsRemaining: "0",
	chatPlanExpiresAt: null,
	regularCredits: "0",
	organizationId: "personal",
};

async function show(plan: object, organizationId: string) {
	(api.useQuery as jest.Mock).mockImplementation(
		(_method: string, path: string) => ({
			data: path === "/chat-plans/status" ? plan : { models: [] },
		}),
	);
	(useWorkspace as jest.Mock).mockReturnValue({ data: { organizationId } });
	await render(<Membership />);
}

test("stays out of the way in an organization when there is no membership", async () => {
	await show(none, "team");
	expect(screen.queryByText("Guest access")).not.toBeOnTheScreen();
});

test("tells apart an empty personal workspace from one with credits", async () => {
	await show(none, "personal");
	expect(
		screen.getByText("Your personal workspace has no allowance."),
	).toBeOnTheScreen();
	await show({ ...none, regularCredits: "4" }, "personal");
	expect(
		screen.getByText("Your personal workspace is ready to use."),
	).toBeOnTheScreen();
});

test("a membership is shown everywhere, and never with a price or a way to pay", async () => {
	await show(
		{
			...none,
			chatPlan: "plus",
			chatPlanCreditsLimit: "40",
			chatPlanCreditsRemaining: "10",
		},
		"team",
	);
	expect(screen.getByText("Plus member")).toBeOnTheScreen();
	expect(screen.getByText("25% left")).toBeOnTheScreen();
	expect(screen.queryByText(/\$|upgrade|buy|subscribe/i)).not.toBeOnTheScreen();
});
