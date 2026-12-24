import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";

import { client } from "@/api/client";
import { History } from "@/screens/History";

jest.mock("@/api/client", () => ({
	api: {
		useMutation: () => ({ mutate: jest.fn() }),
		useQuery: () => ({ data: undefined }),
	},
	client: { GET: jest.fn() },
	queryClient: { invalidateQueries: jest.fn() },
}));
jest.useFakeTimers();

const chat = {
	id: "chat",
	title: "A saved conversation",
	model: "auto",
	status: "active",
	messageCount: 2,
	pinned: false,
	updatedAt: new Date().toISOString(),
};
beforeEach(() => jest.clearAllMocks());

async function show() {
	await render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<History organizationId="workspace" onChat={jest.fn()} />
		</QueryClientProvider>,
	);
	return userEvent.setup();
}

test("searches message text on the server and scopes archived results", async () => {
	(client.GET as jest.Mock).mockResolvedValue({
		data: { chats: [chat], total: 1 },
	});
	const user = await show();
	await user.type(screen.getByLabelText("Search conversations"), "sunflowers");
	await waitFor(() =>
		expect(client.GET).toHaveBeenCalledWith(
			"/chats/search",
			expect.objectContaining({
				params: {
					query: {
						organizationId: "workspace",
						status: "active",
						q: "sunflowers",
						limit: 50,
						offset: 0,
					},
				},
			}),
		),
	);
	expect(await screen.findByText("A saved conversation")).toBeOnTheScreen();
	await user.press(screen.getByRole("radio", { name: "Archived" }));
	await waitFor(() =>
		expect(client.GET).toHaveBeenLastCalledWith(
			"/chats/search",
			expect.objectContaining({
				params: {
					query: {
						organizationId: "workspace",
						status: "archived",
						q: "sunflowers",
						limit: 50,
						offset: 0,
					},
				},
			}),
		),
	);
});

test("loads the next page without replacing earlier conversations", async () => {
	(client.GET as jest.Mock)
		.mockResolvedValueOnce({
			data: { chats: [{ ...chat, title: "First page" }], total: 2 },
		})
		.mockResolvedValueOnce({
			data: { chats: [{ ...chat, id: "next", title: "Next page" }], total: 2 },
		});
	await show();
	await fireEvent(await screen.findByText("First page"), "endReached");
	await waitFor(() => expect(screen.getByText("Next page")).toBeOnTheScreen());
	expect(screen.getByText("First page")).toBeOnTheScreen();
	expect(client.GET).toHaveBeenLastCalledWith(
		"/chats/search",
		expect.objectContaining({
			params: {
				query: {
					organizationId: "workspace",
					status: "active",
					q: "",
					limit: 50,
					offset: 1,
				},
			},
		}),
	);
});
