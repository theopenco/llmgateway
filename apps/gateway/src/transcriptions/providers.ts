export interface TranscriptionOptions {
	language?: string;
	diarize: boolean;
	fillerWords: boolean;
	keyterms: string[];
	url?: string;
	file?: File;
}

/** Token counts for providers that bill transcription per token. */
export interface TranscriptionTokenUsage {
	audioInputTokens: number;
	textInputTokens: number;
	outputTokens: number;
}

const UPSTREAM_PATHS: Partial<Record<string, string>> = {
	xai: "/v1/stt",
	elevenlabs: "/v1/speech-to-text",
	"google-ai-studio": "/v1beta/interactions",
	groq: "/v1/audio/transcriptions",
	deepinfra: "/audio/transcriptions",
	"prime-intellect": "/v1/audio/transcriptions",
	alibaba: "/api/v1/services/aigc/multimodal-generation/generation",
	mistral: "/v1/audio/transcriptions",
};

// Base URLs for providers whose shared default host serves a different API.
// Alibaba's catalogue host is OpenAI-compatible mode; Qwen-Audio-ASR lives on
// the native DashScope API (Singapore, like the speech path).
const TRANSCRIPTION_BASE_URL_DEFAULTS: Partial<Record<string, string>> = {
	alibaba: "https://dashscope-intl.aliyuncs.com",
};

export function getTranscriptionDefaultBaseUrl(
	providerId: string,
): string | undefined {
	return TRANSCRIPTION_BASE_URL_DEFAULTS[providerId];
}

// Providers serving Whisper behind OpenAI's /audio/transcriptions contract.
const WHISPER_PROVIDERS = new Set(["groq", "deepinfra", "prime-intellect"]);

// DeepInfra and Prime Intellect require an uploaded `file`; Groq also fetches
// a `url` itself.
const WHISPER_URL_PROVIDERS = new Set(["groq"]);

// Instant-hotword weight for keyterms on Qwen-Audio-ASR (1-5; 5 is strongest
// short of the capped "super hotword" weight 50).
const DASHSCOPE_HOTWORD_WEIGHT = 5;

// Gemini meters input audio at 25 tokens per second.
const GEMINI_AUDIO_TOKENS_PER_SECOND = 25;

const GEMINI_AUDIO_MIME_TYPES = new Set([
	"audio/wav",
	"audio/mp3",
	"audio/aiff",
	"audio/aac",
	"audio/ogg",
	"audio/flac",
	"audio/mpeg",
	"audio/m4a",
	"audio/opus",
	"audio/webm",
]);

const GEMINI_MIME_ALIASES: Record<string, string> = {
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/vnd.wave": "audio/wav",
	"audio/x-aiff": "audio/aiff",
	"audio/x-flac": "audio/flac",
	"audio/x-m4a": "audio/m4a",
	"audio/mp4": "audio/m4a",
	"video/webm": "audio/webm",
	"video/ogg": "audio/ogg",
};

const GEMINI_EXTENSION_MIME_TYPES: Record<string, string> = {
	wav: "audio/wav",
	mp3: "audio/mp3",
	aif: "audio/aiff",
	aiff: "audio/aiff",
	aac: "audio/aac",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	flac: "audio/flac",
	mpeg: "audio/mpeg",
	mpga: "audio/mpeg",
	m4a: "audio/m4a",
	mp4: "audio/m4a",
	opus: "audio/opus",
	webm: "audio/webm",
};

export function getTranscriptionUpstreamPath(providerId: string): string {
	const path = UPSTREAM_PATHS[providerId];
	if (!path) {
		throw new Error(`Unsupported transcription provider: ${providerId}`);
	}
	return path;
}

/**
 * Request fields a provider cannot serve at the mapping's catalogue price.
 * ElevenLabs bills keyterm prompting as a per-hour surcharge the catalogue
 * does not model, so keyterms are refused instead of under-billed. Whisper
 * has no diarization, filler-word or keyterm controls.
 */
