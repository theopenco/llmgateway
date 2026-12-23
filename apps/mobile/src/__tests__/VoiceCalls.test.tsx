import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Alert, AppState } from "react-native";
import * as Keychain from "react-native-keychain";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { client } from "@/api/client";
import { mintVoiceSession } from "@/api/realtime";
import { VoiceCallsProvider } from "@/components/VoiceCallsProvider";
import { createMicrophone } from "@/lib/microphone";
import { NativeRealtimePlayback } from "@/lib/realtime-playback";
import { connectRealtime } from "@/lib/realtime-socket";
import { VoiceCalls } from "@/screens/VoiceCalls";

import type { RealtimeSocket } from "@/lib/transcription-session";

let mockQueries: QueryClient | undefined;
jest.mock("@react-native-clipboard/clipboard", () => ({
	setString: jest.fn(),
}));
jest.mock("@/api/client", () => ({
	api: {
		useQuery: (_method: string, path: string) => ({
			data:
				path === "/internal/models"
					? {
							models: [
								{
									id: "voice",
									name: "Voice model",
									status: "active",
									mappings: [
										{
											providerId: "openai",
											realtime: true,
											status: "active",
											supportedVoices: ["alloy"],
										},
									],
								},
								{
									id: "asr",
									name: "Live ASR",
									status: "active",
									mappings: [
										{
											providerId: "openai",
											realtimeTranscription: true,
											status: "active",
											inputAudioPrice: "0.000003",
										},
									],
								},
								{
									id: "scribe",
									name: "Scribe",
									status: "active",
									mappings: [
										{
											providerId: "openai",
											realtimeTranscription: true,
											status: "active",
											inputAudioHourPrice: "0.6",
										},
									],
								},
								{
									id: "gpt-4o-mini-transcribe",
									name: "GPT-4o mini Transcribe",
									status: "active",
									mappings: [
										{
											providerId: "openai",
											realtimeTranscription: true,
											status: "active",
											inputAudioPrice: "0.000003",
										},
									],
								},
							],
						}
					: { items: [], favorites: [] },
		}),
		useMutation: () => ({ mutate: jest.fn() }),
	},
	client: { POST: jest.fn(), PATCH: jest.fn() },
	queryClient: {
		setQueryData: (key: unknown[], value: unknown) =>
			mockQueries?.setQueryData(key, value),
	},
}));
jest.mock("@/api/realtime", () => ({
	...jest.requireActual("@/api/realtime"),
	mintVoiceSession: jest.fn(async () => ({
		model: "openai/voice",
		secret: "ephemeral",
		url: "ws://localhost/realtime",
	})),
}));
jest.mock("@/api/gateway", () => ({ gatewayClient: jest.fn() }));
jest.mock("@/lib/microphone", () => ({ createMicrophone: jest.fn() }));
jest.mock("@/lib/realtime-playback", () => ({
	NativeRealtimePlayback: jest.fn(),
}));
jest.mock("@/lib/realtime-socket", () => ({ connectRealtime: jest.fn() }));
jest.mock("@/components/AudioResult", () => ({ AudioResult: () => null }));

const socket: RealtimeSocket = {
	readyState: 1,
	onopen: null,
	onmessage: null,
	onerror: null,
	onclose: null,
	send: jest.fn(),
	close: jest.fn(),
};
const microphone = {
	start: jest.fn().mockResolvedValue(undefined),
	stop: jest.fn().mockResolvedValue(undefined),
};
const playback = {
	resume: jest.fn().mockResolvedValue(undefined),
	close: jest.fn().mockResolvedValue(undefined),
	enqueue: jest.fn(),
	flush: jest.fn(() => []),
	getLevel: () => 0,
	isPlaying: false,
};
beforeEach(() => {
	jest.clearAllMocks();
	jest.useFakeTimers();
	jest.mocked(createMicrophone).mockReturnValue(microphone);
	jest
		.mocked(NativeRealtimePlayback)
		.mockReturnValue(playback as unknown as NativeRealtimePlayback);
	jest.mocked(connectRealtime).mockReturnValue(socket);
	jest
		.spyOn(AppState, "addEventListener")
		.mockReturnValue({ remove: jest.fn() });
});
afterEach(() => {
	jest.restoreAllMocks();
	jest.useRealTimers();
});

function tree(queries: QueryClient, visible = true) {
	mockQueries = queries;
	return (
		<SafeAreaProvider
			initialMetrics={{
				frame: { x: 0, y: 0, width: 400, height: 850 },
				insets: { top: 60, bottom: 30, left: 0, right: 0 },
			}}
		>
			<QueryClientProvider client={queries}>
				<VoiceCallsProvider organizationId="organization" projectId="project">
					{visible && <VoiceCalls organizationId="organization" />}
				</VoiceCallsProvider>
			</QueryClientProvider>
		</SafeAreaProvider>
	);
}
async function start() {
	const user = userEvent.setup();
	await waitFor(() =>
		expect(
			screen.getByRole("button", { name: "Start voice call" }),
		).toBeEnabled(),
	);
	await user.press(screen.getByRole("button", { name: "Start voice call" }));
	await act(() => {
		socket.onopen?.();
		socket.onmessage?.({ data: JSON.stringify({ type: "session.created" }) });
		socket.onmessage?.({ data: JSON.stringify({ type: "session.updated" }) });
		socket.onmessage?.({
			data: JSON.stringify({
				type: "conversation.item.input_audio_transcription.completed",
				item_id: "user",
				transcript: "Save this conversation",
			}),
		});
	});
	expect(await screen.findByRole("button", { name: "End call" })).toBeEnabled();
	return user;
}

