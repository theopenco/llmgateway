import { transcribeRecording } from "@/api/audio";
import { createMicrophone } from "@/lib/microphone";

import { pcm16ChunksToWavBase64 } from "@llmgateway/shared/realtime-pcm";

import type {
	RealtimeSocket,
	SessionDependencies,
} from "@/lib/transcription-session";

/** Speech models listen at this rate, and it keeps the upload small. */
const sampleRate = 16_000;

/** How long the words of a recording may take to arrive, in milliseconds. */
export const transcriptionPatience = 60_000;

/**
 * Answers a transcription session the way a live one does, but sends each turn
 * as one recording. Recordings work in every workspace, live sessions do not.
 */
export function recordedTurns(projectId: string): SessionDependencies & {
	/** Sends the last recording once more, when it could not be turned into text. */
	resend: (model: string, signal: AbortSignal) => Promise<string>;
} {
	let model = "";
	let recording: string[] = [];
	const transcribe = (selection: string, signal: AbortSignal) =>
		transcribeRecording(
			projectId,
			selection,
			pcm16ChunksToWavBase64(recording, sampleRate),
			signal,
		);
	return {
		resend: transcribe,
		patience: transcriptionPatience,
		microphone: () => createMicrophone(sampleRate),
		mint: async (selection) => {
			model = selection;
			return { secret: "", url: "", model };
		},
		connect: () => {
			const abort = new AbortController();
			let turns = 0;
			let audio: string[] = [];
			const answer = (type: string, fields: Record<string, unknown> = {}) =>
				socket.onmessage?.({ data: JSON.stringify({ type, ...fields }) });
			const finishTurn = async (item_id: string) => {
				const event = "conversation.item.input_audio_transcription";
				try {
					const transcript = await transcribe(model, abort.signal);
					answer(`${event}.completed`, { item_id, transcript });
				} catch (error) {
					const message = error instanceof Error ? error.message : undefined;
					answer(`${event}.failed`, { item_id, error: { message } });
				}
			};
			const socket: RealtimeSocket = {
				readyState: 1,
				onopen: null,
				onmessage: null,
				onerror: null,
				onclose: null,
				send: (data) => {
					const event = JSON.parse(data) as { type: string; audio?: string };
					if (event.type === "session.update") {
						answer("session.updated");
					} else if (event.audio) {
						audio.push(event.audio);
					} else if (event.type === "input_audio_buffer.commit") {
						const id = String(++turns);
						answer("input_audio_buffer.committed", { item_id: id });
						recording = audio;
						audio = [];
						void finishTurn(id);
					}
				},
				close: () => abort.abort(),
			};
			void Promise.resolve().then(() => {
				socket.onopen?.();
				answer("session.created");
			});
			return socket;
		},
	};
}
