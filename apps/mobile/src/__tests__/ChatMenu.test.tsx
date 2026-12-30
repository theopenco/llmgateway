import {
	QueryClient,
	QueryClientProvider,
	useMutation,
} from "@tanstack/react-query";
import {
	act,
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Alert } from "react-native";

import { ChatMenu } from "@/components/chat/ChatMenu";
import { toast } from "@/components/Toast";

import type { ChatSession } from "@/hooks/use-chat-session";

const mockChange = jest.fn<Promise<unknown>, [unknown]>();
jest.mock("@/api/client", () => {
	const query = jest.requireActual<{
		useMutation: (options: object) => unknown;
	}>("@tanstack/react-query");
	return {
		api: {
			useMutation: (_method: string, _path: string, options: object) =>
				query.useMutation({ mutationFn: mockChange, ...options }),
		},
	};
});
jest.mock("@/api/chat-history", () => ({ refreshChatHistory: jest.fn() }));
jest.mock("@/components/Toast", () => ({ toast: jest.fn() }));

const onClosed = jest.fn();
function Menu() {
	const update = useMutation({ mutationFn: mockChange });
	const chat = {
		id: "chat",
		update,
		chat: { data: { chat: { title: "Trip", pinned: false } } },
		project: {},
		fork: {},
		messages: [],
	} as unknown as ChatSession;
	return (
		<ChatMenu
			chat={chat}
			onSettings={jest.fn()}
			onShare={jest.fn()}
			onClosed={onClosed}
		/>
	);
}
async function choose(action: string) {
	jest
		.spyOn(Alert, "alert")
		.mockImplementation((_title, _message, buttons) =>
			buttons?.at(-1)?.onPress?.(),
		);
	const view = await render(
		<QueryClientProvider client={new QueryClient()}>
			<Menu />
		</QueryClientProvider>,
	);
	const user = userEvent.setup();
	await user.press(
		screen.getByRole("button", { name: "Conversation options" }),
	);
	await user.press(screen.getByRole("menuitem", { name: action }));
	return view;
}
beforeEach(() => jest.clearAllMocks());

test.each([
	["Delete", "This conversation could not be deleted. Try again."],
	["Archive", "This conversation could not be archived. Try again."],
])(
	"%s says when it failed, and keeps the conversation open",
	async (action, note) => {
		mockChange.mockRejectedValue(new Error("Offline"));
		await choose(action);
		await waitFor(() =>
			expect(toast).toHaveBeenCalledWith(note, "warning", "error"),
		);
		expect(onClosed).not.toHaveBeenCalled();
	},
);

test.each(["Delete", "Archive"])(
	"%s closes the conversation",
	async (action) => {
		mockChange.mockResolvedValue({});
		await choose(action);
		await waitFor(() => expect(onClosed).toHaveBeenCalledTimes(1));
		expect(toast).not.toHaveBeenCalled();
	},
);

test("another change made before archiving settles does not keep it open", async () => {
	let settle = (_value: unknown) => {};
	mockChange
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					settle = resolve;
				}),
		)
		.mockResolvedValue({});
	await choose("Archive");
	const user = userEvent.setup();
	await user.press(
		screen.getByRole("button", { name: "Conversation options" }),
	);
	await user.press(screen.getByRole("menuitem", { name: "Pin" }));
	await act(async () => settle({}));
	await waitFor(() => expect(onClosed).toHaveBeenCalledTimes(1));
});

test("archiving leaves alone what the person has opened since", async () => {
	let settle = (_value: unknown) => {};
	mockChange.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				settle = resolve;
			}),
	);
	const view = await choose("Archive");
	await view.unmount();
	await act(async () => settle({}));
	expect(onClosed).not.toHaveBeenCalled();
});
