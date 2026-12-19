import type { ModelDefinition } from "@/models.js";

/**
 * When callers omit `voice`, the gateway uses the first alias, "Sarah",
 * which maps to Talia. Using Voice Library voices via the ElevenLabs API
 * requires a paid plan. Callers can set `voice` to the raw ID of another
 * voice their API key can access. Callum uses ElevenLabs' Infinity "Callum -
 * Conversational and Warm": the replacement ID in ElevenLabs' retirement
 * table (fs2OqxduwXgp9foh2xjK) returns voice_not_found.
 */
export const ELEVENLABS_VOICE_IDS: Record<string, string> = {
	Sarah: "OZ0L6eISlOejga3XjDFt",
	Aria: "9BWtsMINqrJLrRacOk9x",
	Roger: "gOupLcAkjEnguROwi4oS",
	Laura: "WQP7cQUF5aAS6Axh5yaa",
	Charlie: "jSuBIjxMKhqIfb0wCK1F",
	George: "6WwXjDDEMyNmFG95zycZ",
	Callum: "wNrcUqZN35sbTl2vAQU2",
	River: "dvbL7qkNGZY1IqPGZAjM",
	Liam: "ktkP7Nsj67dw2zcplQYt",
	Charlotte: "XB0fDUnXU5powFXDhCwa",
	Alice: "BFd5oBc2DDna33pSi4Gf",
	Matilda: "QtY3JBOUKEB5xzrRfOKc",
	Will: "7QN34D2r3hCNwbOYIeK0",
	Jessica: "g7LVvkPWALzPxOQbF6OE",
	Eric: "l7kNoIfnJKPg7779LI2t",
	Chris: "AaOhDHYJ1XLZk74lXhdE",
	Brian: "8dEUmyPMdDdK91vboYih",
	Daniel: "fnYMz3F5gMEDGMWcH1ex",
	Lily: "22N9cF8z0o7y23njdyaY",
	Bill: "FrS6cKLB1wg4WYgPa9GW",
};

const ELEVENLABS_VOICES = Object.keys(ELEVENLABS_VOICE_IDS);

