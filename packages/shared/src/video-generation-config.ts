import Decimal from "decimal.js";

export interface VideoPricing {
	perSecondPrice?: Record<string, string> | null;
	requestPrice?: string | null;
	imageInputPrice?: string | null;
}

export interface VideoCatalogMapping extends VideoPricing {
	supportsVideoAudio?: boolean | null;
	supportsVideoWithoutAudio?: boolean | null;
	modelId: string;
	providerId: string;
	region?: string | null;
	status: "active" | "inactive";
	deactivatedAt: string | null;
	supportedVideoSizes: string[] | null;
	supportedVideoDurationsSeconds: number[] | null;
	supportedVideoDurationsSecondsImageToVideo: number[] | null;
}

/**
 * Deterministic pre-charge estimate for a video request. The gateway reserves
 * this figure against the org's spend counters at submission and gates
 * submission on it; the Lounge shows the same number before generating.
 * Resolves the rate the way billing does (resolution key, then the default
 * tier). Reservations use the audio-inclusive rate. Only an explicit silent
 * preview uses the video-only rate; finalization settles the exact cost.
 */
export function estimateVideoCostUsd(
	pricing: VideoPricing,
	resolution: string,
	durationSeconds: number,
	inputImageCount: number,
	inputVideoDurationSeconds = 0,
	includeAudio = true,
): number {
	let outputCost = new Decimal(0);
	const perSecondPrice = pricing.perSecondPrice;
	if (perSecondPrice) {
		const candidates = [
			...(includeAudio ? [`${resolution}_audio`] : []),
			`${resolution}_video`,
			resolution,
			...(includeAudio ? ["default_audio"] : []),
			"default_video",
			"default",
		];
		const rate = candidates
			.map((key) => perSecondPrice[key])
			.find((value) => value !== undefined && Number.isFinite(Number(value)));
		const perSecond =
			rate !== undefined
				? new Decimal(rate)
				: Decimal.max(
						0,
						...Object.values(perSecondPrice)
							.filter((value) => Number.isFinite(Number(value)))
							.map((value) => new Decimal(value)),
					);
		outputCost = new Decimal(durationSeconds)
			.plus(Math.max(0, inputVideoDurationSeconds))
			.mul(perSecond);
	} else if (
		pricing.requestPrice !== undefined &&
		pricing.requestPrice !== null
	) {
		outputCost = new Decimal(
			Number.isFinite(Number(pricing.requestPrice)) ? pricing.requestPrice : 0,
		);
	}
	const perImage = pricing.imageInputPrice ?? "0";
	const imageCost = Number.isFinite(Number(perImage))
		? new Decimal(inputImageCount).mul(perImage)
		: new Decimal(0);
	return outputCost
		.plus(imageCost)
		.toDecimalPlaces(6, Decimal.ROUND_CEIL)
		.toNumber();
}

export interface VideoCatalogModel {
	id: string;
	mappings: VideoCatalogMapping[];
}

/**
 * `perSecondPrice` keys in the order billing tries them: the reference-video
 * rate when the request carries one, then the rate for the requested audio
 * setting at each resolution, then the plain resolution rate.
 */
export function videoPerSecondPriceKeys(
	resolutions: readonly string[],
	includesAudio: boolean | null,
	hasVideoInput = false,
): string[] {
	const suffixed = (suffix: string) =>
		resolutions.map((resolution) => `${resolution}_${suffix}`);
	return [
		...(hasVideoInput ? suffixed("video_input") : []),
		...(includesAudio === null
			? []
			: suffixed(includesAudio ? "audio" : "video")),
		...resolutions,
	];
}

function parseVideoModel(modelId: string) {
	const [selection, region] = modelId.split(":");
	const [providerId, canonicalModelId] = selection.includes("/")
		? selection.split("/", 2)
		: [undefined, selection];
	return { providerId, canonicalModelId, region };
}

// MiniMax H3 models use the v2 video API (content array, task object status).
export function isMinimaxV2VideoModel(externalId: string): boolean {
	return externalId === "MiniMax-H3" || externalId === "MiniMax-H3-Max";
}

export type VideoSize =
	| "640x360"
	| "360x640"
	| "848x480"
	| "854x480"
	| "480x854"
	| "960x540"
	| "540x960"
	| "1280x720"
	| "720x1280"
	| "960x720"
	| "720x720"
	| "720x960"
	| "1680x720"
	| "1366x768"
	| "768x1366"
	| "1696x960"
	| "1792x1024"
	| "1024x1792"
	| "1920x1080"
	| "1080x1920"
	| "2560x1440"
	| "1440x2560"
	| "3840x2160"
	| "2160x3840"
	| "752x560"
	| "640x640"
	| "560x752"
	| "992x432"
	| "1664x1248"
	| "1440x1440"
	| "1248x1664"
	| "2206x946";

