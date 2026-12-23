import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Alert } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { client } from "@/api/client";
import { runDecision } from "@/api/decisions";
import { ReportSheet } from "@/components/ReportSheet";
import { hideItem, showHiddenItems } from "@/lib/safety";
import { DecisionStudio } from "@/screens/DecisionStudio";

const mockHistory: { id: string; title: string }[] = [];
jest.mock("@react-native-clipboard/clipboard", () => ({
	setString: jest.fn(),
}));
jest.mock("@/api/client", () => ({
	api: {
		useQuery: (_method: string, path: string) => ({
			data:
				path === "/internal/models"
					? {
							models: [
								{
									id: "jev",
									name: "Jev",
									status: "active",
									output: ["decision"],
									mappings: [
										{ providerId: "typesafe", vision: false, status: "active" },
									],
								},
								{
									id: "paused",
									name: "Paused decider",
									status: "active",
									output: ["decision"],
									mappings: [{ providerId: "airside", status: "inactive" }],
								},
							],
						}
					: path === "/playground/decision-history"
						? {
								items: mockHistory.map((entry) => ({
									...entry,
									prompt: "Old ticket",
									createdAt: "2026-11-01T10:00:00.000Z",
									inputImageCount: 0,
									questions: [],
									models: [],
								})),
							}
						: { favorites: [] },
		}),
		useMutation: () => ({ mutate: jest.fn() }),
	},
	client: { POST: jest.fn() },
	queryClient: { invalidateQueries: jest.fn() },
}));
jest.mock("@/api/decisions", () => ({
	...jest.requireActual("@/api/decisions"),
	runDecision: jest.fn(),
}));
jest.mock("@/api/gateway", () => ({ gatewayClient: jest.fn() }));
jest.mock("@/components/ReportSheet", () => ({
	ReportSheet: jest.fn(() => null),
}));
jest.mock("@/lib/chat-files", () => ({ pickAttachments: jest.fn() }));
jest.mock("@/lib/export-file", () => ({ exportFile: jest.fn() }));
jest.useFakeTimers();

beforeEach(() => {
	jest.clearAllMocks();
	showHiddenItems();
	mockHistory.splice(0, Infinity, { id: "saved", title: "Billing triage" });
});

async function renderStudio() {
	await render(
		<SafeAreaProvider
			initialMetrics={{
				frame: { x: 0, y: 0, width: 400, height: 850 },
				insets: { top: 60, bottom: 30, left: 0, right: 0 },
			}}
		>
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { mutations: { retry: false } } })
				}
			>
				<DecisionStudio organizationId="organization" projectId="project" />
			</QueryClientProvider>
		</SafeAreaProvider>,
	);
}

test("runs a preset, shows probabilities and saves the run", async () => {
	jest.mocked(runDecision).mockResolvedValue({
		modelId: "jev",
		modelName: "jev",
		answers: [
			{
				type: "choice",
				name: "department",
				choice: "billing",
				probabilities: [
					{ value: "billing", probability: 0.9 },
					{ value: "technical", probability: 0.06 },
					{ value: "sales", probability: 0.04 },
				],
			},
			{ type: "predicate", name: "is_urgent", probability: 0.75 },
			{
				type: "score",
				name: "churn_risk",
				score: 0.7,
				probabilities: [
					{ value: 0, probability: 0.1 },
					{ value: 1, probability: 0.2 },
					{ value: 2, probability: 0.6 },
					{ value: 3, probability: 0.1 },
				],
			},
		],
	});
	jest.mocked(client.POST).mockResolvedValue({
		data: { item: { id: "new" } },
		response: new Response(),
	});
	await renderStudio();
	const user = userEvent.setup();
	expect(
		screen.queryByRole("button", { name: "Add a picture" }),
	).not.toBeOnTheScreen();
	await user.press(
		screen.getByRole("button", { name: "Triage a support ticket" }),
	);
	await user.press(screen.getByRole("button", { name: "Run decision" }));
	expect(await screen.findByLabelText("billing: 90%")).toBeOnTheScreen();
	expect(screen.getAllByText("billing")).toHaveLength(2);
	expect(screen.getByText("75% yes")).toBeOnTheScreen();
	expect(screen.getByLabelText("High: 60%")).toBeOnTheScreen();
	expect(runDecision).toHaveBeenCalledWith(
		"project",
		"jev",
		expect.stringContaining("charged twice"),
		[],
		expect.arrayContaining([expect.objectContaining({ name: "department" })]),
	);
	await waitFor(() =>
		expect(client.POST).toHaveBeenCalledWith("/playground/decision-history", {
			body: expect.objectContaining({
				organizationId: "organization",
				models: [expect.objectContaining({ modelId: "jev" })],
			}),
		}),
	);
});

