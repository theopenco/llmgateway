import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import {
	act,
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Alert } from "react-native";
import { useVideoPlayer } from "react-native-video";

import { api } from "@/api/client";
import { VideoResult } from "@/components/VideoResult";

import type { UseQueryOptions } from "@tanstack/react-query";
import type { VideoPlayer } from "react-native-video";

jest.mock("@/api/client", () => ({ api: { useQuery: jest.fn() } }));
jest.mock("@/lib/export-file", () => ({ exportRemoteFile: jest.fn() }));
jest.mock("react-native-video", () => ({
	useVideoPlayer: jest.fn(),
	useEvent: jest.fn(),
	VideoView: () => null,
}));

const mockQuery = {
	data: {
		status: "completed",
		progress: 100,
		content: [{ url: "https://example.com/video.mp4" }],
	},
	isPending: false,
	isFetching: false,
	refetch: jest.fn(),
};
const query = api.useQuery as jest.Mock<unknown, unknown[]>;
interface VideoJob {
	status:
		"queued" | "in_progress" | "completed" | "failed" | "canceled" | "expired";
	progress: number;
	content?: { url: string }[];
	error?: { message: string } | null;
}
function poll(fetchJob: () => Promise<VideoJob>) {
	query.mockImplementation(function useVideoQuery(...args: unknown[]) {
		return useQuery({
			...(args[3] as UseQueryOptions<VideoJob>),
			queryKey: ["video", "job"],
			queryFn: fetchJob,
		});
	});
}
const player = {
	status: "readyToPlay",
	duration: 4,
	pause: jest.fn(),
	play: jest.fn(),
	seekTo: jest.fn(),
};

beforeEach(() => {
	jest.useFakeTimers();
	jest.clearAllMocks();
	query.mockReturnValue(mockQuery);
	jest.mocked(useVideoPlayer).mockReturnValue(player as unknown as VideoPlayer);
	mockQuery.refetch.mockResolvedValue({ data: mockQuery.data });
});

afterEach(() => {
	jest.clearAllTimers();
	jest.useRealTimers();
});

async function setup() {
	await render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { mutations: { retry: false } } })
			}
		>
			<VideoResult
				result={{
					modelId: "video",
					modelName: "Video model",
					jobId: "job",
					videoUrl: null,
				}}
				prompt="A tree"
				onHidden={jest.fn()}
			/>
		</QueryClientProvider>,
	);
	return userEvent.setup();
}
async function refresh(user: ReturnType<typeof userEvent.setup>) {
	await user.press(screen.getByRole("button", { name: "Video options" }));
	await user.press(screen.getByRole("menuitem", { name: "Refresh" }));
}

test("refresh retries failed playback even when the content URL is unchanged", async () => {
	const user = await setup();
	player.play.mockImplementationOnce(() => {
		throw new Error("Playback failed");
	});
	await user.press(screen.getByRole("button", { name: "Play video" }));
	expect(screen.getByRole("alert")).toHaveTextContent("Playback failed");
	expect(screen.queryByRole("button", { name: "Play video" })).toBeNull();
	await refresh(user);
	await waitFor(() =>
		expect(screen.getByRole("button", { name: "Play video" })).toBeEnabled(),
	);
	expect(mockQuery.refetch).toHaveBeenCalledWith({ throwOnError: true });
	await user.press(screen.getByRole("button", { name: "Play video" }));
	expect(player.play).toHaveBeenCalledTimes(2);
});

test("reports refresh failures and keeps the existing playback available", async () => {
	const user = await setup();
	mockQuery.refetch.mockRejectedValueOnce(new Error("Connection unavailable"));
	await refresh(user);
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Connection unavailable",
	);
	expect(screen.getByRole("button", { name: "Play video" })).toBeEnabled();
});

test("polls completed jobs until playback is ready without a manual refresh", async () => {
	const fetchJob = jest
		.fn<Promise<VideoJob>, []>()
		.mockResolvedValueOnce({ status: "queued", progress: 0 })
		.mockResolvedValueOnce({ status: "completed", progress: 100 })
		.mockResolvedValue({
			status: "completed",
			progress: 100,
			content: [{ url: "https://example.com/ready.mp4" }],
		});
	poll(fetchJob);
	await setup();
	await waitFor(() =>
		expect(screen.getByText("Waiting for a turn")).toBeOnTheScreen(),
	);
	await act(() => jest.advanceTimersByTimeAsync(3000));
	await waitFor(() =>
		expect(screen.getByText("Preparing playback")).toBeOnTheScreen(),
	);
	expect(screen.queryByRole("button", { name: "Play video" })).toBeNull();
	await act(() => jest.advanceTimersByTimeAsync(3000));
	await waitFor(() =>
		expect(screen.getByRole("button", { name: "Play video" })).toBeEnabled(),
	);
	expect(screen.queryByText("Preparing playback")).toBeNull();
	await act(() => jest.advanceTimersByTimeAsync(9000));
	expect(fetchJob).toHaveBeenCalledTimes(3);
});