export type VideoResolution =
	| "360p"
	| "480p"
	| "540p"
	| "720p"
	| "768p"
	| "960p"
	| "hd"
	| "1080p"
	| "2k"
	| "4k";

export type VideoOrientation =
	"landscape" | "portrait" | "4:3" | "1:1" | "3:4" | "21:9";

export type VideoDuration = (typeof VIDEO_DURATIONS)[number];

export interface VideoInputImage {
	dataUrl: string;
	mediaType: string;
}

export interface VideoFrameInputs {
	start: VideoInputImage | null;
	end: VideoInputImage | null;
}

export interface VideoJob {
	id: string;
	object: "video";
	model: string;
	status:
		"queued" | "in_progress" | "completed" | "failed" | "canceled" | "expired";
	progress: number | null;
	created_at: number;
	completed_at: number | null;
	expires_at: number | null;
	error: { code?: string; message: string; details?: unknown } | null;
	content?: { type: "video"; url: string; mime_type?: string | null }[];
}

export interface VideoGalleryModelResult {
	modelId: string;
	modelName: string;
	job: VideoJob | null;
	jobId?: string | null;
	videoUrl: string | null;
	expiresAt: number | null;
	error?: string;
	isLoading: boolean;
}

export interface VideoGalleryItem {
	id: string;
	prompt: string;
	timestamp: number;
	// Organization context active when the generation was started. Captured up
	// front so the saved item is attributed to the right org even if the user
	// switches organizations while the generation is in flight.
	organizationId?: string;
	frameInputs?: VideoFrameInputs;
	referenceImages?: VideoInputImage[];
	// Small preview images shown next to the prompt (frame/reference inputs).
	// Data URLs for in-flight items, API input-image URLs for history items so
	// the history list doesn't need to inline base64 payloads.
	inputPreviews?: { src: string; label: string }[];
	models: VideoGalleryModelResult[];
}

export type VideoInputMode = "none" | "frames" | "reference";

const VIDEO_DURATIONS = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
	24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42,
	43, 44, 45,
] as const;

interface VideoSizeSpec {
	resolution: VideoResolution;
	orientation: VideoOrientation;
	width: number;
	height: number;
}

// Insertion order is the preference order when several sizes share a
// resolution and orientation (848x480 over 854x480).
const VIDEO_SIZE_SPECS: Record<VideoSize, VideoSizeSpec> = {
	"640x360": {
		resolution: "360p",
		orientation: "landscape",
		width: 640,
		height: 360,
	},
	"360x640": {
		resolution: "360p",
		orientation: "portrait",
		width: 360,
		height: 640,
	},
	"848x480": {
		resolution: "480p",
		orientation: "landscape",
		width: 848,
		height: 480,
	},
	"854x480": {
		resolution: "480p",
		orientation: "landscape",
		width: 854,
		height: 480,
	},
	"480x854": {
		resolution: "480p",
		orientation: "portrait",
		width: 480,
		height: 854,
	},
	"960x540": {
		resolution: "540p",
		orientation: "landscape",
		width: 960,
		height: 540,
	},
	"540x960": {
		resolution: "540p",
		orientation: "portrait",
		width: 540,
		height: 960,
	},
	"1280x720": {
		resolution: "720p",
		orientation: "landscape",
		width: 1280,
		height: 720,
	},
	"720x1280": {
		resolution: "720p",
		orientation: "portrait",
		width: 720,
		height: 1280,
	},
	"960x720": {
		resolution: "720p",
		orientation: "4:3",
		width: 960,
		height: 720,
	},
	"720x720": {
		resolution: "720p",
		orientation: "1:1",
		width: 720,
		height: 720,
	},
	"720x960": {
		resolution: "720p",
		orientation: "3:4",
		width: 720,
		height: 960,
	},
	"1680x720": {
		resolution: "720p",
		orientation: "21:9",
		width: 1680,
		height: 720,
	},
	"1366x768": {
		resolution: "768p",
		orientation: "landscape",
		width: 1366,
		height: 768,
	},
	"768x1366": {
		resolution: "768p",
		orientation: "portrait",
		width: 768,
		height: 1366,
	},
	"1696x960": {
		resolution: "960p",
		orientation: "landscape",
		width: 1696,
		height: 960,
	},
	"1792x1024": {
		resolution: "hd",
		orientation: "landscape",
		width: 1792,
		height: 1024,
	},
	"1024x1792": {
		resolution: "hd",
		orientation: "portrait",
		width: 1024,
		height: 1792,
	},
	"1920x1080": {
		resolution: "1080p",
		orientation: "landscape",
		width: 1920,
		height: 1080,
	},
	"1080x1920": {
		resolution: "1080p",
		orientation: "portrait",
		width: 1080,
		height: 1920,
	},
	"2560x1440": {
		resolution: "2k",
		orientation: "landscape",
		width: 2560,
		height: 1440,
	},
	"1440x2560": {
		resolution: "2k",
		orientation: "portrait",
		width: 1440,
		height: 2560,
	},
	"3840x2160": {
		resolution: "4k",
		orientation: "landscape",
		width: 3840,
		height: 2160,
	},
	"2160x3840": {
		resolution: "4k",
		orientation: "portrait",
		width: 2160,
		height: 3840,
	},
	"752x560": {
		resolution: "480p",
		orientation: "4:3",
		width: 752,
		height: 560,
	},
	"640x640": {
		resolution: "480p",
		orientation: "1:1",
		width: 640,
		height: 640,
	},
	"560x752": {
		resolution: "480p",
		orientation: "3:4",
		width: 560,
		height: 752,
	},
	"992x432": {
		resolution: "480p",
		orientation: "21:9",
		width: 992,
		height: 432,
	},
	"1664x1248": {
		resolution: "1080p",
		orientation: "4:3",
		width: 1664,
		height: 1248,
	},
	"1440x1440": {
		resolution: "1080p",
		orientation: "1:1",
		width: 1440,
		height: 1440,
	},
	"1248x1664": {
		resolution: "1080p",
		orientation: "3:4",
		width: 1248,
		height: 1664,
	},
	"2206x946": {
		resolution: "1080p",
		orientation: "21:9",
		width: 2206,
		height: 946,
	},
};