export function getUnsupportedTranscriptionParam(
	providerId: string,
	options: TranscriptionOptions,
): string | null {
	if (providerId === "elevenlabs" && options.keyterms.length > 0) {
		return "keyterm";
	}
	// Qwen-Audio-ASR and Voxtral have no filler-word control.
	if (
		(providerId === "alibaba" || providerId === "mistral") &&
		options.fillerWords
	) {
		return "filler_words";
	}
	if (WHISPER_PROVIDERS.has(providerId)) {
		if (options.diarize) {
			return "diarize";
		}
		if (options.fillerWords) {
			return "filler_words";
		}
		if (options.keyterms.length > 0) {
			return "keyterm";
		}
		if (options.url && !WHISPER_URL_PROVIDERS.has(providerId)) {
			return "url";
		}
	}
	return null;
}

/**
 * Provider auth and content headers on top of getProviderHeaders. Gemini
 * takes its key as a header here so it never appears in the upstream URL.
 */
export function getTranscriptionHeaders(
	providerId: string,
	token: string,
): Record<string, string> {
	if (providerId === "google-ai-studio") {
		return { "x-goog-api-key": token, "Content-Type": "application/json" };
	}
	if (providerId === "alibaba") {
		return { "Content-Type": "application/json", "X-DashScope-SSE": "disable" };
	}
	return {};
}

/**
 * The Gemini audio MIME type for an upload or URL, from its declared type or
 * else its file extension. Undefined when neither names a supported format.
 */
