import { useMemo, useState } from "react";

import { findModel } from "@/lib/models";

import {
	animeShots,
	buildAnimePrompt,
	findVideoSize,
	getNormalizedVideoRequestSelection,
	getSelectedVideoMappings,
	getSupportedVideoDurationsForSelection,
	getSupportedVideoRequestOptions,
	getSupportedVideoSizesForSelection,
	getVideoOrientation,
	getVideoOrientations,
	getVideoResolution,
	getVideoResolutions,
	isKling45Preview,
	requiresVideoLipSyncInputs,
	supportsVideoEndFrameInput,
	supportsVideoFrameInput,
	supportsVideoReasoningEffort,
	supportsVideoReferenceAudioInput,
	supportsVideoReferenceInput,
	supportsVideoReferenceVideoInput,
} from "@llmgateway/shared/video-generation-config";

import type { Attachment } from "@/api/chat-messages";
import type { VideoRequest } from "@/api/videos";
import type { CatalogModel } from "@/lib/models";
import type {
	AnimeShot,
	VideoDuration,
	VideoInputMode,
	VideoOrientation,
	VideoReasoningEffort,
	VideoResolution,
	VideoSize,
} from "@llmgateway/shared/video-generation-config";

export interface VideoInputs {
	start?: Attachment;
	end?: Attachment;
	pictures: Attachment[];
	/** Links to clips and sounds the video should follow. */
	videos: string[];
	audios: string[];
}

export const noVideoInputs: VideoInputs = {
	pictures: [],
	videos: [],
	audios: [],
};
export const maxVideoLinks = 3;

function inputMode(inputs: VideoInputs): VideoInputMode {
	return inputs.start || inputs.end
		? "frames"
		: inputs.pictures.length || inputs.videos.length || inputs.audios.length
			? "reference"
			: "none";
}

