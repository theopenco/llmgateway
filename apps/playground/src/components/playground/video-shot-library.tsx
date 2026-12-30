"use client";

import {
	ArrowUpLeft,
	Check,
	Clapperboard,
	ImagePlus,
	Shuffle,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
	sampleSuggestions,
	videoStudioSuggestions,
} from "@/lib/hero-suggestions";
import { animeShots, buildAnimePrompt } from "@/lib/video-gen";

import type {
	AnimeShot,
	VideoDuration,
	VideoInputImage,
} from "@/lib/video-gen";

function artwork(shot: AnimeShot) {
	return `/video-studio/${shot.id}.svg`;
}

async function loadFirstFrame(shot: AnimeShot): Promise<VideoInputImage> {
	const image = new Image();
	image.src = artwork(shot);
	await image.decode();
	const canvas = document.createElement("canvas");
	canvas.width = image.naturalWidth;
	canvas.height = image.naturalHeight;
	const context = canvas.getContext("2d");
	if (!context) {
		throw new Error("Canvas unavailable");
	}
	context.drawImage(image, 0, 0);
	return { dataUrl: canvas.toDataURL("image/png"), mediaType: "image/png" };
}

interface VideoShotLibraryProps {
	duration: VideoDuration;
	audio: boolean;
	hasFrame: boolean;
	canAddFrame: boolean;
	onUse: (prompt: string | AnimeShot, image?: VideoInputImage) => void;
}

export function VideoShotLibrary({
	duration,
	audio,
	hasFrame,
	canAddFrame,
	onUse,
}: VideoShotLibraryProps) {
	const [shot, setShot] = useState<AnimeShot>(animeShots[1]);
	const [ideas, setIdeas] = useState<readonly string[] | null>(null);
	const [loading, setLoading] = useState(false);
	const script = buildAnimePrompt(shot, duration, audio, hasFrame);
	const [intro, ...beats] = script.split("\n");
	const shuffle = () => setIdeas(sampleSuggestions(videoStudioSuggestions, 6));
	const handleUseFrame = async (event: React.MouseEvent<HTMLButtonElement>) => {
		const button = event.currentTarget;
		setLoading(true);
		try {
			const image = await loadFirstFrame(shot);
			if (button.isConnected) {
				onUse(shot, image);
			}
		} catch {
			if (button.isConnected) {
				toast.error("Could not load this frame. Try the prompt instead.");
			}
		} finally {
			setLoading(false);
		}
	};
	return (
		<section
			aria-label="Shot library"
			className="mx-auto max-w-4xl space-y-4 pb-8 pt-2 sm:pt-5"
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
					<Clapperboard className="size-4" />
					Shot library
				</h2>
				<div className="flex rounded-lg bg-muted p-1 text-xs font-medium">
					<button
						type="button"
						aria-pressed={!ideas}
						className="rounded-md px-3 py-2 aria-pressed:bg-background aria-pressed:shadow-sm"
						onClick={() => setIdeas(null)}
					>
						Anime
					</button>
					<button
						type="button"
						aria-pressed={!!ideas}
						className="rounded-md px-3 py-2 aria-pressed:bg-background aria-pressed:shadow-sm"
						onClick={shuffle}
					>
						More ideas
					</button>
				</div>
			</div>
			{ideas ? (
				<>
					<div className="grid gap-2 sm:grid-cols-2">
						{ideas.map((idea) => (
							<button
								key={idea}
								type="button"
								onClick={() => onUse(idea)}
								className="group flex items-center gap-3 rounded-xl border p-4 text-left text-sm transition-colors hover:bg-muted/60"
							>
								<ArrowUpLeft className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" />
								{idea}
							</button>
						))}
					</div>
					<Button type="button" variant="ghost" size="sm" onClick={shuffle}>
						<Shuffle className="size-4" />
						Shuffle ideas
					</Button>
				</>
			) : (
				<>
					<div className="grid grid-cols-3 gap-2 sm:gap-4">
						{animeShots.map((scene) => (
							<button
								key={scene.id}
								type="button"
								aria-label={scene.title}
								aria-pressed={scene.id === shot.id}
								disabled={loading}
								onClick={() => setShot(scene)}
								className="group relative overflow-hidden rounded-xl border text-left transition-shadow aria-pressed:ring-2 aria-pressed:ring-foreground aria-pressed:ring-offset-2 aria-pressed:ring-offset-background"
							>
								<img
									src={artwork(scene)}
									alt=""
									width={1280}
									height={720}
									className="aspect-[4/5] w-full object-cover transition-transform duration-300 group-hover:scale-[1.03] motion-reduce:transition-none sm:aspect-video"
								/>
								<span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/45 to-transparent px-2 pb-2 pt-7 text-white sm:px-4 sm:pb-3">
									<span className="block text-xs font-semibold leading-tight sm:text-base">
										{scene.title}
									</span>
									<span className="mt-0.5 hidden text-xs text-white/85 sm:block">
										{scene.camera}
									</span>
								</span>
								{scene.id === shot.id && (
									<span className="absolute right-2 top-2 grid size-5 place-items-center rounded-full bg-white text-black shadow-sm sm:size-6">
										<Check className="size-3.5" />
									</span>
								)}
							</button>
						))}
					</div>
					<div className="rounded-xl border bg-muted/25 p-4 sm:p-5">
						<div className="flex items-center justify-between gap-2">
							<h3 className="font-semibold text-sm">{shot.title}</h3>
							<span className="text-xs text-muted-foreground tabular-nums">
								{shot.camera} · {duration}s
							</span>
						</div>
						<p className="mb-3 mt-1 text-sm text-muted-foreground">{intro}</p>
						<dl className="space-y-2">
							{beats.map((line) => {
								const [label, text] = line.split(": ");
								return (
									<div
										key={label}
										className="flex items-baseline gap-3 text-sm"
									>
										<dt className="w-14 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
											{label}
										</dt>
										<dd>{text}</dd>
									</div>
								);
							})}
						</dl>
						<div className="mt-4 flex flex-wrap gap-2 border-t pt-4">
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={loading}
								onClick={() => onUse(shot)}
							>
								<ArrowUpLeft className="size-4" />
								Use prompt
							</Button>
							{canAddFrame && (
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={loading}
									onClick={handleUseFrame}
								>
									<ImagePlus className="size-4" />
									{loading ? "Loading frame…" : "Use with first frame"}
								</Button>
							)}
						</div>
					</div>
				</>
			)}
		</section>
	);
}
