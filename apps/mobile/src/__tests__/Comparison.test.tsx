import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	render,
	screen,
	userEvent,
	waitFor,
	act,
} from "@testing-library/react-native";
import { Alert } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { client, api } from "@/api/client";
import { completeComparisonPanel, loadComparison } from "@/api/comparison";
import { continueComparison } from "@/api/comparison-tools";
import { ApiError } from "@/api/errors";
import { saveReply } from "@/api/reply";
import { Comparison } from "@/screens/Comparison";
import { Conversation } from "@/screens/Conversation";

jest.mock("@/api/client", () => ({
	api: { useQuery: jest.fn() },
	client: { GET: jest.fn(), PATCH: jest.fn() },
	queryClient: { invalidateQueries: jest.fn() },
}));
jest.mock("@/screens/Chat", () => ({ Chat: () => null }));
jest.mock("@/api/comparison", () => ({
	loadComparison: jest.fn(),
	completeComparisonPanel: jest.fn(),
	createComparison: jest.fn(),
}));
jest.mock("@/api/comparison-tools", () => ({ continueComparison: jest.fn() }));
jest.mock("@/api/reply", () => ({
	...jest.requireActual("@/api/reply"),
	saveReply: jest.fn(),
}));
jest.mock("@/auth/session", () => ({ auth: {} }));
jest.mock("@/lib/chat-files", () => ({
	attachmentLimit: 8,
	pickAttachments: jest.fn(),
}));
jest.mock("@/lib/export-file", () => ({ exportFile: jest.fn() }));
jest.mock("@/lib/preferences", () => ({
	...jest.requireActual("@/lib/preferences"),
	usePreferences: () => ({
		data: {
			chat: { systemPrompt: "", reasoningEffort: "auto", webSearch: false },
		},
	}),
}));
jest.mock("@/components/ChatSettings", () => ({ ChatSettings: () => null }));
jest.mock("@/components/ModelPicker", () => ({
	ModelPicker: () => null,
	ModelSheet: () => null,
}));
jest.mock("@react-native-clipboard/clipboard", () => ({
	setString: jest.fn(),
}));
jest.useFakeTimers();

beforeEach(() => {
	jest.clearAllMocks();
	for (const mock of [
		completeComparisonPanel,
		continueComparison,
		saveReply,
		client.GET,
		client.PATCH,
	]) {
		(mock as jest.Mock).mockReset();
	}
	(api.useQuery as jest.Mock).mockReturnValue({ data: undefined });
	(loadComparison as jest.Mock).mockResolvedValue(
		["first", "second"].map((id) => ({
			chat: {
				id,
				model: id,
				title: "Saved comparison",
				status: "active",
				comparisonEnabled: id === "first",
			},
			messages: [],
		})),
	);
});

async function show(onOpenChat = jest.fn()) {
	await render(
		<SafeAreaProvider
			initialMetrics={{
				frame: { x: 0, y: 0, width: 400, height: 850 },
				insets: { top: 60, bottom: 30, left: 0, right: 0 },
			}}
		>
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { queries: { retry: false } } })
				}
			>
				<Comparison
					chatId="first"
					organizationId="workspace"
					projectId="project"
					onOpenChat={onOpenChat}
				/>
			</QueryClientProvider>
		</SafeAreaProvider>,
	);
	await screen.findByText("Saved comparison");
	const user = userEvent.setup();
	await user.type(screen.getByLabelText("Message to all models"), "A question");
	return user;
}

test("isolates a failed model and lets the user inspect its error", async () => {
	jest
		.mocked(completeComparisonPanel)
		.mockImplementation(async ({ panel, onSaved }) => {
			if (panel.id === "second") {
				throw new Error("Model unavailable");
			}
			onSaved();
		});
	const user = await show();
	await user.press(screen.getByRole("button", { name: "Send to all models" }));
	await screen.findByText(
		"Some models need attention. Select a model to review its result.",
	);
	expect(completeComparisonPanel).toHaveBeenCalledTimes(2);
	await user.press(screen.getByRole("button", { name: "Model 2" }));
	expect(screen.getByRole("alert")).toHaveTextContent("Model unavailable");
});