const VIDEO_RESOLUTIONS: VideoResolution[] = [
	"360p",
	"480p",
	"540p",
	"720p",
	"768p",
	"960p",
	"hd",
	"1080p",
	"2k",
	"4k",
];

const VIDEO_RESOLUTION_LABELS: Record<VideoResolution, string> = {
	"360p": "360p",
	"480p": "480p",
	"540p": "540p",
	"720p": "720p",
	"768p": "768p",
	"960p": "960p",
	hd: "HD",
	"1080p": "1080p",
	"2k": "2K",
	"4k": "4K",
};

const VIDEO_ORIENTATIONS: VideoOrientation[] = [
	"landscape",
	"portrait",
	"4:3",
	"1:1",
	"3:4",
	"21:9",
];

const VIDEO_ORIENTATION_LABELS: Record<VideoOrientation, string> = {
	landscape: "Landscape",
	portrait: "Portrait",
	"4:3": "4:3",
	"1:1": "1:1",
	"3:4": "3:4",
	"21:9": "21:9",
};

export function getVideoSizeLabel(size: VideoSize): string {
	const spec = VIDEO_SIZE_SPECS[size];
	return `${VIDEO_RESOLUTION_LABELS[spec.resolution]} ${VIDEO_ORIENTATION_LABELS[spec.orientation]}`;
}

export function getVideoSizes(): VideoSize[] {
	return Object.keys(VIDEO_SIZE_SPECS) as VideoSize[];
}

export function isVideoSize(value: string): value is VideoSize {
	return value in VIDEO_SIZE_SPECS;
}

export function getVideoResolution(size: VideoSize): VideoResolution {
	return VIDEO_SIZE_SPECS[size].resolution;
}

export function getVideoOrientation(size: VideoSize): VideoOrientation {
	return VIDEO_SIZE_SPECS[size].orientation;
}

export function getVideoSizeDimensions(size: VideoSize): string {
	const spec = VIDEO_SIZE_SPECS[size];
	return `${spec.width}×${spec.height}`;
}

export function getVideoResolutionLabel(resolution: VideoResolution): string {
	return VIDEO_RESOLUTION_LABELS[resolution];
}

export function getVideoOrientationLabel(
	orientation: VideoOrientation,
): string {
	return VIDEO_ORIENTATION_LABELS[orientation];
}

// Resolutions offered by at least one of the given sizes, in ascending order.
export function getVideoResolutions(sizes: VideoSize[]): VideoResolution[] {
	const offered = new Set(sizes.map(getVideoResolution));
	return VIDEO_RESOLUTIONS.filter((resolution) => offered.has(resolution));
}

