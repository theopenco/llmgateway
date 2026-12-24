export interface GeneratedAudio {
	base64: string;
	mediaType: string;
}

export interface AudioGalleryItem {
	id: string;
	prompt: string;
	timestamp: number;
	// Organization context active when the generation was started. Captured up
	// front so the saved item is attributed to the right org even if the user
	// switches organizations while the generation is in flight.
	organizationId?: string;
	voice?: string;
	models: {
		modelId: string;
		modelName: string;
		audio: GeneratedAudio | null;
		cost?: number;
		voice?: string;
		error?: string;
		isLoading: boolean;
	}[];
}

export type AudioFormat = "mp3" | "wav" | "opus" | "aac" | "flac";

// Voice catalogs mirror the `supportedVoices` lists in the static model
// definitions (packages/models). They are duplicated here so the client bundle
// doesn't pull in the full models package; the gateway validates voices
// against the canonical list at request time.
const OPENAI_TTS_VOICES = [
	"alloy",
	"ash",
	"coral",
	"echo",
	"fable",
	"nova",
	"onyx",
	"sage",
	"shimmer",
];

const OPENAI_GPT4O_MINI_TTS_VOICES = [
	"alloy",
	"ash",
	"ballad",
	"cedar",
	"coral",
	"echo",
	"fable",
	"marin",
	"nova",
	"onyx",
	"sage",
	"shimmer",
	"verse",
];

const GEMINI_TTS_VOICES = [
	"Kore",
	"Puck",
	"Zephyr",
	"Charon",
	"Fenrir",
	"Leda",
	"Orus",
	"Aoede",
	"Callirrhoe",
	"Autonoe",
	"Enceladus",
	"Iapetus",
	"Umbriel",
	"Algieba",
	"Despina",
	"Erinome",
	"Algenib",
	"Rasalgethi",
	"Laomedeia",
	"Achernar",
	"Alnilam",
	"Schedar",
	"Gacrux",
	"Pulcherrima",
	"Achird",
	"Zubenelgenubi",
	"Vindemiatrix",
	"Sadachbia",
	"Sadaltager",
	"Sulafat",
];

// Qwen-Audio-TTS voice rosters are per-model and non-mixable: each tier only
// accepts its own voices.
const QWEN_AUDIO_TTS_PLUS_VOICES = ["longanlingxin", "longanlufeng"];

const QWEN_AUDIO_TTS_FLASH_VOICES = [
	"longanhuan_v3.6",
	"longjielidou_v3.6",
	"loongeva_v3.6",
	"loongjohn",
];

const QWEN_AUDIO_3_1_TTS_PLUS_VOICES = [
	"longanlingxin_v3.1",
	"xunanchuan_v3.1",
	"longanhuan_v3.1",
	"longanfengyue_v3.1",
];

const QWEN_AUDIO_3_1_TTS_FLASH_VOICES = [
	...QWEN_AUDIO_3_1_TTS_PLUS_VOICES,
	"Emily_v3.1",
	"Luna_v3.1",
	"Eric_v3.1",
	"Luca_v3.1",
	"Abby_v3.1",
	"Annie_v3.1",
	"Ava_v3.1",
	"Beth_v3.1",
	"Betty_v3.1",
	"Cally_v3.1",
	"Cindy_v3.1",
	"Donna_v3.1",
	"Andy_v3.1",
	"Brian_v3.1",
	"David_v3.1",
];

const ELEVENLABS_VOICES = [
	"Sarah",
	"Aria",
	"Roger",
	"Laura",
	"Charlie",
	"George",
	"Callum",
	"River",
	"Liam",
	"Charlotte",
	"Alice",
	"Matilda",
	"Will",
	"Jessica",
	"Eric",
	"Chris",
	"Brian",
	"Daniel",
	"Lily",
	"Bill",
];

// The neutral presets; the web studio lists every voice from the catalogue.
const VOXTRAL_VOICES = [
	"en_paul_neutral",
	"gb_jane_neutral",
	"gb_oliver_neutral",
	"fr_marie_neutral",
];

export interface AudioModelConfig {
	music?: boolean;
	voices: string[];
	defaultVoice: string;
	availableFormats: AudioFormat[];
	defaultFormat: AudioFormat;
	supportsSpeed: boolean;
	availableSpeeds: number[];
	supportsInstructions: boolean;
}