test("stops waiting for an unavailable playback link and allows refresh recovery", async () => {
	const fetchJob = jest.fn<Promise<VideoJob>, []>().mockResolvedValue({
		status: "completed",
		progress: 100,
	});
	poll(fetchJob);
	const user = await setup();
	await waitFor(() =>
		expect(screen.getByText("Preparing playback")).toBeOnTheScreen(),
	);
	await act(() => jest.advanceTimersByTimeAsync(63_000));
	await waitFor(() =>
		expect(screen.getByRole("alert")).toHaveTextContent(
			"The playback link is not available. Refresh the video to try again.",
		),
	);
	expect(screen.queryByText("Preparing playback")).toBeNull();
	const attempts = fetchJob.mock.calls.length;
	await act(() => jest.advanceTimersByTimeAsync(9000));
	expect(fetchJob).toHaveBeenCalledTimes(attempts);
	fetchJob
		.mockResolvedValueOnce({ status: "completed", progress: 100 })
		.mockResolvedValue({
			status: "completed",
			progress: 100,
			content: [{ url: "https://example.com/recovered.mp4" }],
		});
	await user.press(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() =>
		expect(screen.getByText("Preparing playback")).toBeOnTheScreen(),
	);
	await act(() => jest.advanceTimersByTimeAsync(3000));
	await waitFor(() =>
		expect(screen.getByRole("button", { name: "Play video" })).toBeEnabled(),
	);
	expect(screen.queryByRole("alert")).toBeNull();
});

test.each<[string, VideoJob]>([
	["Failed", { status: "failed", progress: 100 }],
	["Cancelled", { status: "canceled", progress: 100 }],
	["Expired", { status: "expired", progress: 100 }],
	[
		"Video unavailable",
		{
			status: "completed",
			progress: 100,
			error: { message: "Video unavailable" },
		},
	],
	[
		"This workspace has no allowance left for this model.",
		{
			status: "failed",
			progress: 100,
			error: { message: "Organization org has insufficient credits" },
		},
	],
])("does not keep polling a job that ended: %s", async (text, job) => {
	const fetchJob = jest.fn<Promise<VideoJob>, []>().mockResolvedValue(job);
	poll(fetchJob);
	await setup();
	await waitFor(() => expect(screen.getByText(text)).toBeOnTheScreen());
	expect(screen.queryByText("Preparing playback")).toBeNull();
	await act(() => jest.advanceTimersByTimeAsync(9000));
	expect(fetchJob).toHaveBeenCalledTimes(1);
});

test("confirms the additional price before finishing a Kling draft in its project", async () => {
	const finish = jest.fn();
	const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
	query.mockReturnValue({
		...mockQuery,
		data: {
			...mockQuery.data,
			model: "kling-v4-5-preview",
			draft: { projectId: "project", seconds: 10, estimatedCostUsd: 2.2386 },
		},
	});
	const result = {
		modelId: "atlascloud/kling-v4-5-preview",
		modelName: "Kling 4.5 Preview",
		jobId: "draft",
		videoUrl: null,
	};
	try {
		const user = userEvent.setup();
		const root = await render(
			<QueryClientProvider client={new QueryClient()}>
				<VideoResult
					result={result}
					prompt="A tree"
					projectId="other"
					onFinishDraft={finish}
					onHidden={jest.fn()}
				/>
			</QueryClientProvider>,
		);
		expect(screen.queryByText("Finish draft at 1080p")).toBeNull();
		await root.rerender(
			<QueryClientProvider client={new QueryClient()}>
				<VideoResult
					result={result}
					prompt="A tree"
					projectId="project"
					onFinishDraft={finish}
					onHidden={jest.fn()}
				/>
			</QueryClientProvider>,
		);
		await user.press(
			screen.getByRole("button", { name: "Finish draft at 1080p" }),
		);
		expect(finish).not.toHaveBeenCalled();
		expect(alert.mock.calls[0][1]).toContain("$2.24");
		alert.mock.calls[0][2]?.[1].onPress?.();
		expect(finish).toHaveBeenCalledWith("draft");
	} finally {
		alert.mockRestore();
	}
});