// Orientations offered at a resolution by the given sizes.
export function getVideoOrientations(
	sizes: VideoSize[],
	resolution: VideoResolution,
): VideoOrientation[] {
	const offered = new Set(
		sizes
			.filter((size) => getVideoResolution(size) === resolution)
			.map(getVideoOrientation),
	);
	return VIDEO_ORIENTATIONS.filter((orientation) => offered.has(orientation));
}

// The preferred size among the given ones at a resolution and orientation.
export function findVideoSize(
	sizes: VideoSize[],
	resolution: VideoResolution,
	orientation: VideoOrientation,
): VideoSize | undefined {
	return getVideoSizes().find(
		(size) =>
			sizes.includes(size) &&
			getVideoResolution(size) === resolution &&
			getVideoOrientation(size) === orientation,
	);
}

export function getVideoDurations(): VideoDuration[] {
	return [...VIDEO_DURATIONS];
}

function isGeminiOmniVideoModel(canonicalModelId: string): boolean {
	return (
		canonicalModelId === "gemini-omni-1.1-flash" ||
		canonicalModelId === "gemini-omni-1.2-flash"
	);
}

export type VideoReasoningEffort = "low" | "high";

export function supportsVideoReasoningEffort(modelId: string): boolean {
	const { providerId, canonicalModelId } = parseVideoModel(modelId);
	return (
		canonicalModelId === "flux-3-max" &&
		(providerId === undefined || providerId === "fal-ai")
	);
}

export function supportsVideoFrameInput(modelId: string): boolean {
	const { providerId, canonicalModelId } = parseVideoModel(modelId);

	if (canonicalModelId === "flux-3-max") {
		return providerId === undefined || providerId === "fal-ai";
	}

	if (isGeminiOmniVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "google-ai-studio";
	}

	if (isSeedance2ReferenceModel(canonicalModelId)) {
		return providerId === undefined || providerId === "bytedance";
	}

	if (
		canonicalModelId === "minimax-hailuo-2-3" ||
		canonicalModelId === "minimax-h3" ||
		canonicalModelId === "minimax-h3-max"
	) {
		return providerId === undefined || providerId === "minimax";
	}

	if (isGrokImagineVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "xai";
	}

	if (
		isAtlasCloudKlingVideoModel(canonicalModelId) ||
		isLumaRayVideoModel(canonicalModelId)
	) {
		return providerId === undefined || providerId === "atlascloud";
	}

	if (isAlibabaImageInputVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "alibaba";
	}

	if (
		canonicalModelId !== "veo-3.1-generate-preview" &&
		canonicalModelId !== "veo-3.1-fast-generate-preview"
	) {
		return false;
	}

	return providerId === undefined || providerId === "google-vertex";
}

function isSeedance2ReferenceModel(canonicalModelId: string): boolean {
	return (
		canonicalModelId === "seedance-2-0" ||
		canonicalModelId === "seedance-2-0-fast" ||
		canonicalModelId === "seedance-2-0-mini" ||
		canonicalModelId === "seedance-2-6" ||
		canonicalModelId === "seedance-2-6-flash" ||
		canonicalModelId === "seedance-2-5" ||
		canonicalModelId === "seedance-2-5-flash"
	);
}

export function supportsVideoEndFrameInput(modelId: string): boolean {
	const { canonicalModelId } = parseVideoModel(modelId);
	return (
		supportsVideoFrameInput(modelId) &&
		!isGrokImagineVideoModel(canonicalModelId) &&
		!isAlibabaHappyHorseVideoModel(canonicalModelId) &&
		canonicalModelId !== "minimax-hailuo-2-3"
	);
}

function isGrokImagineVideoModel(canonicalModelId: string): boolean {
	return (
		canonicalModelId === "grok-imagine-video-1-5" ||
		canonicalModelId === "grok-imagine-video-1-5-preview" ||
		canonicalModelId === "grok-imagine-video-1-5-lite" ||
		canonicalModelId === "grok-imagine-video-1.5-preview"
	);
}

// Alibaba video models that accept frame and reference image inputs.
function isAlibabaImageInputVideoModel(canonicalModelId: string): boolean {
	return (
		canonicalModelId === "wan-3-0-video" ||
		canonicalModelId === "wan-3-0-video-prime" ||
		canonicalModelId === "happywan" ||
		canonicalModelId === "happywan-prime" ||
		isAlibabaHappyHorseVideoModel(canonicalModelId)
	);
}

function isAlibabaHappyHorseVideoModel(canonicalModelId: string): boolean {
	return (
		canonicalModelId === "happyhorse-1-1" ||
		canonicalModelId === "happyhorse-1-0"
	);
}

