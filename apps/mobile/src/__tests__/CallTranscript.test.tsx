import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Settings } from "react-native";

import { client } from "@/api/client";
import { CallTranscript } from "@/components/studio/CallTranscript";

import type { SavedCall } from "@/lib/call-transcript";

jest.mock("@/api/client", () => ({
	api: { useQuery: () => ({ data: undefined }) },
	client: { POST: jest.fn() },
}));
jest.mock("@/components/AudioResult", () => ({ LocalAudio: () => null }));
jest.useFakeTimers();

const post = client.POST as jest.Mock<
	Promise<unknown>,
	[string, { body: { description: string } }]
>;
const transcript: SavedCall["transcript"] = [
	{ role: "user", text: "Hello", status: "final", timestamp: 1000 },
	{ role: "assistant", text: "First answer", status: "final", timestamp: 2000 },
	{
		role: "assistant",
		text: "Second answer",
		status: "final",
		timestamp: 3000,
	},
];

beforeEach(() => {
	jest.clearAllMocks();
	Settings.set({ loungeSafety: null });
	post.mockResolvedValue({ data: { success: true, reference: "R-1" } });
});

const client_ = new QueryClient({
	defaultOptions: { mutations: { retry: false } },
});
const view = (call: string | undefined, live = false) => (
	<QueryClientProvider client={client_}>
		<CallTranscript
			transcript={transcript}
			live={live}
			callId={call}
			model="A voice model"
		/>
	</QueryClientProvider>
);

async function reportFirst() {
	const user = userEvent.setup();
	await user.press(screen.getAllByRole("button", { name: "Report reply" })[0]);
	await user.press(
		screen.getByRole("radio", { name: "Violence or self-harm" }),
	);
	await user.press(screen.getByRole("button", { name: "Send report" }));
	await waitFor(() =>
		expect(screen.queryByText("First answer")).not.toBeOnTheScreen(),
	);
}

test("reports one spoken reply, hides it, and leaves the rest", async () => {
	const { rerender } = await render(view("call-one"));
	expect(screen.getAllByRole("button", { name: "Report reply" })).toHaveLength(
		2,
	);
	await reportFirst();
	const { description } = post.mock.calls[0][1].body;
	expect(description).toContain("AI reply reported");
	expect(description).toContain("Subject: A voice model");
	expect(description).toContain("call-one");
	expect(description).toContain("First answer");
	expect(
		screen.getByText("You reported and hid this reply."),
	).toBeOnTheScreen();
	expect(screen.getByText("Second answer")).toBeOnTheScreen();
	await rerender(view("call-two"));
	expect(screen.getByText("First answer")).toBeOnTheScreen();
});

test("a reply reported before the call saved stays hidden after", async () => {
	const { rerender } = await render(view(undefined));
	await reportFirst();
	await rerender(view("call-one"));
	expect(screen.queryByText("First answer")).not.toBeOnTheScreen();
	expect(screen.getByText("Second answer")).toBeOnTheScreen();
});

test("offers nothing to report while the call is live", async () => {
	await render(view(undefined, true));
	expect(
		screen.queryByRole("button", { name: "Report reply" }),
	).not.toBeOnTheScreen();
});
