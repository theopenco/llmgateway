import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Settings } from "react-native";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";

import { client } from "@/api/client";
import { SharedConversations } from "@/screens/SharedConversations";

jest.mock("@react-native-clipboard/clipboard", () => ({
	setString: jest.fn(),
}));
jest.mock("@/api/client", () => ({
	api: {
		useQuery: (_method: string, path: string) => ({
			isRefetching: false,
			data:
				path === "/chats/org/{organizationId}/shares"
					? {
							shares: [
								{
									id: "team-share",
									title: "Team notes",
									createdAt: "2026-12-23T00:00:00.000Z",
								},
							],
						}
					: undefined,
		}),
	},
	client: { GET: jest.fn(), POST: jest.fn() },
	queryClient: { invalidateQueries: jest.fn() },
}));
jest.mock("react-native-enriched-markdown", () => ({
	EnrichedMarkdownText: jest.fn(() => null),
}));
jest.mock("@/lib/export-file", () => ({ exportFile: jest.fn() }));
jest.mock("@/config", () => ({
	config: { webUrl: "https://lounge.llmgateway.io" },
}));
jest.useFakeTimers();

const post = client.POST as jest.Mock<
	Promise<unknown>,
	[string, { body: { url: string; description: string } }]
>;

beforeEach(() => {
	jest.clearAllMocks();
	Settings.set({ loungeSafety: null });
	jest.mocked(client.GET).mockResolvedValue({
		data: {
			share: { title: "Shared notes", allowForking: false, messages: [] },
		},
	} as never);
	post.mockResolvedValue({ data: { success: true, reference: "R-1" } });
});

async function show() {
	await render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })}
		>
			<SharedConversations organizationId="workspace" onChat={jest.fn()} />
		</QueryClientProvider>,
	);
	return userEvent.setup();
}

async function report(user: ReturnType<typeof userEvent.setup>) {
	await user.press(
		await screen.findByRole("button", { name: "Report this conversation" }),
	);
	await user.press(screen.getByRole("radio", { name: "Hate or harassment" }));
	await user.press(screen.getByRole("button", { name: "Send report" }));
	await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
	return post.mock.calls[0][1].body.url;
}

test.each([
	[
		"https://lounge.llmgateway.io/share/public-share",
		"/public/chats/share/{shareId}",
	],
	[
		"https://lounge.llmgateway.io/org/other-team/chat/their-share",
		"/chats/org-share/{shareId}",
	],
])("reports the pasted link %s as it was opened", async (link, route) => {
	const user = await show();
	await user.type(screen.getByLabelText("Shared link"), link);
	await user.press(
		screen.getByRole("button", { name: "Open shared conversation" }),
	);
	expect(await report(user)).toBe(link);
	expect(client.GET).toHaveBeenCalledWith(route, expect.anything());
});

test("loads no image that the author of a public link picked", async () => {
	const web = "https://pictures.example.com/pier.png";
	const inline = "data:image/png;base64,iVBORw0KGgo=";
	jest.mocked(client.GET).mockResolvedValue({
		data: {
			share: {
				title: "Shared notes",
				allowForking: false,
				messages: [
					{
						id: "reply",
						role: "assistant",
						content: `![Pier](${web})`,
						reasoning: `![Thought][pier]\n\n[pier]: ${web}`,
						images: JSON.stringify([
							{ image_url: { url: web } },
							{ image_url: { url: inline } },
						]),
					},
				],
			},
		},
	} as never);
	const user = await show();
	await user.type(
		screen.getByLabelText("Shared link"),
		"https://lounge.llmgateway.io/share/public-share",
	);
	await user.press(
		screen.getByRole("button", { name: "Open shared conversation" }),
	);
	await user.press(
		await screen.findByRole("button", { name: "Show reasoning" }),
	);

	const markdown = jest
		.mocked(EnrichedMarkdownText)
		.mock.calls.map(([props]) => props.markdown);
	expect(markdown).toContain(`!\u200B[Pier](${web})`);
	expect(markdown).toContain(`!\u200B[Thought][pier]\n\n[pier]: ${web}`);
	expect(screen.getByLabelText("Image 2.png").props.source).toEqual({
		uri: inline,
	});
	expect(screen.queryByLabelText("Image 1.png")).toBeNull();
	expect(screen.getByRole("button", { name: "Open Image 1.png" })).toBeTruthy();
});

test("reports a workspace share with the address that opens it", async () => {
	const user = await show();
	await user.press(screen.getByRole("button", { name: /Team notes/ }));
	expect(await report(user)).toBe(
		"https://lounge.llmgateway.io/org/workspace/chat/team-share",
	);
});