function isAtlasCloudKlingVideoModel(canonicalModelId: string): boolean {
	return (
		canonicalModelId === "kling-v3-0" ||
		canonicalModelId === "kling-v3-0-pro" ||
		canonicalModelId === "kling-v3-0-turbo" ||
		isKling45Preview(canonicalModelId) ||
		isKlingOmniVideoModel(canonicalModelId)
	);
}

export function isKling45Preview(modelId: string): boolean {
	return (
		modelId === "kling-v4-5-preview" ||
		modelId === "atlascloud/kling-v4-5-preview"
	);
}

export const KLING_DRAFT_TTL_MS = 14 * 86_400_000;

export const animeShots = [
	{
		id: "coast",
		title: "Last train home",
		camera: "Tracking shot",
		setting:
			"A vermilion train runs along a coastal viaduct under towering summer clouds.",
		opening:
			"Start wide over the sparkling sea. A gull crosses the foreground.",
		motion:
			"Track sideways with the train as sunlight flickers across its windows.",
		ending: "Let the train slip out of frame and hold on the bright horizon.",
		sound: "Distant surf, cicadas and rhythmic rail joints.",
	},
	{
		id: "signal",
		title: "Rooftop signal",
		camera: "Slow push-in",
		setting: "A courier in a red scarf looks out over a violet city at sunset.",
		opening: "Begin behind the courier. Windows light up in the distance.",
		motion:
			"Push in slowly as a gust lifts the scarf and sends a ripple through the courier's hair.",
		ending:
			"Settle into a still silhouette as a shooting star crosses the skyline.",
		sound: "Soft wind, rustling fabric and a distant radio chime.",
	},
	{
		id: "lanterns",
		title: "Lantern flight",
		camera: "Rising arc",
		setting:
			"A white paper crane hovers above a forest shrine among amber sky lanterns.",
		opening: "Open on the paper folds catching warm lantern light.",
		motion:
			"Arc upward with the paper crane as its wings unfold and lanterns drift past.",
		ending: "Reveal the moon above the treetops. The crane glides across it.",
		sound: "A paper flutter, a single temple bell and crickets.",
	},
] as const;

export type AnimeShot = (typeof animeShots)[number];

export function buildAnimePrompt(
	shot: AnimeShot,
	seconds: VideoDuration,
	audio: boolean,
	hasCustomFrame: boolean,
): string {
	const first = Math.round(seconds / 3);
	const second = Math.round((2 * seconds) / 3);
	const beats =
		seconds < 6
			? [`${seconds}s: ${shot.motion}`]
			: [
					`0–${first}s: ${shot.opening}`,
					`${first}–${second}s: ${shot.motion}`,
					`${second}–${seconds}s: ${shot.ending}`,
				];
	return [
		"Hand-drawn anime, clean ink contours and cel shading. " +
			(hasCustomFrame
				? "Keep the supplied frame's composition and character design."
				: shot.setting),
		...beats,
		...(audio ? ["Sound: " + shot.sound] : []),
	].join("\n");
}

function isKlingOmniVideoModel(canonicalModelId: string): boolean {
	return canonicalModelId === "kling-v3-0-omni";
}

/** Whether adding a reference video turns the output silent. */
export function isVideoReferenceInputSilent(modelId: string): boolean {
	return isKlingOmniVideoModel(parseVideoModel(modelId).canonicalModelId);
}

function isLumaRayVideoModel(canonicalModelId: string): boolean {
	return canonicalModelId === "luma-ray-3-2";
}

// Muse Video: only reference images are wired, not its video or audio references.
function isMuseVideoModel(canonicalModelId: string): boolean {
	return canonicalModelId === "muse-video-2.0";
}

function isVeedFabricVideoModel(canonicalModelId: string): boolean {
	return (
		canonicalModelId === "veed-fabric-1-0" ||
		canonicalModelId === "veed-fabric-1-0-fast"
	);
}

/** Lip-sync models need exactly one reference image and one reference audio clip. */
export function requiresVideoLipSyncInputs(modelId: string): boolean {
	return isVeedFabricVideoModel(parseVideoModel(modelId).canonicalModelId);
}