export function getModelAudioConfig(model: string): AudioModelConfig {
	const lower = model.toLowerCase();

	if (lower.includes("orpheus-") || lower.includes("qwen3-tts-")) {
		const together = lower.includes("qwen3-tts-");
		const voices = together
			? [
					"vivian",
					"serena",
					"ryan",
					"aiden",
					"dylan",
					"eric",
					"ono_anna",
					"sohee",
					"uncle_fu",
				]
			: lower.includes("arabic-saudi")
				? ["fahad", "abdullah", "sultan", "lulwa", "noura", "aisha"]
				: ["troy", "autumn", "diana", "hannah", "austin", "daniel"];
		return {
			voices,
			defaultVoice: voices[0],
			availableFormats: together ? ["wav", "mp3"] : ["wav"],
			defaultFormat: "wav",
			supportsSpeed: false,
			availableSpeeds: [],
			supportsInstructions: false,
		};
	}
	if (lower.includes("chatterbox") || lower.includes("voxtral")) {
		const voices = lower.includes("chatterbox") ? ["default"] : VOXTRAL_VOICES;
		return {
			voices,
			defaultVoice: voices[0],
			availableFormats: ["mp3", "wav", "opus", "flac"],
			defaultFormat: "mp3",
			supportsSpeed: false,
			availableSpeeds: [],
			supportsInstructions: false,
		};
	}
	if (lower.includes("eleven")) {
		return {
			voices: ELEVENLABS_VOICES,
			defaultVoice: "Sarah",
			// ElevenLabs also supports raw PCM, but the browser can't play it in
			// an <audio> element, so it is not offered in the studio.
			availableFormats: ["mp3", "wav", "opus"],
			defaultFormat: "mp3",
			supportsSpeed: true,
			// ElevenLabs voice_settings.speed accepts 0.7–1.2.
			availableSpeeds: [0.75, 0.9, 1, 1.1, 1.2],
			supportsInstructions: false,
		};
	}

	if (lower.includes("lyria")) {
		// Music models take the prompt only and return a single native format:
		// WAV for Lyria 2, MP3 for Lyria 3.
		const format: AudioFormat =
			lower.includes("lyria-002") || lower.split("/").at(-1) === "lyria-2"
				? "wav"
				: "mp3";
		return {
			music: true,
			voices: [],
			defaultVoice: "",
			availableFormats: [format],
			defaultFormat: format,
			supportsSpeed: false,
			availableSpeeds: [],
			supportsInstructions: false,
		};
	}

	if (lower.includes("gemini")) {
		return {
			voices: GEMINI_TTS_VOICES,
			defaultVoice: "Kore",
			// Gemini emits raw PCM; the gateway can only return it as WAV (or PCM,
			// which the browser can't play).
			availableFormats: ["wav"],
			defaultFormat: "wav",
			supportsSpeed: false,
			availableSpeeds: [],
			supportsInstructions: true,
		};
	}

	if (lower.includes("qwen") && lower.includes("tts-next")) {
		// Prompt-driven: no preset voices; `instructions` describes the voice.
		return {
			voices: [],
			defaultVoice: "",
			availableFormats: ["wav"],
			defaultFormat: "wav",
			supportsSpeed: false,
			availableSpeeds: [],
			supportsInstructions: true,
		};
	}

	if (lower.includes("qwen")) {
		const isPlus = lower.includes("tts-plus");
		const is31 = lower.includes("3.1");
		const voices = is31
			? isPlus
				? QWEN_AUDIO_3_1_TTS_PLUS_VOICES
				: QWEN_AUDIO_3_1_TTS_FLASH_VOICES
			: isPlus
				? QWEN_AUDIO_TTS_PLUS_VOICES
				: QWEN_AUDIO_TTS_FLASH_VOICES;
		return {
			voices,
			defaultVoice: voices[0] ?? "",
			// DashScope's non-streaming TTS endpoint only returns WAV, and
			// `speed`/`instructions` have no upstream equivalent on Qwen-Audio-TTS.
			availableFormats: ["wav"],
			defaultFormat: "wav",
			supportsSpeed: false,
			availableSpeeds: [],
			supportsInstructions: false,
		};
	}

	const isGpt4oMiniTts = lower.includes("gpt-4o-mini-tts");

	return {
		voices: isGpt4oMiniTts ? OPENAI_GPT4O_MINI_TTS_VOICES : OPENAI_TTS_VOICES,
		defaultVoice: "alloy",
		availableFormats: ["mp3", "wav", "opus", "aac", "flac"],
		defaultFormat: "mp3",
		supportsSpeed: true,
		availableSpeeds: [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4],
		// Only gpt-4o-mini-tts accepts delivery instructions; tts-1/tts-1-hd
		// reject them.
		supportsInstructions: isGpt4oMiniTts,
	};
}
