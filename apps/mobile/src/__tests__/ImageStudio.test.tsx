import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { client } from "@/api/client";
import { generateImages } from "@/api/images";
import { ImageStudio } from "@/screens/ImageStudio";

jest.mock("@/api/client", () => ({
	api: {
		useQuery: () => ({ data: { items: [] } }),
		useMutation: () => ({ mutate: jest.fn() }),
	},
	client: { POST: jest.fn() },
	queryClient: { invalidateQueries: jest.fn() },
}));
jest.mock("@/api/images", () => ({
	...jest.requireActual("@/api/images"),
	generateImages: jest.fn(),
}));
jest.mock("@/api/gateway", () => ({ gatewayClient: jest.fn() }));
jest.mock("@/components/ImageOptions", () => ({
	ImageOptionChips: () => null,
}));
jest.mock("@/lib/chat-files", () => ({ pickAttachments: jest.fn() }));
jest.mock("@/lib/export-image", () => ({
	exportImage: jest.fn(),
	isSvg: ({ mediaType }: { mediaType: string }) =>
		mediaType === "image/svg+xml",
}));
jest.useFakeTimers();

beforeEach(() => jest.clearAllMocks());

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
				<ImageStudio organizationId="organization" projectId="project" />
			</QueryClientProvider>
		</SafeAreaProvider>,
	);
}

test("keeps generated images when history fails and retries saving without regenerating", async () => {
	jest.mocked(generateImages).mockResolvedValue({
		modelId: "auto",
		modelName: "Auto",
		images: [{ base64: "fixture", mediaType: "image/png" }],
	});
	jest
		.mocked(client.POST)
		.mockRejectedValueOnce(new Error("History unavailable"))
		.mockResolvedValueOnce({ data: undefined, response: new Response() });
	await renderStudio();
	const user = userEvent.setup();
	await user.type(screen.getByLabelText("Describe your picture"), "A tree");
	await user.press(screen.getByRole("button", { name: "Create picture" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"History unavailable",
	);
	expect(screen.getByLabelText("Picture 1.1")).toBeOnTheScreen();
	expect(screen.getByRole("button", { name: "Create picture" })).toBeDisabled();
	await user.press(
		screen.getByRole("button", { name: "Retry saving to history" }),
	);
	await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(2));
	await user.type(
		screen.getByLabelText("Describe your picture"),
		"Another tree",
	);
	expect(screen.getByRole("button", { name: "Create picture" })).toBeEnabled();
	expect(generateImages).toHaveBeenCalledTimes(1);
	expect(client.POST).toHaveBeenCalledTimes(2);
});

test("shows SVG results as vectors without offering them as references", async () => {
	jest.mocked(generateImages).mockResolvedValue({
		modelId: "gpt-image-2.6-flare",
		modelName: "gpt-image-2.6-flare",
		images: [{ base64: "PHN2Zz48L3N2Zz4=", mediaType: "image/svg+xml" }],
	});
	jest
		.mocked(client.POST)
		.mockResolvedValue({ data: undefined, response: new Response() });
	await renderStudio();
	const user = userEvent.setup();
	await user.type(screen.getByLabelText("Describe your picture"), "A cactus");
	await user.press(screen.getByRole("button", { name: "Create picture" }));
	expect(await screen.findByLabelText("Picture 1.1, SVG")).toBeOnTheScreen();
	expect(
		screen.queryByRole("button", { name: "Edit this picture" }),
	).not.toBeOnTheScreen();
	expect(
		screen.queryByRole("button", { name: "Save to Photos" }),
	).not.toBeOnTheScreen();
	expect(
		screen.getByRole("button", { name: "Open picture 1.1" }),
	).toBeOnTheScreen();
});

test("preserves successful comparison images when another model fails", async () => {
	jest
		.mocked(generateImages)
		.mockResolvedValueOnce({
			modelId: "auto",
			modelName: "Auto",
			images: [{ base64: "fixture", mediaType: "image/png" }],
		})
		.mockRejectedValueOnce(new Error("Model unavailable"));
	jest
		.mocked(client.POST)
		.mockResolvedValue({ data: undefined, response: new Response() });
	await renderStudio();
	const user = userEvent.setup();
	await user.press(
		screen.getByRole("button", { name: "Compare another model" }),
	);
	await user.press(screen.getByRole("button", { name: "Auto route" }));
	await user.type(screen.getByLabelText("Describe your picture"), "A tree");
	await user.press(screen.getByRole("button", { name: "Create picture" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Model unavailable",
	);
	expect(screen.getByLabelText("Picture 1.1")).toBeOnTheScreen();
	await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(1));
});