test("gives every model the chosen skills, and web search to those that have it", async () => {
	const skill = { id: "harbor", name: "Harbor", instructions: "Say HARBOR." };
	const model = (id: string, webSearch: boolean) => ({
		id,
		mappings: [
			{
				providerId: "provider",
				status: "active",
				deactivatedAt: null,
				webSearch,
			},
		],
	});
	(api.useQuery as jest.Mock).mockImplementation((_, path: string) => ({
		data:
			path === "/skills"
				? { skills: [{ ...skill, description: "", enabled: true }] }
				: path === "/internal/models"
					? { models: [model("first", true), model("second", false)] }
					: undefined,
	}));
	const user = await show();
	await user.press(screen.getByRole("button", { name: "Add to message" }));
	await user.press(screen.getByRole("menuitem", { name: "Search the web" }));
	const message = screen.getByLabelText("Message to all models");
	await user.type(message, " @har");
	await user.press(screen.getByRole("button", { name: "Use skill Harbor" }));
	expect(
		screen.getByRole("button", { name: "Remove skill Harbor" }),
	).toBeOnTheScreen();
	await user.press(screen.getByRole("button", { name: "Send to all models" }));
	await waitFor(() => expect(completeComparisonPanel).toHaveBeenCalledTimes(2));
	for (const [id, webSearch] of [
		["first", true],
		["second", false],
	] as const) {
		expect(completeComparisonPanel).toHaveBeenCalledWith(
			expect.objectContaining({
				panel: { id, model: id },
				prompt: "A question ",
				settings: expect.objectContaining({ webSearch }),
				skills: [skill],
			}),
		);
	}
});

test("retries saving a retained reply without calling the models again", async () => {
	jest
		.mocked(completeComparisonPanel)
		.mockImplementation(async ({ panel, onReply, onSaved }) => {
			if (panel.id === "first") {
				onReply({
					model: "first",
					content: "An answer worth keeping",
					replyToId: "user",
					replyId: "new-answer",
					reasoning: "",
					sources: [],
				});
				throw new Error("History unavailable");
			}
			onSaved();
		});
	(client.GET as jest.Mock).mockResolvedValue({
		data: {
			messages: [
				{ id: "changed", role: "user", content: "Another question" },
				{ id: "old", role: "assistant", content: "Old answer" },
			],
		},
	});
	const user = await show();
	await user.press(screen.getByRole("button", { name: "Send to all models" }));
	await user.press(
		await screen.findByRole("button", { name: "Retry saving response" }),
	);
	await waitFor(() =>
		expect(saveReply).toHaveBeenCalledWith(
			"first",
			expect.objectContaining({ content: "An answer worth keeping" }),
			"new-answer",
			"user",
		),
	);
	expect(completeComparisonPanel).toHaveBeenCalledTimes(2);
	await waitFor(() =>
		expect(
			screen.queryByRole("button", { name: "Retry saving response" }),
		).not.toBeOnTheScreen(),
	);
});

