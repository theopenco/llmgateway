import { useIsFocused } from "@react-navigation/native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, userEvent } from "@testing-library/react-native";
import { AppState } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { transcribeRecording } from "@/api/audio";
import { DictationSheet } from "@/components/DictationSheet";
import { createMicrophone } from "@/lib/microphone";

import { pcm16ChunksToWavBase64 } from "@llmgateway/shared/realtime-pcm";

jest.mock("@/lib/microphone", () => ({ createMicrophone: jest.fn() }));
jest.mock("@/api/audio", () => ({ transcribeRecording: jest.fn() }));
jest.mock("@/api/client", () => ({
	api: {
		useQuery: () => ({
			data: {
				favorites: [],
				models: [
					{
						id: "inactive-asr",
						status: "inactive",
						output: ["transcription"],
						mappings: [{ providerId: "provider", status: "active" }],
					},
					{
						id: "live-asr",
						name: "Live model",
						status: "active",
						output: ["transcription"],
						mappings: [
							{
								providerId: "provider",
								realtimeTranscription: true,
								status: "active",
							},
						],
					},
					{
						id: "asr",
						name: "Dictation model",
						status: "active",
						output: ["transcription"],
						mappings: [{ providerId: "provider", status: "active" }],
					},
				],
			},
		}),
		useMutation: () => ({ mutate: jest.fn() }),
	},
	queryClient: { invalidateQueries: jest.fn() },
}));

let audio: (data: string, level: number) => void;
const stop = jest.fn();
const onInsert = jest.fn();
const onClose = jest.fn();

beforeEach(() => {
	jest.useFakeTimers();
	jest.clearAllMocks();
	jest.mocked(useIsFocused).mockReturnValue(true);
	jest
		.spyOn(AppState, "addEventListener")
		.mockReturnValue({ remove: jest.fn() });
	stop.mockResolvedValue(undefined);
	jest.mocked(createMicrophone).mockReturnValue({
		start: async (callback) => {
			audio = callback;
		},
		stop,
	});
});

afterEach(() => {
	jest.restoreAllMocks();
	jest.clearAllTimers();
	jest.useRealTimers();
});

async function setup() {
	const view = await render(
		<SafeAreaProvider
			initialMetrics={{
				frame: { x: 0, y: 0, width: 400, height: 850 },
				insets: { top: 60, bottom: 30, left: 0, right: 0 },
			}}
		>
			<QueryClientProvider client={new QueryClient()}>
				<DictationSheet
					projectId="project"
					onInsert={onInsert}
					onClose={onClose}
				/>
			</QueryClientProvider>
		</SafeAreaProvider>,
	);
	return { ...view, user: userEvent.setup() };
}

test("sends the recording once, and adds what was said to the message", async () => {
	let finish: (text: string) => void = () => undefined;
	jest.mocked(transcribeRecording).mockReturnValue(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	const { user } = await setup();
	expect(screen.getByText("Listening…")).toBeOnTheScreen();
	await act(() => audio("AQACAA==", 0.7));
	await act(() => audio("AwAEAA==", 0.7));
	expect(transcribeRecording).not.toHaveBeenCalled();
	await user.press(screen.getByRole("button", { name: "Done" }));
	expect(stop).toHaveBeenCalledTimes(1);
	expect(screen.getByText("Turning speech into text…")).toBeOnTheScreen();
	expect(transcribeRecording).toHaveBeenCalledTimes(1);
	expect(transcribeRecording).toHaveBeenCalledWith(
		"project",
		"asr",
		pcm16ChunksToWavBase64(["AQACAA==", "AwAEAA=="], 16_000),
		expect.any(AbortSignal),
	);
	expect(onInsert).not.toHaveBeenCalled();
	await act(() => finish("Draft this message."));
	expect(onInsert).toHaveBeenCalledTimes(1);
	expect(onInsert).toHaveBeenCalledWith("Draft this message.");
	expect(onClose).toHaveBeenCalledTimes(1);
});

test("a slow upload is not cut off like a live session", async () => {
	let finish: (text: string) => void = () => undefined;
	jest.mocked(transcribeRecording).mockReturnValue(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	await act(() => jest.advanceTimersByTime(30_000));
	expect(screen.getByText("Turning speech into text…")).toBeOnTheScreen();
	await act(() => finish("It took a while."));
	expect(onInsert).toHaveBeenCalledWith("It took a while.");
});

test("cancelling discards dictation and releases the microphone", async () => {
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Cancel dictation" }));
	expect(stop).toHaveBeenCalledTimes(1);
	expect(transcribeRecording).not.toHaveBeenCalled();
	expect(onClose).toHaveBeenCalledTimes(1);
	expect(onInsert).not.toHaveBeenCalled();
});

test("cancelling stops an upload that is under way", async () => {
	jest.mocked(transcribeRecording).mockReturnValue(new Promise(() => {}));
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	const signal = jest.mocked(transcribeRecording).mock.calls[0][3];
	expect(signal.aborted).toBe(false);
	await user.press(screen.getByRole("button", { name: "Cancel dictation" }));
	expect(signal.aborted).toBe(true);
	expect(onInsert).not.toHaveBeenCalled();
});

test("a microphone failure offers retry without reopening or losing the draft", async () => {
	jest.mocked(createMicrophone).mockReturnValueOnce({
		start: async () => {
			throw new Error("The microphone could not start.");
		},
		stop,
	});
	const { user } = await setup();
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"The microphone could not start.",
	);
	await user.press(screen.getByRole("button", { name: "Start recording" }));
	expect(screen.getByText("Listening…")).toBeOnTheScreen();
	expect(createMicrophone).toHaveBeenCalledTimes(2);
	expect(onInsert).not.toHaveBeenCalled();
	expect(onClose).not.toHaveBeenCalled();
});

test("a refused recording says why and stays open", async () => {
	jest
		.mocked(transcribeRecording)
		.mockRejectedValue(
			new Error("This workspace has no allowance left for this model."),
		);
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"This workspace has no allowance left for this model.",
	);
	expect(
		screen.getByRole("button", { name: "Record again" }),
	).toBeOnTheScreen();
	expect(onInsert).not.toHaveBeenCalled();
	expect(onClose).not.toHaveBeenCalled();
});

