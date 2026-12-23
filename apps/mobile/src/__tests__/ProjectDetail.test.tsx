import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { client, queryClient } from "@/api/client";
import { ApiError } from "@/api/errors";
import { ensureGatewayKey } from "@/api/gateway-key";
import { toast } from "@/components/Toast";
import { pickKnowledgeFile } from "@/lib/knowledge-files";
import { ProjectDetail } from "@/screens/ProjectDetail";

const mockFiles: {
	id: string;
	name: string;
	status: string;
	error?: string;
}[] = [];
jest.mock("@/api/client", () => ({
	api: {
		useQuery: (_method: string, path: string) => ({
			data:
				path === "/chat-projects/{id}"
					? { project: { name: "Research" }, files: mockFiles }
					: path.endsWith("memories")
						? { memories: [] }
						: { chats: [] },
		}),
		useMutation: () => ({ mutate: jest.fn() }),
	},
	client: { GET: jest.fn(), POST: jest.fn(), DELETE: jest.fn() },
	queryClient: { invalidateQueries: jest.fn() },
}));
jest.mock("@/api/gateway-key", () => ({ ensureGatewayKey: jest.fn() }));
jest.mock("@/components/Toast", () => ({
	toast: jest.fn(),
	ToastHost: () => null,
}));
jest.mock("@/lib/knowledge-files", () => ({ pickKnowledgeFile: jest.fn() }));
jest.useFakeTimers();

const post = client.POST as jest.Mock;
const upload = (key: string) => [
	"/chat-projects/{id}/files",
	{
		params: { path: { id: "knowledge" } },
		body: {
			name: "notes.md",
			mimeType: "text/markdown",
			contentBase64: "dGV4dA==",
		},
		headers: { "x-llmgateway-key": key },
	},
];
const refused = new ApiError("The key was refused", 401);
const earlier = { id: "earlier", name: "notes.md", status: "error" };

beforeEach(() => {
	jest.clearAllMocks();
	mockFiles.length = 0;
	for (const request of [client.GET, client.POST, client.DELETE]) {
		(request as jest.Mock).mockReset();
	}
	jest.mocked(ensureGatewayKey).mockReset().mockResolvedValue("test-token");
	jest.mocked(pickKnowledgeFile).mockResolvedValue({
		name: "notes.md",
		mimeType: "text/markdown",
		base64: "dGV4dA==",
	});
});

async function showProject() {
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
				<ProjectDetail
					id="knowledge"
					billingProjectId="billing"
					onChat={jest.fn()}
					onNewChat={jest.fn()}
				/>
			</QueryClientProvider>
		</SafeAreaProvider>,
	);
}
async function addFile() {
	await showProject();
	await userEvent
		.setup()
		.press(screen.getByRole("button", { name: "Add knowledge file" }));
}

test("shows upload failures and refreshes indexed file state so an error row can be removed", async () => {
	post.mockRejectedValue(new Error("Could not index the file"));
	await addFile();
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Could not index the file",
	);
	await waitFor(() =>
		expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
			queryKey: ["get", "/chat-projects/{id}"],
		}),
	);
	expect(post.mock.calls).toEqual([upload("test-token")]);
	expect(client.DELETE).not.toHaveBeenCalled();
});

describe("when another device renewed the key on the way", () => {
	const listFiles = (files: typeof mockFiles) =>
		(client.GET as jest.Mock).mockResolvedValue({ data: { files } });
	beforeEach(() => {
		mockFiles.push(earlier);
		jest
			.mocked(ensureGatewayKey)
			.mockResolvedValueOnce("fixture-original")
			.mockResolvedValueOnce("fixture-renewed");
		post.mockRejectedValueOnce(refused);
	});

	test("removes the copy that failed and sends the file once more", async () => {
		listFiles([
			{ id: "other", name: "plan.md", status: "error" },
			{ id: "copy", name: "notes.md", status: "error" },
			earlier,
		]);
		await addFile();
		await waitFor(() =>
			expect(toast).toHaveBeenCalledWith("Added notes.md", "document"),
		);
		expect(post.mock.calls).toEqual([
			upload("fixture-original"),
			upload("fixture-renewed"),
		]);
		const remove = client.DELETE as jest.Mock;
		expect(remove.mock.calls).toEqual([
			[
				"/chat-projects/{id}/files/{fileId}",
				{ params: { path: { id: "knowledge", fileId: "copy" } } },
			],
		]);
		// A project holds 20 files, and the failed copy is one of them.
		expect(remove.mock.invocationCallOrder[0]).toBeLessThan(
			post.mock.invocationCallOrder[1],
		);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	test("does not add a file twice when the first copy may still be read", async () => {
		listFiles([
			{ id: "copy", name: "notes.md", status: "processing" },
			earlier,
		]);
		await addFile();
		expect(await screen.findByRole("alert")).toHaveTextContent(refused.message);
		expect(post).toHaveBeenCalledTimes(1);
		expect(client.DELETE).not.toHaveBeenCalled();
	});
});

test("a memory that could not be saved does not leave its error for the next one", async () => {
	post.mockRejectedValue(new Error("Offline"));
	await showProject();
	const user = userEvent.setup();
	await user.press(screen.getByRole("button", { name: "Add memory" }));
	await user.type(screen.getByLabelText("Memory"), "Metric units");
	await user.press(
		screen.getAllByRole("button", { name: "Add memory" }).at(-1)!,
	);
	expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
	await user.press(screen.getByRole("button", { name: "Cancel" }));
	await user.press(screen.getByRole("button", { name: "Add memory" }));
	expect(screen.queryByRole("alert")).toBeNull();
});

test("a memory stays open while it is being saved", async () => {
	post.mockReturnValue(new Promise(() => undefined));
	await showProject();
	const user = userEvent.setup();
	await user.press(screen.getByRole("button", { name: "Add memory" }));
	await user.type(screen.getByLabelText("Memory"), "Metric units");
	await user.press(
		screen.getAllByRole("button", { name: "Add memory" }).at(-1)!,
	);
	expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
});

test("explains a file that failed without words meant for developers", async () => {
	mockFiles.push(
		{
			...earlier,
			error:
				"Unauthorized: Invalid LLMGateway API token. Go to the LLMGateway 'API Keys' page to generate a new token.",
		},
		{
			id: "unpaid",
			name: "plan.md",
			status: "error",
			error: "Organization org has insufficient credits",
		},
	);
	await showProject();
	expect(screen.queryByText(/token|Organization/)).toBeNull();
	expect(
		screen.getByText("This workspace has no allowance left for this model."),
	).toBeOnTheScreen();
});
