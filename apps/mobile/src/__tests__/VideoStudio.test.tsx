import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { client } from "@/api/client";
import { createVideo } from "@/api/videos";
import { pickFile } from "@/lib/files";
import { VideoStudio } from "@/screens/VideoStudio";

jest.mock("@/api/client", () => ({
	api: {
		useQuery: () => ({
			data: {
				items: [],
				favorites: [],
				models: [
					...[
						["kling-v4-5-preview", "Kling 4.5 Preview"],
						["kling-v3-0", "Kling 3.0"],
						["luma-ray-3-2", "Luma Ray 3.2"],
					].map(([id, name]) => ({
						id,
						name,
						status: "active",
						output: ["video"],
						mappings: [
							{
								modelId: id,
								providerId: "atlascloud",
								status: "active",
								region: null,
								deactivatedAt: null,
								supportedVideoSizes: ["1920x1080"],
								supportedVideoDurationsSeconds: [5],
								supportsVideoAudio: id !== "luma-ray-3-2",
								supportsVideoWithoutAudio: id !== "kling-v4-5-preview",
							},
						],
					})),
					{
						id: "video-model",
						name: "Video model",
						status: "active",
						output: ["video"],
						mappings: [
							{
								modelId: "video-model",
								providerId: "provider",
								region: null,
								status: "active",
								deactivatedAt: null,
								supportedVideoSizes: ["1280x720"],
								supportedVideoDurationsSeconds: [8],
							},
						],
					},
				],
			},
		}),
		useMutation: () => ({ mutate: jest.fn() }),
	},
	client: { POST: jest.fn() },
	queryClient: { invalidateQueries: jest.fn() },
}));
jest.mock("@/api/videos", () => ({ createVideo: jest.fn() }));
jest.mock("@/components/VideoResult", () => ({ VideoResult: () => null }));
jest.mock("@/lib/files", () => ({ pickFile: jest.fn() }));
jest.useFakeTimers();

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
				<VideoStudio organizationId="organization" projectId="project" />
			</QueryClientProvider>
		</SafeAreaProvider>,
	);
	return userEvent.setup();
}

beforeEach(() => {
	jest.clearAllMocks();
});

test("retries saving a queued job without starting another billable generation", async () => {
	jest.mocked(createVideo).mockResolvedValue({
		modelId: "video-model",
		modelName: "Video model",
		jobId: "job",
		videoUrl: null,
	});
	jest
		.mocked(client.POST)
		.mockRejectedValueOnce(new Error("History unavailable"))
		.mockResolvedValueOnce({ data: undefined, response: new Response() });
	const user = await renderStudio();
	await user.press(
		screen.getByRole("button", { name: "Video model 1: Choose" }),
	);
	expect(screen.queryByRole("button", { name: "Auto route" })).toBeNull();
	await user.press(screen.getByRole("button", { name: "Choose Video model" }));
	await user.type(screen.getByLabelText("Video prompt"), "A tree");
	await user.press(screen.getByRole("button", { name: "Generate video" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"History unavailable",
	);
	expect(screen.getByRole("button", { name: "Generate video" })).toBeDisabled();
	await user.press(
		screen.getByRole("button", { name: "Retry saving video jobs" }),
	);
	await waitFor(() =>
		expect(
			screen.getByRole("button", { name: "Generate video" }),
		).toBeEnabled(),
	);
	expect(createVideo).toHaveBeenCalledTimes(1);
	expect(client.POST).toHaveBeenLastCalledWith("/playground/video-history", {
		body: expect.objectContaining({
			models: [expect.objectContaining({ jobId: "job" })],
		}),
	});
});

async function chooseKlingFrames() {
	const user = await renderStudio();
	const press = (name: string) =>
		user.press(screen.getByRole("button", { name }));
	await press("Video model 1: Choose");
	await press("Choose Kling 4.5 Preview");
	await press("Video inputs: none");
	await press("frames");
	jest.mocked(pickFile).mockResolvedValue({
		name: "frame.jpg",
		mimeType: "image/jpeg",
		base64: "YWJj",
	});
	return { user, press };
}

test.each(["start", "end"] as const)(
	"Kling submits the %s frame without a prompt and saves a history label",
	async (target) => {
		jest.mocked(createVideo).mockResolvedValue({
			modelId: "kling-v4-5-preview",
			modelName: "Kling 4.5 Preview",
			jobId: "job",
			videoUrl: null,
		});
		const { press } = await chooseKlingFrames();
		const generate = screen.getByRole("button", { name: "Generate video" });
		expect(generate).toBeDisabled();
		await press("Choose " + target + " frame");
		await waitFor(() => expect(generate).toBeEnabled());
		await press("Generate video");
		await waitFor(() => expect(createVideo).toHaveBeenCalledTimes(1));
		expect(createVideo).toHaveBeenCalledWith("project", {
			model: "kling-v4-5-preview",
			size: "1920x1080",
			seconds: 5,
			audio: true,
			[target === "start" ? "image" : "last_frame"]:
				"data:image/jpeg;base64,YWJj",
		});
		await waitFor(() =>
			expect(client.POST).toHaveBeenCalledWith("/playground/video-history", {
				body: expect.objectContaining({ prompt: "Video from keyframes" }),
			}),
		);
	},
);

test("requires a prompt and start frame when comparing Kling with an older model", async () => {
	const { user, press } = await chooseKlingFrames();
	await press("Choose end frame");
	await press("Compare another video model");
	await press("Video model 2: Choose");
	await press("Choose Kling 3.0");
	expect(screen.getByRole("button", { name: "Generate video" })).toBeDisabled();
	await user.type(screen.getByLabelText("Video prompt"), "Slow pan");
	await press("Generate video");
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Choose a starting frame.",
	);
	expect(createVideo).not.toHaveBeenCalled();
});

test("compares audio-only Kling with silent Luma at 1080p for five seconds", async () => {
	jest.mocked(createVideo).mockImplementation(async (_, { model }) => ({
		modelId: model,
		modelName: model,
		jobId: "job",
		videoUrl: null,
	}));
	const user = await renderStudio();
	const press = (name: string) =>
		user.press(screen.getByRole("button", { name }));
	await press("Video model 1: Choose");
	await press("Choose Kling 4.5 Preview");
	await press("Compare another video model");
	await press("Video model 2: Choose");
	await press("Choose Luma Ray 3.2");
	expect(screen.getByText("Audio varies by model")).toBeTruthy();
	await user.type(screen.getByLabelText("Video prompt"), "Slow pan");
	await press("Generate video");
	await waitFor(() => expect(createVideo).toHaveBeenCalledTimes(2));
	for (const [model, audio] of [
		["kling-v4-5-preview", true],
		["luma-ray-3-2", false],
	] as const) {
		expect(createVideo).toHaveBeenCalledWith("project", {
			model,
			audio,
			prompt: "Slow pan",
			size: "1920x1080",
			seconds: 5,
		});
	}
});

test("lets the user edit an anime starter without creating a paid job", async () => {
	const user = await renderStudio();
	const press = (name: string) =>
		user.press(screen.getByRole("button", { name }));
	await press("Video model 1: Choose");
	await press("Choose Kling 4.5 Preview");
	await press("Anime shot: Custom");
	await press("Rooftop signal");
	expect(screen.getByLabelText("Video prompt").props.value).toContain(
		"5s: Push in slowly",
	);
	await user.clear(screen.getByLabelText("Video prompt"));
	await user.type(screen.getByLabelText("Video prompt"), "Red scarf");
	expect(screen.getByLabelText("Video prompt").props.value).toBe("Red scarf");
	expect(createVideo).not.toHaveBeenCalled();
});