export function supportsVideoReferenceInput(modelId: string): boolean {
	const { providerId, canonicalModelId } = parseVideoModel(modelId);

	if (isGeminiOmniVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "google-ai-studio";
	}

	if (
		isVeedFabricVideoModel(canonicalModelId) ||
		isKlingOmniVideoModel(canonicalModelId)
	) {
		return providerId === undefined || providerId === "atlascloud";
	}

	if (isAlibabaImageInputVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "alibaba";
	}

	if (isMuseVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "meta";
	}

	if (providerId === "bytedance") {
		return isSeedance2ReferenceModel(canonicalModelId);
	}

	if (providerId === "google-vertex") {
		return canonicalModelId === "veo-3.1-generate-preview";
	}

	return (
		canonicalModelId === "veo-3.1-generate-preview" ||
		isSeedance2ReferenceModel(canonicalModelId)
	);
}

export function supportsVideoReferenceVideoInput(modelId: string): boolean {
	const { providerId, canonicalModelId } = parseVideoModel(modelId);

	if (isGeminiOmniVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "google-ai-studio";
	}

	if (isKlingOmniVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "atlascloud";
	}

	if (providerId !== undefined && providerId !== "bytedance") {
		return false;
	}

	return isSeedance2ReferenceModel(canonicalModelId);
}

export function supportsVideoReferenceAudioInput(modelId: string): boolean {
	const { providerId, canonicalModelId } = parseVideoModel(modelId);

	if (isVeedFabricVideoModel(canonicalModelId)) {
		return providerId === undefined || providerId === "atlascloud";
	}

	if (providerId !== undefined && providerId !== "bytedance") {
		return false;
	}

	return isSeedance2ReferenceModel(canonicalModelId);
}

export function getSelectedVideoMappings(
	models: VideoCatalogModel[],
	modelId: string,
): VideoCatalogMapping[] {
	const { providerId, canonicalModelId, region } = parseVideoModel(modelId);
	const model = models.find((candidate) => candidate.id === canonicalModelId);
	return (
		model?.mappings.filter(
			(mapping) =>
				mapping.status === "active" &&
				(!mapping.deactivatedAt ||
					new Date(mapping.deactivatedAt).getTime() > Date.now()) &&
				(!providerId || mapping.providerId === providerId) &&
				(!region || mapping.region === region),
		) ?? []
	);
}

export function mappingSupportsVideoRequest(
	mapping: Pick<
		VideoCatalogMapping,
		| "modelId"
		| "providerId"
		| "supportedVideoSizes"
		| "supportedVideoDurationsSeconds"
	> &
		Partial<
			Pick<VideoCatalogMapping, "supportedVideoDurationsSecondsImageToVideo">
		>,
	inputMode: VideoInputMode,
	size: VideoSize,
	duration: number,
): boolean {
	if (
		mapping.supportedVideoSizes?.length &&
		!mapping.supportedVideoSizes.includes(size)
	) {
		return false;
	}

	const durationsToCheck =
		inputMode === "frames" &&
		mapping.supportedVideoDurationsSecondsImageToVideo?.length
			? mapping.supportedVideoDurationsSecondsImageToVideo
			: mapping.supportedVideoDurationsSeconds;
	if (durationsToCheck?.length && !durationsToCheck.includes(duration)) {
		return false;
	}

	if (
		mapping.providerId === "minimax" &&
		(size === "1920x1080" || size === "1080x1920") &&
		duration > 6
	) {
		return false;
	}

	if (inputMode === "frames") {
		// Match by canonical model id — never by the upstream externalId.
		if (isVeedFabricVideoModel(mapping.modelId)) {
			return false;
		}

		if (mapping.providerId === "fal-ai" || mapping.modelId === "flux-3-max") {
			return (
				mapping.providerId === "fal-ai" && mapping.modelId === "flux-3-max"
			);
		}

		if (mapping.providerId === "bytedance") {
			return isSeedance2ReferenceModel(mapping.modelId);
		}

		if (mapping.providerId === "alibaba") {
			return isAlibabaImageInputVideoModel(mapping.modelId);
		}

		if (
			mapping.providerId !== "google-vertex" &&
			mapping.providerId !== "google-ai-studio" &&
			mapping.providerId !== "minimax" &&
			mapping.providerId !== "xai" &&
			mapping.providerId !== "atlascloud"
		) {
			return false;
		}
	}

	if (inputMode === "reference") {
		// Match by canonical model id — never by the upstream externalId.
		if (mapping.providerId === "bytedance") {
			return isSeedance2ReferenceModel(mapping.modelId);
		}

		if (mapping.providerId === "google-ai-studio") {
			return isGeminiOmniVideoModel(mapping.modelId);
		}

		if (mapping.providerId === "atlascloud") {
			return (
				isVeedFabricVideoModel(mapping.modelId) ||
				(isKlingOmniVideoModel(mapping.modelId) &&
					getVideoResolution(size) !== "4k")
			);
		}

		if (mapping.providerId === "alibaba") {
			return isAlibabaImageInputVideoModel(mapping.modelId);
		}

		if (mapping.providerId === "meta") {
			return isMuseVideoModel(mapping.modelId);
		}

		// Veo reference images are only supported on the veo-3.1 family.
		if (mapping.modelId !== "veo-3.1-generate-preview") {
			return false;
		}
		if (mapping.providerId !== "google-vertex") {
			return false;
		}

		if (duration !== 8) {
			return false;
		}
	}

	return true;
}

