/** What a transcript costs, where a case does not say. */
const HEARD = {
	...{ type: "tokens", total_tokens: 30, input_tokens: 20, output_tokens: 10 },
	input_token_details: { text_tokens: 5, audio_tokens: 15 },
};

/** xAI reports what an answer cost beside it, with the seconds it heard. */
const chargeOf = (state) => (response) =>
	state.isXai
		? { response, usage: { ...usage, billable_audio_seconds: 4.5 } }
		: { response: { ...response, usage } };
// What each provider of realtime sessions says by itself: on connecting, and to the events a gateway sends.
const usage = {
	...{ total_tokens: 1500, input_tokens: 1000, output_tokens: 500 },
	input_token_details: {
		...{ text_tokens: 300, audio_tokens: 700, cached_tokens: 130 },
		cached_tokens_details: { text_tokens: 30, audio_tokens: 100 },
	},
	output_token_details: { text_tokens: 123, audio_tokens: 377 },
};
const TRANSCRIPT = "input_audio_buffer.committed";
const COMPLETED = "conversation.item.input_audio_transcription.completed";

/** OpenAI, Azure and xAI speak the same protocol. */
export const openai = {
	greeting: [
		{
			...{ type: "session.created", event_id: "ev_s" },
			session: { type: "realtime", object: "realtime.session", id: "sess_1" },
		},
	],
	answer(event, say, state) {
		const charge = chargeOf(state);
		if (event.type === "session.update") {
			say({
				type: "session.updated",
				event_id: "ev_u",
				session: event.session,
			});
		}
		if (event.type === "conversation.item.create") {
			say({
				type: "conversation.item.added",
				event_id: "ev_i",
				item: event.item,
			});
		}
		if (event.type === "input_audio_buffer.clear") {
			say({ type: "input_audio_buffer.cleared", event_id: "ev_e" });
		}
		if (event.type === "input_audio_buffer.commit") {
			const item_id = `item_${(state.items = (state.items ?? 0) + 1)}`;
			say({ type: TRANSCRIPT, event_id: "ev_m", item_id });
			say({
				...{ type: COMPLETED, event_id: "ev_t", item_id, content_index: 0 },
				...{ transcript: "good morning", usage: state.item.heard ?? HEARD },
			});
		}
		if (event.type === "response.create") {
			const id = `resp_${(state.answers = (state.answers ?? 0) + 1)}`;
			const response = { object: "realtime.response", id };
			say({
				...{ type: "response.created", event_id: "ev_c" },
				response: { ...response, status: "in_progress" },
			});
			if (state.item.leavesOpen) {
				return;
			}
			for (const delta of ["Hel", "lo €"]) {
				say({ type: "response.output_text.delta", event_id: "ev_d", delta });
			}
			say({
				...{ type: "response.done", event_id: "ev_x" },
				...charge({ ...response, status: "completed", output: [] }),
			});
		}
		if (event.type === "response.cancel") {
			const response = {
				object: "realtime.response",
				id: `resp_${state.answers}`,
			};
			say({
				...{ type: "response.done", event_id: "ev_y" },
				...charge({ ...response, status: "cancelled", output: [] }),
			});
		}
	},
};

const counted = (heard, spoken) => ({
	...{
		promptTokenCount: heard,
		promptTokensDetails: [{ modality: "TEXT", tokenCount: heard }],
	},
	...{
		responseTokenCount: spoken,
		responseTokensDetails: [{ modality: "AUDIO", tokenCount: spoken }],
	},
	totalTokenCount: heard + spoken,
});

export const gemini = {
	greeting: [],
	answer(event, say, state) {
		if (event.setup) {
			say({ setupComplete: {} });
		}
		if (event.clientContent?.turnComplete || event.realtimeInput?.text) {
			say({
				serverContent: {
					modelTurn: {
						parts: [
							{
								inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" },
							},
						],
					},
				},
			});
			if (!state.item.leavesOpen) {
				say({ serverContent: { generationComplete: true } });
				say({
					serverContent: { turnComplete: true },
					usageMetadata: counted(1000, 2000),
				});
			}
		}
		if (event.toolResponse) {
			say({
				serverContent: { turnComplete: true },
				usageMetadata: counted(20, 30),
			});
		}
	},
};

export const live = {
	greeting: [],
	answer(event, say, state) {
		const seconds = state.item.seconds ?? 30;
		if (event.type === "session.start") {
			say({
				type: "session.started",
				session: { id: "live_1", ...event.session },
			});
		}
		if (event.type === "session.input_audio.append") {
			state.clock = (state.clock ?? 0) + seconds;
			say({ type: "session.output_audio.delta", audio: "AAAA" });
			say({ type: "session.usage.updated", usage: { seconds: state.clock } });
		}
		if (event.type === "session.close" && !state.item.leavesOpen) {
			say({
				type: "session.closed",
				usage: { seconds: (state.clock ?? 0) + 3 },
			});
		}
	},
};

export const elevenlabs = {
	greeting: [{ message_type: "session_started", session_id: "up-1" }],
	answer(event, say) {
		if (event.message_type !== "input_audio_chunk") {
			return;
		}
		if (event.commit) {
			say({ message_type: "committed_transcript", text: "good morning" });
		} else if (event.audio_base_64) {
			say({ message_type: "partial_transcript", text: "good" });
		}
	},
};

/** The provider that serves this address. */
export function speakerOf(url) {
	if (url.includes("BidiGenerateContent")) {
		return gemini;
	}
	if (url.includes("speech-to-text")) {
		return elevenlabs;
	}
	return url.includes("/live/") ? live : openai;
}