export const elevenlabsModels = [
	{
		id: "eleven-multilingual-v2",
		name: "Eleven Multilingual v2",
		description:
			"ElevenLabs' most lifelike text-to-speech model with rich emotional expression across 29 languages. Generates speech via the /v1/audio/speech endpoint.",
		family: "elevenlabs",
		output: ["audio"],
		releasedAt: new Date("2023-08-22"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "eleven_multilingual_v2",
				inputPrice: "0",
				outputPrice: "0",
				inputCharacterPrice: "110e-6",
				requestPrice: "0",
				contextSize: 10000,
				streaming: false,
				tools: false,
				jsonOutput: false,
				speechGenerations: true,
				supportedVoices: ELEVENLABS_VOICES,
			},
		],
	},
	{
		id: "eleven-v4",
		name: "Eleven v4",
		description:
			"ElevenLabs' most emotive text-to-speech model with audio tags for fine-grained control across 90+ languages. Generates speech via the /v1/audio/speech endpoint.",
		family: "elevenlabs",
		output: ["audio"],
		releasedAt: new Date("2026-09-28"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "eleven_v4",
				inputPrice: "0",
				outputPrice: "0",
				inputCharacterPrice: "80e-6",
				requestPrice: "0",
				contextSize: 100000,
				streaming: false,
				tools: false,
				jsonOutput: false,
				speechGenerations: true,
				supportedVoices: ELEVENLABS_VOICES,
			},
		],
	},
	{
		id: "eleven-v3",
		name: "Eleven v3",
		description:
			"ElevenLabs' most expressive, human-like text-to-speech model supporting 70+ languages. Generates speech via the /v1/audio/speech endpoint.",
		family: "elevenlabs",
		output: ["audio"],
		releasedAt: new Date("2025-06-05"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "eleven_v3",
				inputPrice: "0",
				outputPrice: "0",
				inputCharacterPrice: "110e-6",
				requestPrice: "0",
				contextSize: 5000,
				streaming: false,
				tools: false,
				jsonOutput: false,
				speechGenerations: true,
				supportedVoices: ELEVENLABS_VOICES,
			},
		],
	},
	{
		id: "eleven-flash-v2-5",
		name: "Eleven Flash v2.5",
		description:
			"Ultra-fast, low-latency ElevenLabs text-to-speech model optimized for real-time use across 32 languages. Generates speech via the /v1/audio/speech endpoint.",
		family: "elevenlabs",
		output: ["audio"],
		releasedAt: new Date("2024-12-03"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "eleven_flash_v2_5",
				inputPrice: "0",
				outputPrice: "0",
				inputCharacterPrice: "55e-6",
				requestPrice: "0",
				contextSize: 40000,
				streaming: false,
				tools: false,
				jsonOutput: false,
				speechGenerations: true,
				supportedVoices: ELEVENLABS_VOICES,
			},
		],
	},
	{
		id: "eleven-turbo-v2-5",
		name: "Eleven Turbo v2.5",
		description:
			"Fast, balanced ElevenLabs text-to-speech model with low latency across 32 languages. Generates speech via the /v1/audio/speech endpoint.",
		family: "elevenlabs",
		output: ["audio"],
		releasedAt: new Date("2024-07-18"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "eleven_turbo_v2_5",
				inputPrice: "0",
				outputPrice: "0",
				inputCharacterPrice: "55e-6",
				requestPrice: "0",
				contextSize: 40000,
				streaming: false,
				tools: false,
				jsonOutput: false,
				speechGenerations: true,
				supportedVoices: ELEVENLABS_VOICES,
			},
		],
	},
	{
		id: "eleven-v4-turbo",
		name: "Eleven v4 Turbo",
		description:
			"ElevenLabs' low-latency Eleven v4 text-to-speech model for real-time use, with v4 expressiveness across 90+ languages. Generates speech via the /v1/audio/speech endpoint.",
		family: "elevenlabs",
		output: ["audio"],
		releasedAt: new Date("2026-09-28"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "eleven_v4_turbo",
				inputPrice: "0",
				outputPrice: "0",
				inputCharacterPrice: "40e-6",
				requestPrice: "0",
				contextSize: 100000,
				streaming: false,
				tools: false,
				jsonOutput: false,
				speechGenerations: true,
				supportedVoices: ELEVENLABS_VOICES,
			},
		],
	},
	{
		id: "scribe-v3",
		name: "Scribe v3",
		description:
			"ElevenLabs' most accurate speech-to-text model for recorded audio, with word-level timestamps and speaker diarization across 90+ languages. Transcribes via the /v1/audio/transcriptions endpoint.",
		family: "elevenlabs",
		output: ["transcription"],
		releasedAt: new Date("2026-11-10"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "scribe_v3",
				inputPrice: "0",
				outputPrice: "0",
				inputAudioHourPrice: "0.20",
				requestPrice: "0",
				streaming: false,
				tools: false,
				jsonOutput: false,
				transcriptions: true,
			},
		],
	},
	{
		id: "scribe-v3-live",
		name: "Scribe v3 Live",
		description:
			"ElevenLabs' most accurate realtime speech-to-text model, with turn prediction across 90+ languages. Served through the gateway's OpenAI-compatible /v1/realtime transcription sessions, billed per hour of audio sent.",
		family: "elevenlabs",
		output: ["transcription"],
		releasedAt: new Date("2026-11-10"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "scribe_v3_live",
				inputPrice: "0",
				outputPrice: "0",
				inputAudioHourPrice: "0.22",
				requestPrice: "0",
				streaming: false,
				vision: false,
				audio: true,
				tools: false,
				jsonOutput: false,
				realtimeTranscription: true,
				realtimeTranscriptionTurnDetection: true,
				test: "skip",
			},
		],
	},
	{
		id: "scribe-v2",
		name: "Scribe v2",
		description:
			"ElevenLabs' speech-to-text model for batch transcription, subtitling and captioning, with word-level timestamps, speaker diarization and audio event tagging across 90+ languages. Transcribes via the /v1/audio/transcriptions endpoint.",
		family: "elevenlabs",
		output: ["transcription"],
		releasedAt: new Date("2026-01-09"),
		providers: [
			{
				providerId: "elevenlabs",
				externalId: "scribe_v2",
				inputPrice: "0",
				outputPrice: "0",
				inputAudioHourPrice: "0.20",
				requestPrice: "0",
				streaming: false,
				tools: false,
				jsonOutput: false,
				transcriptions: true,
			},
		],
	},
] as const satisfies ModelDefinition[];