export function getSupportedVideoSizesForSelection(
	models: VideoCatalogModel[],
	selectedModels: string[],
	inputMode: VideoInputMode,
	duration: VideoDuration,
): VideoSize[] {
	const allSizes = getVideoSizes();

	return allSizes.filter((size) =>
		selectedModels.every((modelId) =>
			getSelectedVideoMappings(models, modelId).some((mapping) =>
				mappingSupportsVideoRequest(mapping, inputMode, size, duration),
			),
		),
	);
}

export function getSupportedVideoDurationsForSelection(
	models: VideoCatalogModel[],
	selectedModels: string[],
	inputMode: VideoInputMode,
	size: VideoSize,
): VideoDuration[] {
	return VIDEO_DURATIONS.filter((duration) =>
		selectedModels.every((modelId) =>
			getSelectedVideoMappings(models, modelId).some((mapping) =>
				mappingSupportsVideoRequest(mapping, inputMode, size, duration),
			),
		),
	) as VideoDuration[];
}

export interface SupportedVideoRequestOptions {
	sizes: VideoSize[];
	durations: VideoDuration[];
}

export function getSupportedVideoRequestOptions(
	models: VideoCatalogModel[],
	selectedModels: string[],
	inputMode: VideoInputMode,
): SupportedVideoRequestOptions {
	const supportedSizes = new Set<VideoSize>();
	const supportedDurations = new Set<VideoDuration>();

	for (const size of getVideoSizes()) {
		for (const duration of VIDEO_DURATIONS) {
			const isSupported = selectedModels.every((modelId) =>
				getSelectedVideoMappings(models, modelId).some((mapping) =>
					mappingSupportsVideoRequest(mapping, inputMode, size, duration),
				),
			);

			if (isSupported) {
				supportedSizes.add(size);
				supportedDurations.add(duration);
			}
		}
	}

	return {
		sizes: getVideoSizes().filter((size) => supportedSizes.has(size)),
		durations: VIDEO_DURATIONS.filter((duration) =>
			supportedDurations.has(duration),
		),
	};
}

export function getNormalizedVideoRequestSelection(
	models: VideoCatalogModel[],
	selectedModels: string[],
	inputMode: VideoInputMode,
	size: VideoSize,
	duration: VideoDuration,
): { size: VideoSize; duration: VideoDuration } | null {
	const validPairs = getVideoSizes().flatMap((candidateSize) =>
		VIDEO_DURATIONS.flatMap((candidateDuration) =>
			selectedModels.every((modelId) =>
				getSelectedVideoMappings(models, modelId).some((mapping) =>
					mappingSupportsVideoRequest(
						mapping,
						inputMode,
						candidateSize,
						candidateDuration,
					),
				),
			)
				? [{ size: candidateSize, duration: candidateDuration }]
				: [],
		),
	);

	if (validPairs.length === 0) {
		return null;
	}

	const exactMatch = validPairs.find(
		(candidate) => candidate.size === size && candidate.duration === duration,
	);
	if (exactMatch) {
		return exactMatch;
	}

	const sameDuration = validPairs.find(
		(candidate) => candidate.duration === duration,
	);
	if (sameDuration) {
		return sameDuration;
	}

	// Keep the size and move to the nearest supported duration, so adding a
	// frame to a 10s Veo request lands on 8s rather than 4s.
	const sameSize = validPairs.filter((candidate) => candidate.size === size);
	return nearestDuration(sameSize.length > 0 ? sameSize : validPairs, duration);
}

function nearestDuration<T extends { duration: VideoDuration }>(
	candidates: T[],
	duration: VideoDuration,
): T {
	return candidates.reduce((closest, candidate) =>
		Math.abs(candidate.duration - duration) <
		Math.abs(closest.duration - duration)
			? candidate
			: closest,
	);
}

/**
 * Estimated cost of generating one video per selected model, summed. Each
 * model is priced at its most expensive eligible mapping, since automatic
 * routing may pick any of them. Null when a selected model has no eligible
 * mapping or no pricing to estimate from.
 */