const pendingRequest = {
	type: "dynamic-tool" as const,
	toolName: "gmail__search_messages",
	toolCallId: "search",
	state: "approval-requested" as const,
	input: { query: "demo" },
};
function pendingHistory(): Awaited<ReturnType<typeof loadComparison>> {
	return ["first", "second"].map((id) => ({
		chat: {
			id,
			model: id,
			title: "Saved comparison",
			status: "active",
			webSearch: false,
			pinned: false,
			comparisonEnabled: id === "first",
			shareId: null,
			sharedAt: null,
			orgShares: [],
			projectId: null,
			createdAt: "2026-09-16T00:00:00Z",
			updatedAt: "2026-09-16T00:00:00Z",
			messageCount: id === "first" ? 2 : 1,
		},
		comparisonChatIds: id === "first" ? ["second"] : [],
		messages: [
			{
				images: null,
				audios: null,
				reasoning: null,
				tools: null,
				sources: null,
				metadata: null,
				sequence: 0,
				createdAt: "2026-09-16T00:00:00Z",
				id: "user-" + id,
				role: "user",
				content: "Find the meeting",
				attachments: [],
				sourceLinks: [],
			},
			...(id === "first"
				? [
						{
							images: null,
							audios: null,
							reasoning: null,
							sources: null,
							tools: JSON.stringify([pendingRequest]),
							metadata: null,
							sequence: 1,
							createdAt: "2026-09-16T00:00:00Z",
							id: "assistant",
							role: "assistant" as const,
							content: "",
							attachments: [],
							sourceLinks: [],
							toolParts: [pendingRequest],
						},
					]
				: []),
		],
	}));
}

test("restores primary approvals and keeps other models separate", async () => {
	jest.mocked(loadComparison).mockResolvedValue(pendingHistory());
	const user = await show();
	expect(
		screen.getByRole("button", { name: "Approve Gmail: search messages" }),
	).toBeEnabled();
	expect(
		screen.getByRole("button", { name: "Send to all models" }),
	).toBeDisabled();
	expect(
		screen.getByRole("button", { name: "Retry this model" }),
	).toBeDisabled();
	await user.press(screen.getByRole("button", { name: "Model 2" }));
	expect(
		screen.queryByRole("button", { name: "Approve Gmail: search messages" }),
	).not.toBeOnTheScreen();
	expect(
		screen.getByRole("button", { name: "Retry this model" }),
	).toBeEnabled();
	await user.press(screen.getByRole("button", { name: "Model 1" }));
	await user.press(
		screen.getByRole("button", { name: "Decline Gmail: search messages" }),
	);
	expect(continueComparison).toHaveBeenCalledWith(
		expect.objectContaining({
			chatId: "first",
			answer: { messageId: "assistant", toolCallId: "search", approved: false },
		}),
	);
});

test("an interrupted approval exposes continuation without another Approve button", async () => {
	jest.mocked(loadComparison).mockResolvedValue(pendingHistory());
	jest
		.mocked(continueComparison)
		.mockImplementation(async ({ onStored, signal }) => {
			onStored({
				...pendingHistory()[0].messages[1],
				metadata: { toolContinuation: true },
				toolParts: [
					{
						...pendingRequest,
						state: "output-error",
						errorText: "The result could not be confirmed.",
					},
				],
			});
			await new Promise<void>((_resolve, reject) =>
				signal.addEventListener("abort", () =>
					reject(new Error("The result could not be confirmed.")),
				),
			);
		});
	const user = await show();
	await user.press(
		screen.getByRole("button", { name: "Approve Gmail: search messages" }),
	);
	await user.press(
		await screen.findByRole("button", { name: "Stop response" }),
	);
	await waitFor(() =>
		expect(
			screen.getByRole("button", { name: "Continue response" }),
		).toBeEnabled(),
	);
	expect(
		screen.queryByRole("button", { name: "Approve Gmail: search messages" }),
	).not.toBeOnTheScreen();
	expect(continueComparison).toHaveBeenCalledTimes(1);
});

test("does not submit cached panels when comparison was turned off elsewhere", async () => {
	const user = await show();
	const [root] = pendingHistory();
	jest.mocked(loadComparison).mockResolvedValue([
		{
			...root,
			chat: { ...root.chat, comparisonEnabled: false },
			messages: [],
		},
	]);
	await user.press(screen.getByRole("button", { name: "Send to all models" }));
	await waitFor(() => expect(loadComparison).toHaveBeenCalledTimes(2));
	expect(completeComparisonPanel).not.toHaveBeenCalled();
});

