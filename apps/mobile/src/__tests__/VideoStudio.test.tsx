import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Settings } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { client } from "@/api/client";
import { ApiError } from "@/api/errors";
import { createVideo } from "@/api/videos";
import { pickAttachments } from "@/lib/chat-files";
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
	client: { GET: jest.fn(), PATCH: jest.fn(), POST: jest.fn() },
	queryClient: { invalidateQueries: jest.fn() },
}));
jest.mock("@/api/videos", () => ({ createVideo: jest.fn() }));
jest.mock("@/components/VideoResult", () => ({ VideoResult: () => null }));
jest.mock("@/lib/chat-files", () => ({ pickAttachments: jest.fn() }));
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
	const user = userEvent.setup();
	return {
		user,
		press: (name: string) => user.press(screen.getByRole("button", { name })),
	};
}
type User = ReturnType<typeof userEvent.setup>;

beforeEach(() => {
	jest.clearAllMocks();
	Settings.set({ "loungeModels.video": null });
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
	const { user, press } = await renderStudio();
	await press("Video model: Kling 4.5 Preview");
	expect(screen.queryByRole("button", { name: "Auto route" })).toBeNull();
	await press("Choose Video model");
	await user.type(screen.getByLabelText("Describe your video"), "A tree");
	await press("Create video");
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"History unavailable",
	);
	await user.type(screen.getByLabelText("Describe your video"), "A lake");
	expect(screen.getByRole("button", { name: "Create video" })).toBeDisabled();
	await press("Retry saving to history");
	await waitFor(() =>
		expect(screen.getByRole("button", { name: "Create video" })).toBeEnabled(),
	);
	expect(createVideo).toHaveBeenCalledTimes(1);
	expect(client.POST).toHaveBeenLastCalledWith("/playground/video-history", {
		body: expect.objectContaining({
			models: [expect.objectContaining({ jobId: "job" })],
		}),
	});
});

async function addFrame(user: User, frame: "First frame" | "Last frame") {
	jest.mocked(pickAttachments).mockResolvedValue([
		{
			id: "frame",
			name: "frame.jpg",
			mediaType: "image/jpeg",
			url: "data:image/jpeg;base64,YWJj",
		},
	]);
	await user.press(
		screen.getByRole("button", { name: "Add a frame or reference" }),
	);
	await user.press(
		screen.getByRole("menuitem", { name: frame + ": Choose file" }),
	);
}

test.each([
	["First frame", "image"],
	["Last frame", "last_frame"],
] as const)(
	"Kling submits the %s without a prompt and saves a history label",
	async (frame, field) => {
		jest.mocked(createVideo).mockResolvedValue({
			modelId: "kling-v4-5-preview",
			modelName: "Kling 4.5 Preview",
			jobId: "job",
			videoUrl: null,
		});
		const { user, press } = await renderStudio();
		const create = () => screen.getByRole("button", { name: "Create video" });
		expect(create()).toBeDisabled();
		await addFrame(user, frame);
		await waitFor(() => expect(create()).toBeEnabled());
		await press("Create video");
		await waitFor(() => expect(createVideo).toHaveBeenCalledTimes(1));
		expect(createVideo).toHaveBeenCalledWith("project", {
			model: "kling-v4-5-preview",
			size: "1920x1080",
			seconds: 5,
			audio: true,
			[field]: "data:image/jpeg;base64,YWJj",
		});
		await waitFor(() =>
			expect(client.POST).toHaveBeenCalledWith("/playground/video-history", {
				body: expect.objectContaining({ prompt: "Video from keyframes" }),
			}),
		);
	},
);

test("requires a prompt and first frame when comparing Kling with an older model", async () => {
	const { user, press } = await renderStudio();
	await addFrame(user, "Last frame");
	await press("Compare another model");
	await press("Choose Kling 3.0");
	expect(screen.getByRole("button", { name: "Create video" })).toBeDisabled();
	await user.type(screen.getByLabelText("Describe your video"), "Slow pan");
	await press("Create video");
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"A last frame needs a first frame.",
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
	const { user, press } = await renderStudio();
	await press("Compare another model");
	await press("Choose Luma Ray 3.2");
	expect(screen.getByText("Sound varies")).toBeOnTheScreen();
	await user.type(screen.getByLabelText("Describe your video"), "Slow pan");
	await press("Create video");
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

test("starts a second video when the first is done, and files it with the first", async () => {
	const job = (model: string) => ({
		modelId: model,
		modelName: model,
		jobId: `job-${model}`,
		videoUrl: null,
	});
	let filming = true;
	jest.mocked(createVideo).mockImplementation(async (_, { model }) => {
		if (model === "kling-v3-0" && filming) {
			throw new ApiError("Another video is still being made.", 429);
		}
		return job(model);
	});
	jest.mocked(client.GET).mockImplementation(async () => ({
		data: { status: filming ? "in_progress" : "completed" },
		response: new Response(),
	}));
	jest.mocked(client.POST).mockResolvedValue({
		data: { item: { id: "row" } },
		response: new Response(),
	});
	const { user, press } = await renderStudio();
	await press("Compare another model");
	await press("Choose Kling 3.0");
	await user.type(screen.getByLabelText("Describe your video"), "Slow pan");
	await press("Create video");
	await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(1));
	expect(client.POST).toHaveBeenCalledWith("/playground/video-history", {
		body: expect.objectContaining({
			models: [
				expect.objectContaining({ jobId: "job-kling-v4-5-preview" }),
				expect.objectContaining({ modelId: "kling-v3-0", jobId: null }),
			],
		}),
	});
	await act(() => jest.advanceTimersByTimeAsync(60_000));
	expect(createVideo).toHaveBeenCalledTimes(2);

	filming = false;
	await act(() => jest.advanceTimersByTimeAsync(10_000));
	expect(createVideo).toHaveBeenCalledTimes(3);
	expect(client.POST).toHaveBeenCalledTimes(1);
	expect(client.PATCH).toHaveBeenCalledWith("/playground/video-history/{id}", {
		params: { path: { id: "row" } },
		body: {
			models: [
				expect.objectContaining({ jobId: "job-kling-v4-5-preview" }),
				expect.objectContaining({
					modelName: "Kling 3.0",
					jobId: "job-kling-v3-0",
				}),
			],
		},
	});
});

test("lets the user edit a shot's script without creating a paid job", async () => {
	const { user, press } = await renderStudio();
	await press("Use the script of Rooftop signal");
	const prompt = () => screen.getByLabelText("Describe your video");
	expect(prompt().props.value).toContain("5s: Push in slowly");
	await user.clear(prompt());
	await user.type(prompt(), "Red scarf");
	expect(prompt().props.value).toBe("Red scarf");
	expect(createVideo).not.toHaveBeenCalled();
});