export function estimateVideoSelectionCostUsd(
	models: VideoCatalogModel[],
	selectedModels: string[],
	inputMode: VideoInputMode,
	size: VideoSize,
	duration: VideoDuration,
	inputImageCount: number,
	inputVideoCount = 0,
	includeAudio?: (modelId: string) => boolean,
): number | null {
	if (selectedModels.length === 0) {
		return null;
	}
	const resolution = getVideoResolution(size);
	let total = new Decimal(0);
	for (const modelId of selectedModels) {
		const estimates = getSelectedVideoMappings(models, modelId)
			.filter((mapping) =>
				mappingSupportsVideoRequest(mapping, inputMode, size, duration),
			)
			.filter(
				(mapping) =>
					mapping.perSecondPrice ||
					(mapping.requestPrice !== undefined && mapping.requestPrice !== null),
			)
			.map((mapping) =>
				estimateVideoCostUsd(
					mapping,
					resolution,
					duration,
					inputImageCount,
					estimateVideoInputDurationSeconds(mapping, inputVideoCount > 0),
					includeAudio?.(modelId),
				),
			);
		if (estimates.length === 0) {
			return null;
		}
		total = total.plus(Decimal.max(...estimates));
	}
	return total.toDecimalPlaces(6, Decimal.ROUND_CEIL).toNumber();
}

export interface VideoModelResultSnapshot {
	modelId: string;
	jobId?: string | null;
	videoUrl: string | null;
	error?: string;
}

// 0: no job yet, 1: job running, 2: settled (finished or failed).
function videoModelResultRank(model: VideoModelResultSnapshot): number {
	if (model.videoUrl || model.error) {
		return 2;
	}
	return model.jobId ? 1 : 0;
}

/**
 * Merge a client snapshot of a saved item's model results into the stored
 * ones. Snapshots from concurrent pollers can arrive out of order, so a
 * stored result never moves backwards: a settled result is kept over a
 * pending one and a created job over a missing one.
 */
export function mergeVideoModelResults<T extends VideoModelResultSnapshot>(
	existing: T[],
	incoming: T[],
): T[] {
	if (!existing.length) {
		return incoming;
	}
	const results = existing.slice();
	const slots = new Map<string, number>();
	existing.forEach((result, index) => {
		if (result.jobId) {
			slots.set(result.jobId, index);
		}
	});
	incoming.forEach((next, index) => {
		const known =
			next.jobId && existing[index]?.jobId !== next.jobId
				? slots.get(next.jobId)
				: undefined;
		const slot = known ?? index;
		const current = results[slot];
		if (
			!current ||
			current.modelId !== next.modelId ||
			(current.jobId && current.jobId !== next.jobId)
		) {
			return;
		}
		if (videoModelResultRank(current) <= videoModelResultRank(next)) {
			results[slot] = next;
		}
	});
	return results;
}
const GOOGLE_AI_STUDIO_FILE_NAME_PATTERN = /^files\/[A-Za-z0-9_-]+$/;

/**
 * Files API name ("files/<id>") of a Google AI Studio video output, stored by
 * the worker on the job's status payload. Downloading it requires the
 * provider credential, so content is always proxied through the gateway.
 */
export function getGoogleAiStudioVideoFileName(
	bodies: readonly unknown[],
): string | null {
	for (const body of bodies) {
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			continue;
		}
		const fileName = (body as Record<string, unknown>)
			.google_ai_studio_file_name;
		if (
			typeof fileName === "string" &&
			GOOGLE_AI_STUDIO_FILE_NAME_PATTERN.test(fileName)
		) {
			return fileName;
		}
	}
	return null;
}

/**
 * Files API name from an output file URI such as
 * `https://generativelanguage.googleapis.com/v1beta/files/<id>:download?alt=media`.
 */
export function parseGoogleAiStudioFileName(uri: string): string | null {
	const match = /\/(files\/[A-Za-z0-9_-]+)(?::download)?(?:[?#]|$)/.exec(uri);
	return match ? match[1] : null;
}
export function estimateVideoInputDurationSeconds(
	mapping: {
		providerId: string;
		supportedVideoDurationsSeconds?: readonly number[] | null;
	},
	hasVideoInput: boolean,
	maxVideoDurationSeconds = 0,
): number {
	if (mapping.providerId !== "bytedance" || !hasVideoInput) {
		return 0;
	}
	const durations = [
		maxVideoDurationSeconds,
		...(mapping.supportedVideoDurationsSeconds ?? []),
	].filter((duration) => Number.isFinite(duration) && duration > 0);
	return durations.length > 0 ? Math.max(...durations) : 30;
}