test("exit persists on the root before returning to one chat from a child", async () => {
	const open = jest.fn();
	const user = await show(open);
	await user.press(screen.getByRole("button", { name: "Model 2" }));
	(client.PATCH as jest.Mock)
		.mockRejectedValueOnce(new Error("Offline"))
		.mockResolvedValueOnce({
			data: { chat: { id: "first", comparisonEnabled: false } },
		});
	const exit = screen.getByRole("button", { name: "Exit comparison" });
	await user.press(exit);
	await screen.findByText("Offline");
	expect(open).not.toHaveBeenCalled();
	await user.press(exit);
	await waitFor(() => expect(open).toHaveBeenCalledWith("first", true));
	expect(client.PATCH).toHaveBeenLastCalledWith("/chats/{id}", {
		params: { path: { id: "first" } },
		body: { comparisonEnabled: false },
	});
	expect(completeComparisonPanel).not.toHaveBeenCalled();
});

test.each([true, false])(
	"a prompt conflict can be discarded without attaching to a different prompt (initial: %s)",
	async (initial) => {
		const conflict = new ApiError(
			"The prompt changed before the reply was saved",
			409,
		);
		jest
			.mocked(completeComparisonPanel)
			.mockImplementation(async ({ panel, onReply, onSaved }) => {
				if (panel.id === "second") {
					onReply({
						model: "second",
						content: "For the original question",
						replyToId: "old",
						replyId: "reply",
						reasoning: "",
						sources: [],
					});
					throw initial ? conflict : new Error("Offline");
				}
				onSaved();
			});
		jest.mocked(saveReply).mockRejectedValueOnce(conflict);
		const open = jest.fn();
		const user = await show(open);
		await user.press(
			screen.getByRole("button", { name: "Send to all models" }),
		);
		await user.press(screen.getByRole("button", { name: "Model 2" }));
		if (!initial) {
			await user.press(
				await screen.findByRole("button", { name: "Retry saving response" }),
			);
		}
		await screen.findByText(/The prompt changed/);
		expect(
			screen.queryByRole("button", { name: "Retry saving response" }),
		).not.toBeOnTheScreen();
		expect(
			screen.getByRole("button", { name: "Exit comparison" }),
		).toBeDisabled();
		const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
		try {
			await user.press(
				await screen.findByRole("button", { name: "Discard response" }),
			);
			const confirm = alert.mock.calls[0][2]?.find(
				(button) => button.style === "destructive",
			);
			expect(confirm).toBeDefined();
			await act(async () => {
				confirm?.onPress?.();
			});
		} finally {
			alert.mockRestore();
		}
		expect(
			screen.queryByRole("button", { name: "Discard response" }),
		).not.toBeOnTheScreen();
		expect(screen.queryByText(/The prompt changed/)).not.toBeOnTheScreen();
		await user.type(
			screen.getByLabelText("Message to all models"),
			"Another question",
		);
		expect(
			screen.getByRole("button", { name: "Send to all models" }),
		).toBeEnabled();
		(client.PATCH as jest.Mock).mockResolvedValueOnce({
			data: { chat: { id: "first", comparisonEnabled: false } },
		});
		await user.press(screen.getByRole("button", { name: "Exit comparison" }));
		await waitFor(() => expect(open).toHaveBeenCalledWith("first", true));
		expect(saveReply).toHaveBeenCalledTimes(initial ? 0 : 1);
		expect(completeComparisonPanel).toHaveBeenCalledTimes(2);
	},
);