test("keeps failed saves across navigation and retries without making another call", async () => {
	const queries = new QueryClient({
		defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
	});
	jest
		.mocked(client.POST)
		.mockRejectedValueOnce(new Error("History unavailable"));
	const view = await render(tree(queries));
	const user = await start();
	await view.rerender(tree(queries, false));
	await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(1));
	await view.rerender(tree(queries));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"History unavailable",
	);
	expect(screen.getByText("Save this conversation")).toBeOnTheScreen();
	expect(screen.getByRole("button", { name: "New call" })).toBeDisabled();
	jest.mocked(client.POST).mockResolvedValueOnce({
		data: { item: { id: "saved" } },
		response: new Response(),
	} as Awaited<ReturnType<typeof client.POST>>);
	await user.press(screen.getByRole("button", { name: "Retry saving call" }));
	await waitFor(() =>
		expect(
			queries.getQueryData(["pending-voice-call", "organization"]),
		).toBeNull(),
	);
	expect(microphone.start).toHaveBeenCalledTimes(1);
	expect(microphone.stop).toHaveBeenCalledTimes(1);
	expect(client.POST).toHaveBeenCalledTimes(2);
	await view.unmount();
	queries.clear();
});

test("a call that can never be saved can be let go", async () => {
	const queries = new QueryClient({
		defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
	});
	jest.mocked(client.POST).mockRejectedValue(new Error("Call not found"));
	const ask = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
	const view = await render(tree(queries));
	const user = await start();
	await user.press(screen.getByRole("button", { name: "End call" }));
	await user.press(await screen.findByRole("button", { name: "Discard call" }));
	expect(screen.getByRole("button", { name: "New call" })).toBeDisabled();
	await act(async () => ask.mock.lastCall?.[2]?.at(-1)?.onPress?.());
	expect(
		queries.getQueryData(["pending-voice-call", "organization"]),
	).toBeNull();
	expect(screen.queryByText("Save this conversation")).toBeNull();
	expect(
		screen.getByRole("button", { name: "Start voice call" }),
	).toBeEnabled();
	jest.mocked(client.POST).mockReset();
	await view.unmount();
	queries.clear();
});

test("starts calls with the chosen transcription model", async () => {
	const queries = new QueryClient();
	const view = await render(tree(queries));
	const user = userEvent.setup();
	await user.press(
		await screen.findByRole("button", {
			name: "Transcription: GPT-4o mini Transcribe",
		}),
	);
	await user.press(screen.getByRole("menuitem", { name: "Scribe" }));
	await waitFor(() =>
		expect(Keychain.setGenericPassword).toHaveBeenCalledWith(
			"model",
			"openai/scribe",
			expect.objectContaining({
				service: "io.llmgateway.lounge.call-transcription-model",
			}),
		),
	);
	expect(
		await screen.findByRole("button", {
			name: "Transcription: Scribe",
		}),
	).toBeOnTheScreen();
	await user.press(screen.getByRole("button", { name: "Start voice call" }));
	await waitFor(() => expect(mintVoiceSession).toHaveBeenCalledTimes(1));
	expect(jest.mocked(mintVoiceSession).mock.calls[0][1]).toMatchObject({
		model: "openai/voice",
		transcriptionModel: "openai/scribe",
	});
	await view.unmount();
	queries.clear();
});

test("waits for the saved transcription model before calling", async () => {
	let resolve: (value: false) => void = () => undefined;
	jest.mocked(Keychain.getGenericPassword).mockImplementationOnce(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	const queries = new QueryClient();
	const view = await render(tree(queries));
	expect(
		screen.getByRole("button", { name: "Start voice call" }),
	).toBeDisabled();
	await act(() => resolve(false));
	await waitFor(() =>
		expect(
			screen.getByRole("button", { name: "Start voice call" }),
		).toBeEnabled(),
	);
	await view.unmount();
	queries.clear();
});

test("blocks calls until a failed transcription choice loads", async () => {
	jest
		.mocked(Keychain.getGenericPassword)
		.mockRejectedValueOnce(new Error("Keychain locked"));
	const queries = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const view = await render(tree(queries));
	const user = userEvent.setup();
	expect(await screen.findByText("Keychain locked")).toBeOnTheScreen();
	expect(
		screen.getByRole("button", { name: "Start voice call" }),
	).toBeDisabled();
	await user.press(screen.getByRole("button", { name: "Try again" }));
	await waitFor(() =>
		expect(
			screen.getByRole("button", { name: "Start voice call" }),
		).toBeEnabled(),
	);
	await view.unmount();
	queries.clear();
});

test("restores the saved transcription model", async () => {
	jest.mocked(Keychain.getGenericPassword).mockResolvedValueOnce({
		username: "model",
		password: "openai/scribe",
		service: "io.llmgateway.lounge.call-transcription-model",
		storage: "keychain",
	} as unknown as Awaited<ReturnType<typeof Keychain.getGenericPassword>>);
	const queries = new QueryClient();
	const view = await render(tree(queries));
	expect(
		await screen.findByRole("button", {
			name: "Transcription: Scribe",
		}),
	).toBeOnTheScreen();
	await view.unmount();
	queries.clear();
});

test("backgrounding ends a live call and saves its transcript", async () => {
	const queries = new QueryClient();
	jest.mocked(client.POST).mockResolvedValueOnce({
		data: { item: { id: "saved" } },
		response: new Response(),
	} as Awaited<ReturnType<typeof client.POST>>);
	const view = await render(tree(queries));
	await start();
	await act(() =>
		jest.mocked(AppState.addEventListener).mock.calls[0][1]("background"),
	);
	await waitFor(() => expect(client.POST).toHaveBeenCalledTimes(1));
	expect(playback.close).toHaveBeenCalledTimes(1);
	expect(socket.onmessage).toBeNull();
	await view.unmount();
	queries.clear();
});