export function getGeminiAudioMimeType(
	declaredType: string | undefined,
	name: string | undefined,
): string | undefined {
	const type = declaredType?.split(";")[0]?.trim().toLowerCase();
	if (type) {
		const mapped = GEMINI_MIME_ALIASES[type] ?? type;
		if (GEMINI_AUDIO_MIME_TYPES.has(mapped)) {
			return mapped;
		}
	}
	const path = name?.split(/[?#]/)[0] ?? "";
	const dot = path.lastIndexOf(".");
	if (dot === -1) {
		return undefined;
	}
	return GEMINI_EXTENSION_MIME_TYPES[path.slice(dot + 1).toLowerCase()];
}

async function buildGeminiTranscriptionBody(
	upstreamModel: string,
	options: TranscriptionOptions,
): Promise<string> {
	const { language, diarize, keyterms, url, file } = options;
	const audio: Record<string, unknown> = { type: "audio" };
	if (file) {
		audio.data = Buffer.from(await file.arrayBuffer()).toString("base64");
		const mimeType = getGeminiAudioMimeType(file.type, file.name);
		if (mimeType) {
			audio.mime_type = mimeType;
		}
	} else if (url) {
		audio.uri = url;
		const mimeType = getGeminiAudioMimeType(undefined, url);
		if (mimeType) {
			audio.mime_type = mimeType;
		}
	}
	// Verbatim mode: Smart mode would apply spoken editing commands to the
	// transcript and cannot return timestamps or speakers.
	const transcriptionConfig: Record<string, unknown> = {
		mode: {
			type: "verbatim",
			timestamp_granularities: ["word"],
			...(diarize ? { diarization_mode: "speaker" } : {}),
		},
	};
	if (language) {
		transcriptionConfig.language_codes = [language];
	}
	if (keyterms.length > 0) {
		transcriptionConfig.custom_vocabulary = keyterms;
	}
	return JSON.stringify({
		model: upstreamModel,
		input: [audio],
		generation_config: { transcription_config: transcriptionConfig },
		store: false,
	});
}

/**
 * DashScope multimodal-generation request for Qwen-Audio-ASR. The audio goes
 * in as its URL or a base64 data URI; `parameters.format` is required, so it
 * falls back to `wav` when neither the type nor the name names a format
 * (DashScope still decodes a mismatched container). Keyterms become instant
 * hotwords and the language a `language_hints` entry.
 */
async function buildDashScopeTranscriptionBody(
	upstreamModel: string,
	options: TranscriptionOptions,
): Promise<string> {
	const { language, diarize, keyterms, url, file } = options;
	const mimeType = file
		? getGeminiAudioMimeType(file.type, file.name)
		: getGeminiAudioMimeType(undefined, url);
	const subtype = mimeType?.split("/")[1];
	const format = subtype === "mpeg" ? "mp3" : (subtype ?? "wav");
	let data = url ?? "";
	if (file) {
		const dataMimeType =
			mimeType === "audio/mp3" ? "audio/mpeg" : (mimeType ?? "audio/wav");
		data = `data:${dataMimeType};base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}`;
	}
	const parameters: Record<string, unknown> = { format };
	if (language) {
		parameters.language_hints = [language];
	}
	if (diarize) {
		parameters[
			upstreamModel === "qwen-audio-4-asr"
				? "diarization_enabled"
				: "speaker_diarization_enabled"
		] = true;
	}
	if (keyterms.length > 0) {
		parameters.vocabulary = Object.fromEntries(
			keyterms.map((term) => [term, DASHSCOPE_HOTWORD_WEIGHT]),
		);
	}
	return JSON.stringify({
		model: upstreamModel,
		input: {
			messages: [
				{
					role: "user",
					content: [{ type: "input_audio", input_audio: { data } }],
				},
			],
		},
		parameters,
	});
}

export async function buildTranscriptionBody(
	providerId: string,
	upstreamModel: string,
	options: TranscriptionOptions,
): Promise<FormData | string> {
	if (providerId === "google-ai-studio") {
		return await buildGeminiTranscriptionBody(upstreamModel, options);
	}
	if (providerId === "alibaba") {
		return await buildDashScopeTranscriptionBody(upstreamModel, options);
	}
	return buildTranscriptionForm(providerId, upstreamModel, options);
}

export function buildTranscriptionForm(
	providerId: string,
	upstreamModel: string,
	options: TranscriptionOptions,
): FormData {
	const form = new FormData();
	const { language, diarize, fillerWords, keyterms, url, file } = options;
	if (providerId === "elevenlabs") {
		form.append("model_id", upstreamModel);
		if (language) {
			form.append("language_code", language);
		}
		if (diarize) {
			form.append("diarize", "true");
		}
		// Scribe keeps filler words by default; the gateway's default drops them.
		if (!fillerWords) {
			form.append("no_verbatim", "true");
		}
		if (url) {
			form.append("source_url", url);
		} else if (file) {
			form.append("file", file, file.name || "audio");
		}
		return form;
	}

	if (providerId === "mistral") {
		form.append("model", upstreamModel);
		if (language) {
			form.append("language", language);
		}
		// Voxtral requires segment timestamps with diarization and rejects word
		// granularity.
		if (diarize) {
			form.append("diarize", "true");
			form.append("timestamp_granularities", "segment");
		}
		for (const term of keyterms) {
			form.append("context_bias", term);
		}
		if (url) {
			form.append("file_url", url);
		} else if (file) {
			form.append("file", file, file.name || "audio");
		}
		return form;
	}

	if (WHISPER_PROVIDERS.has(providerId)) {
		form.append("model", upstreamModel);
		// verbose_json carries the duration billing needs plus word timestamps.
		form.append("response_format", "verbose_json");
		form.append("timestamp_granularities[]", "word");
		if (language) {
			form.append("language", language);
		}
		if (url) {
			form.append("url", url);
		} else if (file) {
			form.append("file", file, file.name || "audio");
		}
		return form;
	}

	// Option fields must precede the file in the multipart body — the upstream
	// xAI /v1/stt endpoint ignores fields sent after `file` on streamed uploads.
	// Without `model` xAI serves its current default, so pin the mapping's.
	form.append("model", upstreamModel);
	if (language) {
		form.append("format", "true");
		form.append("language", language);
	}
	if (diarize) {
		form.append("diarize", "true");
	}
	if (fillerWords) {
		form.append("filler_words", "true");
	}
	for (const term of keyterms) {
		form.append("keyterm", term);
	}
	if (url) {
		form.append("url", url);
	} else if (file) {
		form.append("file", file, file.name || "audio");
	}
	return form;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.filter(isRecord) : [];
}

function geminiTranscriptParts(body: Record<string, unknown>) {
	return records(body.steps)
		.filter((step) => step.type === undefined || step.type === "model_output")
		.flatMap((step) => records(step.content))
		.filter(
			(part): part is Record<string, unknown> & { text: string } =>
				part.type === "text" && typeof part.text === "string",
		);
}

export function hasTranscriptOutput(
	providerId: string,
	body: Record<string, unknown>,
): boolean {
	if (providerId === "google-ai-studio") {
		return geminiTranscriptParts(body).length > 0;
	}
	if (providerId === "alibaba") {
		const output = isRecord(body.output) ? body.output : body;
		return typeof output.text === "string";
	}
	return (
		typeof body.text === "string" ||
		(providerId === "xai" &&
			Array.isArray(body.channels) &&
			body.channels.length > 0 &&
			body.channels.every((channel) => typeof channel?.text === "string"))
	);
}

/** Parse a protobuf duration string such as "1.250s" into seconds. */
function parseDurationSeconds(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
	return match ? Number(match[1]) : undefined;
}

function parseSpeaker(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const match = /(\d+)$/.exec(value);
	return match ? Number(match[1]) : undefined;
}

/**
 * Map an ElevenLabs Scribe response onto the gateway's transcription shape
 * (`text`, `language`, `duration`, `words`). Spacing tokens are dropped and
 * `speaker_N` ids become numeric `speaker` values.
 */
function normalizeElevenLabsTranscription(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const rawWords = Array.isArray(body.words) ? body.words : [];
	const words = rawWords.flatMap((entry: unknown) => {
		if (!entry || typeof entry !== "object") {
			return [];
		}
		const word = entry as Record<string, unknown>;
		if (word.type === "spacing" || typeof word.text !== "string") {
			return [];
		}
		const speakerMatch =
			typeof word.speaker_id === "string"
				? /^speaker_(\d+)$/.exec(word.speaker_id)
				: null;
		return [
			{
				text: word.text,
				start: finiteNumber(word.start),
				end: finiteNumber(word.end),
				...(word.type === "audio_event" ? { type: "audio_event" } : {}),
				...(speakerMatch ? { speaker: Number(speakerMatch[1]) } : {}),
			},
		];
	});
	return {
		text: typeof body.text === "string" ? body.text : "",
		language:
			typeof body.language_code === "string" ? body.language_code : undefined,
		duration: finiteNumber(body.audio_duration_secs),
		words,
	};
}

function sumModalityTokens(value: unknown, modality: string): number {
	return records(value)
		.filter(
			(entry) =>
				typeof entry.modality === "string" &&
				entry.modality.toLowerCase() === modality,
		)
		.reduce((sum, entry) => sum + (finiteNumber(entry.tokens) ?? 0), 0);
}

/**
 * Token usage of a Gemini Interactions response. Thought tokens bill at the
 * output rate; null when the response reports no usage.
 */
function extractGeminiTokenUsage(
	body: Record<string, unknown>,
): TranscriptionTokenUsage | null {
	const usage = body.usage;
	if (!isRecord(usage)) {
		return null;
	}
	const totalInput = finiteNumber(usage.total_input_tokens);
	const totalOutput = finiteNumber(usage.total_output_tokens);
	if (totalInput === undefined && totalOutput === undefined) {
		return null;
	}
	const audioInputTokens = Math.min(
		sumModalityTokens(usage.input_tokens_by_modality, "audio"),
		totalInput ?? Number.POSITIVE_INFINITY,
	);
	return {
		audioInputTokens,
		textInputTokens: Math.max((totalInput ?? 0) - audioInputTokens, 0),
		outputTokens:
			(totalOutput ?? 0) + (finiteNumber(usage.total_thought_tokens) ?? 0),
	};
}

/**
 * Map a Gemini Interactions response onto the gateway's transcription shape.
 * Gemini reports no audio duration, so it is derived from the metered audio
 * tokens; `usage` follows OpenAI's token-billed transcription shape.
 */
function normalizeGeminiTranscription(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const texts: string[] = [];
	const words: Record<string, unknown>[] = [];
	let language: string | undefined;
	for (const content of geminiTranscriptParts(body)) {
		texts.push(content.text);
		for (const annotation of records(content.annotations)) {
			if (
				annotation.type !== "word_info" ||
				typeof annotation.text !== "string"
			) {
				continue;
			}
			if (!language && typeof annotation.language_code === "string") {
				language = annotation.language_code;
			}
			const speaker = parseSpeaker(annotation.speaker);
			words.push({
				text: annotation.text,
				start: parseDurationSeconds(annotation.start_offset),
				end: parseDurationSeconds(annotation.end_offset),
				...(speaker !== undefined ? { speaker } : {}),
			});
		}
	}
	const tokenUsage = extractGeminiTokenUsage(body);
	const audioTokens = tokenUsage?.audioInputTokens ?? 0;
	return {
		text: texts.join(""),
		language,
		duration:
			audioTokens > 0
				? audioTokens / GEMINI_AUDIO_TOKENS_PER_SECOND
				: undefined,
		words,
		...(tokenUsage
			? {
					usage: {
						type: "tokens",
						input_tokens:
							tokenUsage.audioInputTokens + tokenUsage.textInputTokens,
						input_token_details: {
							audio_tokens: tokenUsage.audioInputTokens,
							text_tokens: tokenUsage.textInputTokens,
						},
						output_tokens: tokenUsage.outputTokens,
						total_tokens:
							tokenUsage.audioInputTokens +
							tokenUsage.textInputTokens +
							tokenUsage.outputTokens,
					},
				}
			: {}),
	};
}

/**
 * Token usage of a DashScope Qwen-Audio-ASR response. Input tokens are almost
 * all audio (hotwords add a few), and the model bills every input token at one
 * rate; null when the response reports no token usage. Qwen-Audio-4-ASR, which
 * answers without `output`, bills duration: its counts cover context only.
 */
function extractDashScopeTokenUsage(
	body: Record<string, unknown>,
): TranscriptionTokenUsage | null {
	const usage = body.usage;
	if (!isRecord(usage) || !isRecord(body.output)) {
		return null;
	}
	const inputTokens = finiteNumber(usage.input_tokens);
	const outputTokens = finiteNumber(usage.output_tokens);
	if (inputTokens === undefined && outputTokens === undefined) {
		return null;
	}
	return {
		audioInputTokens: inputTokens ?? 0,
		textInputTokens: 0,
		outputTokens: outputTokens ?? 0,
	};
}

/**
 * Map a DashScope Qwen-Audio-ASR response onto the gateway's transcription
 * shape. Words come from `output.sentences` (diarization) or the single
 * `output.sentence`, both at the top level on Qwen-Audio-4-ASR, with
 * millisecond offsets converted to seconds; `usage.duration` is the processed
 * audio in whole seconds.
 */
function normalizeDashScopeTranscription(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const output = isRecord(body.output) ? body.output : body;
	const sentences = Array.isArray(output.sentences)
		? records(output.sentences)
		: isRecord(output.sentence)
			? [output.sentence]
			: [];
	const words = sentences.flatMap((sentence) =>
		records(sentence.words).flatMap((word) => {
			if (typeof word.text !== "string") {
				return [];
			}
			const start = finiteNumber(word.begin_time);
			const end = finiteNumber(word.end_time);
			const speaker =
				finiteNumber(word.speaker_id) ?? finiteNumber(sentence.speaker_id);
			return [
				{
					text: word.text.trim(),
					start: start !== undefined ? start / 1000 : undefined,
					end: end !== undefined ? end / 1000 : undefined,
					...(speaker !== undefined ? { speaker } : {}),
				},
			];
		}),
	);
	const tokenUsage = extractDashScopeTokenUsage(body);
	return {
		text: typeof output.text === "string" ? output.text.trim() : "",
		duration: isRecord(body.usage)
			? finiteNumber(body.usage.duration)
			: undefined,
		words,
		...(tokenUsage
			? {
					usage: {
						type: "tokens",
						input_tokens: tokenUsage.audioInputTokens,
						input_token_details: {
							audio_tokens: tokenUsage.audioInputTokens,
							text_tokens: 0,
						},
						output_tokens: tokenUsage.outputTokens,
						total_tokens: tokenUsage.audioInputTokens + tokenUsage.outputTokens,
					},
				}
			: {}),
	};
}

/**
 * Map an OpenAI-compatible Whisper `verbose_json` response onto the gateway's
 * transcription shape; `word` entries become `text` and padding is trimmed.
 */
function normalizeWhisperTranscription(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const words = records(body.words).flatMap((word) =>
		typeof word.word === "string"
			? [
					{
						text: word.word.trim(),
						start: finiteNumber(word.start),
						end: finiteNumber(word.end),
					},
				]
			: [],
	);
	return {
		text: typeof body.text === "string" ? body.text.trim() : "",
		language: typeof body.language === "string" ? body.language : undefined,
		duration: finiteNumber(body.duration),
		words,
	};
}

/**
 * Map a Mistral Voxtral transcription onto the gateway's transcription shape.
 * Voxtral has no word timestamps, so `words` stays empty; diarized responses
 * keep their `segments` with numeric `speaker` ids. `duration` is
 * `usage.prompt_audio_seconds`, the whole seconds Mistral meters.
 */
function normalizeMistralTranscription(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const segments = records(body.segments).flatMap((segment) => {
		if (typeof segment.text !== "string") {
			return [];
		}
		const speaker = parseSpeaker(segment.speaker_id);
		return [
			{
				text: segment.text.trim(),
				start: finiteNumber(segment.start),
				end: finiteNumber(segment.end),
				...(speaker !== undefined ? { speaker } : {}),
			},
		];
	});
	return {
		text: typeof body.text === "string" ? body.text.trim() : "",
		language: typeof body.language === "string" ? body.language : undefined,
		duration: isRecord(body.usage)
			? finiteNumber(body.usage.prompt_audio_seconds)
			: undefined,
		words: [],
		...(segments.length > 0 ? { segments } : {}),
	};
}

export function normalizeTranscriptionResponse(
	providerId: string,
	body: Record<string, unknown>,
): Record<string, unknown> {
	if (providerId === "elevenlabs") {
		return normalizeElevenLabsTranscription(body);
	}
	if (providerId === "google-ai-studio") {
		return normalizeGeminiTranscription(body);
	}
	if (providerId === "alibaba") {
		return normalizeDashScopeTranscription(body);
	}
	if (providerId === "mistral") {
		return normalizeMistralTranscription(body);
	}
	if (WHISPER_PROVIDERS.has(providerId)) {
		return normalizeWhisperTranscription(body);
	}
	return body;
}

/**
 * Token usage for providers that bill transcription per token; null for
 * duration-billed providers or when the upstream reported none.
 */
export function extractTranscriptionTokenUsage(
	providerId: string,
	body: Record<string, unknown>,
): TranscriptionTokenUsage | null {
	if (providerId === "google-ai-studio") {
		return extractGeminiTokenUsage(body);
	}
	if (providerId === "alibaba") {
		return extractDashScopeTokenUsage(body);
	}
	return null;
}