test("a disappearing model and a failed refresh cannot strand or erase another draft", async () => {
	const cache = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const screenData = {
		data: { chat: { comparisonEnabled: true } },
		isFetchedAfterMount: true,
	};
	(api.useQuery as jest.Mock).mockReturnValue(screenData);
	const comparison = () => (
		<SafeAreaProvider
			initialMetrics={{
				frame: { x: 0, y: 0, width: 400, height: 850 },
				insets: { top: 60, bottom: 30, left: 0, right: 0 },
			}}
		>
			<QueryClientProvider client={cache}>
				<Conversation
					chatId="first"
					organizationId="workspace"
					projectId="project"
					onOpenChat={jest.fn()}
				/>
			</QueryClientProvider>
		</SafeAreaProvider>
	);
	jest
		.mocked(completeComparisonPanel)
		.mockImplementation(async ({ panel, onReply }) => {
			onReply({
				model: panel.model,
				content: "Draft for " + panel.id,
				replyToId: "old",
				replyId: "reply-" + panel.id,
				reasoning: "",
				sources: [],
			});
			throw new ApiError("The prompt changed", 409);
		});
	await render(comparison());
	await screen.findByText("Saved comparison");
	const user = userEvent.setup();
	await user.type(screen.getByLabelText("Message to all models"), "A question");
	await user.press(screen.getByRole("button", { name: "Send to all models" }));
	const discard = () =>
		screen.getByRole("button", { name: "Discard response" });
	await screen.findByRole("button", { name: "Discard response" });
	const root = pendingHistory()[0];
	await act(async () => {
		cache.setQueryData(
			["comparison-session", "first"],
			[{ ...root, comparisonChatIds: [], messages: [] }],
		);
	});
	const confirm = jest
		.spyOn(Alert, "alert")
		.mockImplementation((_title, _message, buttons) =>
			buttons?.find((b) => b.style === "destructive")?.onPress?.(),
		);
	try {
		await user.press(discard());
		expect(
			screen.getByRole("button", { name: "Exit comparison" }),
		).toBeDisabled();
		(api.useQuery as jest.Mock).mockReturnValue({
			...screenData,
			error: new Error("Offline"),
		});
		await screen.rerender(comparison());
		await user.press(screen.getByRole("button", { name: "Model 2" }));
		await user.press(discard());
		await screen.findByText("Offline");
		expect(
			screen.queryByRole("button", { name: "Send to all models" }),
		).not.toBeOnTheScreen();
		(api.useQuery as jest.Mock).mockReturnValue(screenData);
		await screen.rerender(comparison());
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "Exit comparison" }),
			).toBeEnabled(),
		);
		expect(completeComparisonPanel).toHaveBeenCalledTimes(2);
	} finally {
		confirm.mockRestore();
	}
});

test("temporary connector contention allows a save-only retry against the original prompt", async () => {
	const history = pendingHistory();
	const assistant = history[0].messages[1];
	assistant.metadata = { toolContinuation: true };
	assistant.toolParts = [];
	assistant.tools = "[]";
	jest.mocked(loadComparison).mockResolvedValue(history);
	jest.mocked(continueComparison).mockImplementation(async ({ onReply }) => {
		onReply(
			{
				model: "first",
				content: "One paid result",
				sources: [],
				reasoning: "",
				replyToId: "user-first",
			},
			"assistant",
		);
		throw new ApiError("A connector is still finishing this reply.", 409);
	});
	const user = await show();
	await user.press(screen.getByRole("button", { name: "Continue response" }));
	const retry = await screen.findByRole("button", {
		name: "Retry saving response",
	});
	assistant.metadata = { toolContinuation: false };
	await user.press(retry);
	expect(saveReply).not.toHaveBeenCalled();
	assistant.metadata = { toolContinuation: true };
	await user.press(
		screen.getByRole("button", { name: "Retry saving response" }),
	);
	await waitFor(() =>
		expect(saveReply).toHaveBeenCalledWith(
			"first",
			expect.objectContaining({ content: "One paid result" }),
			"assistant",
			"user-first",
		),
	);
	expect(continueComparison).toHaveBeenCalledTimes(1);
	expect(completeComparisonPanel).not.toHaveBeenCalled();
});