/** A video in the making: its words, pictures, shape, length, and sound. */
export function useVideoRequest(
	models: readonly string[],
	catalogue: readonly CatalogModel[],
) {
	const [words, setWords] = useState("");
	const [shot, setShot] = useState<AnimeShot>();
	const [inputs, setInputs] = useState(noVideoInputs);
	const [wantedSize, setSize] = useState<VideoSize>("1280x720");
	const [wantedDuration, setDuration] = useState<VideoDuration>(8);
	const [wantsSound, setSound] = useState(true);
	const [reasoning, setReasoning] = useState<VideoReasoningEffort>("high");

	const all = useMemo(() => [...models], [models]);
	const offered = useMemo(() => [...catalogue], [catalogue]);
	const every = (supports: (model: string) => boolean) =>
		all.length > 0 && all.every(supports);
	const abilities = {
		frames: every(supportsVideoFrameInput),
		endFrame: every(supportsVideoEndFrameInput),
		pictures: every(supportsVideoReferenceInput),
		videos: every(supportsVideoReferenceVideoInput),
		audios: every(supportsVideoReferenceAudioInput),
		reasoning: all.some(supportsVideoReasoningEffort),
		lipSync: all.some(requiresVideoLipSyncInputs),
		pictureRequired: all.some(
			(model) => findModel(catalogue, model)?.imageInputRequired,
		),
	};
	const maxPictures = abilities.videos ? 9 : 3;
	const mode = inputMode(inputs);
	const kling = every(isKling45Preview);
	const frameOnly = kling && mode === "frames";

	const selection = useMemo(
		() =>
			getNormalizedVideoRequestSelection(
				offered,
				all,
				mode,
				wantedSize,
				wantedDuration,
			),
		[offered, all, mode, wantedSize, wantedDuration],
	);
	const options = useMemo(
		() => getSupportedVideoRequestOptions(offered, all, mode),
		[offered, all, mode],
	);
	const size = selection?.size ?? wantedSize;
	const duration = selection?.duration ?? wantedDuration;
	const resolution = getVideoResolution(size);
	const orientation = getVideoOrientation(size);

	// A choice always sticks: the other setting moves to its nearest match.
	const chooseSize = (next?: VideoSize) => {
		if (!next) {
			return;
		}
		setSize(next);
		const lengths = getSupportedVideoDurationsForSelection(
			offered,
			all,
			mode,
			next,
		);
		if (lengths.length && !lengths.includes(duration)) {
			setDuration(
				lengths.reduce((closest, candidate) =>
					Math.abs(candidate - duration) < Math.abs(closest - duration)
						? candidate
						: closest,
				),
			);
		}
	};
	const chooseDuration = (next: VideoDuration) => {
		setDuration(next);
		const sizes = getSupportedVideoSizesForSelection(offered, all, mode, next);
		if (sizes.length && !sizes.includes(size)) {
			setSize(
				findVideoSize(sizes, resolution, orientation) ??
					sizes.find((entry) => getVideoOrientation(entry) === orientation) ??
					sizes[0],
			);
		}
	};

	const sounds = all.map((model) => {
		const mappings = getSelectedVideoMappings(offered, model);
		return {
			on: mappings.some((mapping) => mapping.supportsVideoAudio !== false),
			off: mappings.some(
				(mapping) => mapping.supportsVideoWithoutAudio === true,
			),
		};
	});
	const canMute = sounds.every((sound) => sound.off);
	const canHear = sounds.every((sound) => sound.on);
	const sound = canHear && (!canMute || wantsSound);

	const prompt = shot
		? buildAnimePrompt(shot, duration, sound, mode === "frames")
		: words;

	/** Why the request cannot be sent yet, if anything is missing. */
	const problem = () => {
		if (!selection) {
			return "These models share no size and length. Change one of them.";
		}
		if (mode === "frames" && !inputs.start && !frameOnly) {
			return "A last frame needs a first frame.";
		}
		if (
			kling &&
			[inputs.start, inputs.end].some(
				(frame) =>
					frame && !["image/png", "image/jpeg"].includes(frame.mediaType),
			)
		) {
			return "Kling 4.5 Preview frames must be PNG or JPEG.";
		}
		if (
			abilities.lipSync &&
			(inputs.pictures.length !== 1 || inputs.audios.length !== 1)
		) {
			return "Lip-sync models need one reference picture and one sound link.";
		}
		if (abilities.pictureRequired && !inputs.start && !inputs.pictures.length) {
			return "This model starts from a picture. Add one first.";
		}
		if (inputs.pictures.length > maxPictures) {
			return `These models accept at most ${maxPictures} reference pictures.`;
		}
		return undefined;
	};

	const build = (model: string, index: number) => {
		const text = prompt.trim();
		const frame = mode === "frames";
		const reference = mode === "reference";
		const request: VideoRequest & { model: string } = {
			model,
			...(text && { prompt: text }),
			size,
			seconds: duration,
			audio: sounds[index].on && (!sounds[index].off || sound),
			...(supportsVideoReasoningEffort(model) && {
				reasoning_effort: reasoning,
			}),
			...(frame && inputs.start && { image: inputs.start.url }),
			...(frame &&
				inputs.end &&
				abilities.endFrame && { last_frame: inputs.end.url }),
			...(reference &&
				inputs.pictures.length > 0 && {
					reference_images: inputs.pictures.map((picture) => picture.url),
				}),
			...(reference &&
				inputs.videos.length > 0 && { reference_videos: inputs.videos }),
			...(reference &&
				inputs.audios.length > 0 && { reference_audios: inputs.audios }),
		};
		return request;
	};

	return {
		abilities,
		maxPictures,
		mode,
		inputs,
		setInputs,
		prompt,
		setPrompt: (value: string) => {
			setShot(undefined);
			setWords(value);
		},
		/** Frames alone are enough for models that follow them. */
		promptOptional: frameOnly,
		shot,
		setShot: (id: string | undefined) =>
			setShot(animeShots.find((entry) => entry.id === id)),
		ready: !!selection,
		draft: kling && resolution === "480p",
		kling,
		size,
		resolution,
		resolutions: getVideoResolutions(options.sizes),
		setResolution: (next: VideoResolution) =>
			chooseSize(
				findVideoSize(options.sizes, next, orientation) ??
					options.sizes.find((entry) => getVideoResolution(entry) === next),
			),
		orientation,
		orientations: getVideoOrientations(options.sizes, resolution),
		setOrientation: (next: VideoOrientation) =>
			chooseSize(findVideoSize(options.sizes, resolution, next)),
		duration,
		durations: options.durations,
		setDuration: chooseDuration,
		sound,
		canToggleSound: canMute && canHear,
		soundVaries: !canMute && !canHear,
		setSound,
		reasoning,
		setReasoning,
		problem,
		build,
		clear: () => {
			setShot(undefined);
			setWords("");
			setInputs(noVideoInputs);
		},
	};
}