test("a recording that could not be sent is kept and goes again", async () => {
	jest
		.mocked(transcribeRecording)
		.mockRejectedValueOnce(new Error("You are offline."))
		.mockRejectedValueOnce(new Error("Still offline."))
		.mockResolvedValueOnce("Draft this message.");
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"You are offline.",
	);
	await user.press(screen.getByRole("button", { name: "Try again" }));
	expect(await screen.findByRole("alert")).toHaveTextContent("Still offline.");
	expect(onClose).not.toHaveBeenCalled();
	await user.press(screen.getByRole("button", { name: "Try again" }));
	expect(onInsert).toHaveBeenCalledTimes(1);
	expect(onInsert).toHaveBeenCalledWith("Draft this message.");
	expect(onClose).toHaveBeenCalledTimes(1);
	expect(createMicrophone).toHaveBeenCalledTimes(1);
	const sent = jest
		.mocked(transcribeRecording)
		.mock.calls.map((call) => call[2]);
	expect(sent).toEqual(
		Array(3).fill(pcm16ChunksToWavBase64(["AQACAA=="], 16_000)),
	);
});

test("a recording whose words never came can go again", async () => {
	jest
		.mocked(transcribeRecording)
		.mockReturnValueOnce(new Promise(() => {}))
		.mockResolvedValueOnce("Better late.");
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	await act(() => jest.advanceTimersByTime(60_000));
	expect(await screen.findByRole("alert")).toBeOnTheScreen();
	await user.press(screen.getByRole("button", { name: "Try again" }));
	expect(onInsert).toHaveBeenCalledWith("Better late.");
});

test("a second try that never ends is stopped, and the recording stays", async () => {
	jest
		.mocked(transcribeRecording)
		.mockRejectedValueOnce(new Error("You are offline."))
		.mockReturnValueOnce(new Promise(() => {}))
		.mockResolvedValueOnce("Third time lucky.");
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	await user.press(await screen.findByRole("button", { name: "Try again" }));
	const signal = jest.mocked(transcribeRecording).mock.lastCall![3];
	await act(() => jest.advanceTimersByTime(60_000));
	expect(signal.aborted).toBe(true);
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"This took too long. Try again, or choose another model.",
	);
	await user.press(screen.getByRole("button", { name: "Try again" }));
	expect(onInsert).toHaveBeenCalledWith("Third time lucky.");
});

test("a second try without words leaves the recording there", async () => {
	jest
		.mocked(transcribeRecording)
		.mockRejectedValueOnce(new Error("You are offline."))
		.mockResolvedValueOnce("")
		.mockResolvedValueOnce("Heard this time.");
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	await user.press(await screen.findByRole("button", { name: "Try again" }));
	expect(await screen.findByText(/^No speech was detected/)).toBeOnTheScreen();
	expect(screen.queryByRole("alert")).toBeNull();
	expect(onClose).not.toHaveBeenCalled();
	await user.press(screen.getByRole("button", { name: "Try again" }));
	expect(onInsert).toHaveBeenCalledWith("Heard this time.");
});

test("a new recording takes the place of the one that could not be sent", async () => {
	jest
		.mocked(transcribeRecording)
		.mockRejectedValueOnce(new Error("You are offline."))
		.mockResolvedValueOnce("The second one.");
	const { user } = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	await user.press(await screen.findByRole("button", { name: "Record again" }));
	expect(screen.getByText("Listening…")).toBeOnTheScreen();
	expect(screen.queryByRole("alert")).toBeNull();
	await act(() => audio("AwAEAA==", 0.7));
	await user.press(screen.getByRole("button", { name: "Done" }));
	expect(jest.mocked(transcribeRecording).mock.lastCall?.[2]).toBe(
		pcm16ChunksToWavBase64(["AwAEAA=="], 16_000),
	);
	expect(onInsert).toHaveBeenCalledWith("The second one.");
});

test("cancelling stops a recording that is sent again", async () => {
	jest
		.mocked(transcribeRecording)
		.mockRejectedValueOnce(new Error("You are offline."))
		.mockReturnValueOnce(new Promise(() => {}));
	const view = await setup();
	await act(() => audio("AQACAA==", 0.7));
	await view.user.press(screen.getByRole("button", { name: "Done" }));
	await view.user.press(
		await screen.findByRole("button", { name: "Try again" }),
	);
	expect(screen.getByText("Turning speech into text…")).toBeOnTheScreen();
	const signal = jest.mocked(transcribeRecording).mock.lastCall![3];
	await view.user.press(
		screen.getByRole("button", { name: "Cancel dictation" }),
	);
	await view.unmount();
	expect(signal.aborted).toBe(true);
	expect(onInsert).not.toHaveBeenCalled();
	expect(onClose).toHaveBeenCalledTimes(1);
});

test("backgrounding dismisses dictation without adding text", async () => {
	await setup();
	const listener = jest.mocked(AppState.addEventListener).mock.calls[0][1];
	await act(() => listener("background"));
	expect(stop).toHaveBeenCalledTimes(1);
	expect(onClose).toHaveBeenCalledTimes(1);
	expect(onInsert).not.toHaveBeenCalled();
});
