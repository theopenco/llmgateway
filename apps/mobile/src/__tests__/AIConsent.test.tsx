import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Alert, Settings, Text } from "react-native";

import { api, client } from "@/api/client";
import { ApiError } from "@/api/errors";
import { AIConsentGate } from "@/components/AIConsent";
import { withdrawAISharing } from "@/lib/ai-consent";

jest.mock("@/api/client", () => ({
	...jest.requireActual("@/api/errors"),
	api: { useQuery: jest.fn() },
	client: { DELETE: jest.fn() },
}));
jest.mock("@/auth/session", () => ({ clearSession: jest.fn() }));
jest.useFakeTimers();

const onDecline = jest.fn();
const onExpired = jest.fn();
let session: { data?: unknown; error?: unknown; isPending?: boolean };
const member = (id: string) => ({ data: { user: { id } } });

beforeEach(() => {
	jest.clearAllMocks();
	Settings.set({ loungeAIConsent: null });
	session = member("one");
	(api.useQuery as jest.Mock).mockImplementation(
		(_method: string, path: string) =>
			path === "/user/me"
				? session
				: {
						data: {
							providers: [{ id: "openai", name: "OpenAI" }],
							organizations: [],
						},
					},
	);
});

function gate() {
	return (
		<QueryClientProvider client={new QueryClient()}>
			<AIConsentGate onDecline={onDecline} onExpired={onExpired}>
				<Text>The app</Text>
			</AIConsentGate>
		</QueryClientProvider>
	);
}

test("names what is shared and with whom, and opens the app only after agreement", async () => {
	await render(gate());
	expect(screen.queryByText("The app")).not.toBeOnTheScreen();
	expect(screen.getByText("What is sent")).toBeOnTheScreen();
	expect(screen.getByText("Who receives it")).toBeOnTheScreen();
	const user = userEvent.setup();
	await user.press(
		screen.getByRole("button", { name: "See every AI provider" }),
	);
	expect(screen.getByText("OpenAI")).toBeOnTheScreen();
	await user.press(screen.getByRole("button", { name: "Close" }));
	await user.press(screen.getByRole("button", { name: "Allow and continue" }));
	expect(screen.getByText("The app")).toBeOnTheScreen();
});

test("refusing keeps the app closed", async () => {
	await render(gate());
	await userEvent
		.setup()
		.press(screen.getByRole("button", { name: "Not now, sign out" }));
	expect(onDecline).toHaveBeenCalledTimes(1);
	expect(screen.queryByText("The app")).not.toBeOnTheScreen();
});

test("someone who refuses can still delete the account", async () => {
	await render(gate());
	const user = userEvent.setup();
	await user.press(screen.getByRole("button", { name: "Delete account" }));
	await user.press(screen.getByRole("button", { name: "Keep my account" }));
	expect(screen.getByText("What is sent")).toBeOnTheScreen();
	await user.press(screen.getByRole("button", { name: "Delete account" }));
	await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
	const ask = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
	await user.press(
		screen.getByRole("button", { name: "Permanently delete account" }),
	);
	await act(async () => ask.mock.lastCall?.[2]?.at(-1)?.onPress?.());
	expect(client.DELETE).toHaveBeenCalledWith("/user/me", {});
	expect(onExpired).toHaveBeenCalledTimes(1);
});

test("withdrawing closes the app again and another account is asked for itself", async () => {
	await render(gate());
	const user = userEvent.setup();
	await user.press(screen.getByRole("button", { name: "Allow and continue" }));
	await act(() => withdrawAISharing());
	expect(screen.queryByText("The app")).not.toBeOnTheScreen();
	await user.press(screen.getByRole("button", { name: "Allow and continue" }));
	session = member("two");
	await screen.rerender(gate());
	expect(screen.queryByText("The app")).not.toBeOnTheScreen();
});

test("an expired session returns to sign-in, other failures can be retried", async () => {
	session = { error: new Error("Offline") };
	await render(gate());
	expect(screen.getByRole("alert")).toHaveTextContent("Offline");
	expect(onExpired).not.toHaveBeenCalled();
	session = { error: new ApiError("Unauthorized", 401) };
	await screen.rerender(gate());
	await waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1));
	expect(screen.queryByText("The app")).not.toBeOnTheScreen();
});