test.each(["after", "before"])(
	"a decision that is hidden %s it is saved stays out of history",
	async (moment) => {
		jest.mocked(runDecision).mockResolvedValue({
			modelId: "jev",
			modelName: "jev",
			answers: [{ type: "predicate", name: "q1", probability: 0.4 }],
		});
		let file = (_value: unknown) => {};
		(client.POST as jest.Mock).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					file = resolve;
				}),
		);
		const save = () =>
			act(async () => {
				mockHistory.push({ id: "row", title: "Fresh ticket" });
				file({ data: { item: { id: "row" } } });
			});
		const sheet = () =>
			jest
				.mocked(ReportSheet)
				.mock.calls.filter(([props]) => props.subject)
				.at(-1)![0];
		await renderStudio();
		const user = userEvent.setup();
		await user.type(screen.getByLabelText("Text to decide on"), "Hello");
		await writeQuestion(user, "Hi?");
		await user.press(screen.getByRole("button", { name: "Run decision" }));
		await user.press(
			await screen.findByRole("button", { name: "Options for Jev" }),
		);
		await user.press(screen.getByRole("menuitem", { name: "Report" }));
		// The report is on its way under the name the decision has now.
		const { reference } = sheet().subject!;
		if (moment === "after") {
			await save();
		}
		hideItem(reference);
		await act(async () => sheet().onHidden?.());
		if (moment === "before") {
			await save();
		}
		expect(screen.queryByLabelText("Yes: 40%")).toBeNull();
		await user.press(screen.getByRole("button", { name: "Your decisions" }));
		expect(screen.getAllByText("Billing triage").length).toBeGreaterThan(0);
		expect(screen.queryByText("Fresh ticket")).toBeNull();
	},
);

async function writeQuestion(
	user: ReturnType<typeof userEvent.setup>,
	question: string,
) {
	await user.press(screen.getByRole("button", { name: "Edit question 1" }));
	await user.type(screen.getByLabelText("Question"), question);
	await user.press(screen.getByRole("button", { name: "Done" }));
}

test("keeps answers when saving fails and allows a new run once they are let go", async () => {
	jest.mocked(runDecision).mockResolvedValue({
		modelId: "jev",
		modelName: "jev",
		answers: [{ type: "predicate", name: "q1", probability: 0.4 }],
	});
	jest.mocked(client.POST).mockRejectedValueOnce(new Error("History down"));
	await renderStudio();
	const user = userEvent.setup();
	await user.press(screen.getByRole("button", { name: "Decision model: Jev" }));
	expect(
		screen.queryByRole("button", { name: "Choose Paused decider" }),
	).not.toBeOnTheScreen();
	await user.press(screen.getByRole("button", { name: "Choose Jev" }));
	await user.type(screen.getByLabelText("Text to decide on"), "Hello");
	await writeQuestion(user, "Hi?");
	await user.press(screen.getByRole("button", { name: "Run decision" }));
	expect(await screen.findByText("History down")).toBeOnTheScreen();
	expect(screen.getByLabelText("Yes: 40%")).toBeOnTheScreen();
	expect(
		screen.getByRole("button", { name: "Retry saving to history" }),
	).toBeOnTheScreen();
	const ask = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
	await user.press(screen.getByRole("button", { name: "Edit and run again" }));
	expect(screen.getByLabelText("Yes: 40%")).toBeOnTheScreen();
	await act(async () => ask.mock.lastCall?.[2]?.at(-1)?.onPress?.());
	expect(screen.queryByLabelText("Yes: 40%")).toBeNull();
	expect(screen.getByRole("button", { name: "Run decision" })).toBeEnabled();
});

test("blocks runs until the questions are valid", async () => {
	await renderStudio();
	const user = userEvent.setup();
	expect(
		screen.getByRole("button", { name: "Open Billing triage" }),
	).toBeOnTheScreen();
	await user.type(screen.getByLabelText("Text to decide on"), "Hello");
	expect(screen.getByText("Question 1 needs instructions.")).toBeOnTheScreen();
	expect(screen.getByRole("button", { name: "Run decision" })).toBeDisabled();
	await writeQuestion(user, "Is this a greeting?");
	expect(screen.getByRole("button", { name: "Run decision" })).toBeEnabled();
});
