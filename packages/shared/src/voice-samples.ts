const openAI = "https://cdn.openai.com/API/voice-previews/";
const google =
	"https://docs.cloud.google.com/static/text-to-speech/docs/audio/chirp3-hd-";
const voices: Record<string, [description: string, sample?: string]> = {
	troy: ["English"],
	autumn: ["English"],
	diana: ["English"],
	hannah: ["English"],
	austin: ["English"],
	daniel: ["English"],
	fahad: ["Saudi Arabic"],
	abdullah: ["Saudi Arabic"],
	sultan: ["Saudi Arabic"],
	lulwa: ["Saudi Arabic"],
	noura: ["Saudi Arabic"],
	aisha: ["Saudi Arabic"],
	vivian: ["Bright Mandarin"],
	serena: ["Warm Mandarin"],
	ryan: ["Rhythmic English"],
	aiden: ["Clear English"],
	dylan: ["Beijing dialect"],
	eric: ["Sichuan dialect"],
	ono_anna: ["Playful Japanese"],
	sohee: ["Warm Korean"],
	uncle_fu: ["Mellow Mandarin"],
	alloy: ["Balanced and clear", openAI],
	ash: ["Low and relaxed", openAI],
	ballad: ["Warm and expressive", openAI],
	cedar: ["Smooth and measured", openAI],
	coral: ["Bright and friendly", openAI],
	echo: ["Soft and precise", openAI],
	fable: ["Expressive storyteller", openAI],
	marin: ["Warm and conversational", openAI],
	nova: ["Lively and direct", openAI],
	onyx: ["Deep and resonant", openAI],
	sage: ["Calm and gentle", openAI],
	shimmer: ["Light and upbeat", openAI],
	verse: ["Animated and conversational", openAI],
	Kore: ["Firm", google],
	Puck: ["Upbeat", google],
	Zephyr: ["Bright", google],
	Charon: ["Informative", google],
	Fenrir: ["Excitable", google],
	Leda: ["Youthful", google],
	Orus: ["Firm", google],
	Aoede: ["Breezy", google],
	Callirrhoe: ["Easy-going", google],
	Autonoe: ["Bright", google],
	Enceladus: ["Breathy", google],
	Iapetus: ["Clear", google],
	Umbriel: ["Easy-going", google],
	Algieba: ["Smooth", google],
	Despina: ["Smooth", google],
	Erinome: ["Clear", google],
	Algenib: ["Gravelly", google],
	Rasalgethi: ["Informative", google],
	Laomedeia: ["Upbeat", google],
	Achernar: ["Soft", google],
	Alnilam: ["Firm", google],
	Schedar: ["Even", google],
	Gacrux: ["Mature", google],
	Pulcherrima: ["Forward", google],
	Achird: ["Friendly", google],
	Zubenelgenubi: ["Casual", google],
	Vindemiatrix: ["Gentle", google],
	Sadachbia: ["Lively", google],
	Sadaltager: ["Knowledgeable", google],
	Sulafat: ["Warm", google],
	Sarah: [
		"Reassuring and confident",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/EXAVITQu4vr4xnSDxMaL/01a3e33c-6e99-4ee7-8543-ff2216a32186.mp3",
	],
	Aria: ["Expressive narrator"],
	Roger: [
		"Laid-back and resonant",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/CwhRBWXzGAHq8TQ4Fs17/58ee3ff5-f6f2-4628-93b8-e38eb31806b0.mp3",
	],
	Laura: ["Enthusiastic and quirky"],
	Charlie: ["Confident and energetic"],
	George: ["Warm storyteller"],
	Callum: [
		"Husky and playful",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/N2lVS1w4EtoT3dr4eOWO/ac833bd8-ffda-4938-9ebc-b0f99ca25481.mp3",
	],
	River: [
		"Relaxed and neutral",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/SAz9YHcvj6GT2YYXdXww/e6c95f0b-2227-491a-b3d7-2249240decb7.mp3",
	],
	Liam: [
		"Energetic",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/TX3LPaxmHKxFdv7VOQHJ/63148076-6363-42db-aea8-31424308b92c.mp3",
	],
	Charlotte: ["Warm and expressive"],
	Alice: [
		"Clear and engaging",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/Xb7hH8MSUJpSbSDYk0k2/d10f7534-11f6-41fe-a012-2de1e482d336.mp3",
	],
	Matilda: [
		"Professional",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/XrExE9yKIg1WjnnlVkGX/b930e18d-6b4d-466e-bab2-0ae97c6d8535.mp3",
	],
	Will: [
		"Relaxed and optimistic",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/bIHbv24MWmeRgasZH58o/8caf8f3d-ad29-4980-af41-53f20c72d7a4.mp3",
	],
	Jessica: [
		"Playful and bright",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/cgSgspJ2msm6clMCkdW9/56a97bf8-b69b-448f-846c-c3a11683d45a.mp3",
	],
	Eric: [
		"Smooth",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/cjVigY5qzO86Huf0OWal/d098fda0-6456-4030-b3d8-63aa048c9070.mp3",
	],
	Chris: [
		"Down-to-earth",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/iP95p4xoKVk53GoZ742B/3f4bde72-cc48-40dd-829f-57fbf906f4d7.mp3",
	],
	Brian: ["Deep and comforting"],
	Daniel: ["Steady broadcaster"],
	Lily: [
		"Velvety",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/pFZP5JQG7iQjIQuC4Bku/89b68b35-b3dd-4348-a84a-a3c13a3c2b30.mp3",
	],
	Bill: [
		"Mature and balanced",
		"https://storage.googleapis.com/eleven-public-prod/premade/voices/pqHfZKP75CvOlQylNhV4/d782b3ff-84ba-4029-848c-acf01285524d.mp3",
	],
	longanlingxin: [
		"Warm and empathetic",
		"https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/en-US/20260706/fadenx/01_longanlingxin.wav",
	],
	longanlufeng: [
		"Bright and cheerful",
		"https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/en-US/20260706/elkvlj/02_longanlufeng.wav",
	],
	"longanhuan_v3.6": [
		"Mandarin and English",
		"https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/en-US/20260706/zkeglb/09_longanhuan.wav",
	],
	"longjielidou_v3.6": [
		"Youthful and playful",
		"https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/en-US/20260706/ndnubo/08_longjielidou.wav",
	],
	"loongeva_v3.6": [
		"American English",
		"https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/en-US/20260706/qbiizm/02_loongeva.wav",
	],
	loongjohn: [
		"Calm American English",
		"https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/en-US/20260706/llojgb/03_loongjohn_1.wav",
	],
	"longanlingxin_v3.1": ["Female voice"],
	"xunanchuan_v3.1": ["Male voice"],
	"longanhuan_v3.1": ["Female voice"],
	"longanfengyue_v3.1": ["Female voice"],
	"Emily_v3.1": ["British English"],
	"Luna_v3.1": ["British English"],
	"Eric_v3.1": ["British English"],
	"Luca_v3.1": ["British English"],
	"Abby_v3.1": ["American English"],
	"Annie_v3.1": ["American English"],
	"Ava_v3.1": ["American English"],
	"Beth_v3.1": ["American English"],
	"Betty_v3.1": ["American English"],
	"Cally_v3.1": ["American English"],
	"Cindy_v3.1": ["American English"],
	"Donna_v3.1": ["American English"],
	"Andy_v3.1": ["American English"],
	"Brian_v3.1": ["American English"],
	"David_v3.1": ["American English"],
};
const accents: Record<string, string> = {
	en: "American English",
	gb: "British English",
	fr: "French",
};
const capitalize = (word: string) =>
	word.charAt(0).toUpperCase() + word.slice(1);

/** Reads a provider id such as `gb_jane_sarcasm` the way a person would say it. */
function readVoiceId(voice: string): [label: string, description?: string] {
	const [accent, name, mood] = voice.split("_");
	if (mood && Object.hasOwn(accents, accent)) {
		return [`${capitalize(name)}, ${mood}`, accents[accent]];
	}
	return [
		voice
			.replace(/_v\d+(\.\d+)*$/, "")
			.split("_")
			.map(capitalize)
			.join(" "),
	];
}

export function voiceDetails(voice: string) {
	const [label, accent] = readVoiceId(voice);
	const [description = accent, source] = Object.hasOwn(voices, voice)
		? voices[voice]
		: [];
	const sample =
		source === openAI
			? source + voice + ".flac"
			: source === google
				? source + (voice === "Aoede" ? "aoeda" : voice.toLowerCase()) + ".wav"
				: source;
	return { label, description, sample };
}
