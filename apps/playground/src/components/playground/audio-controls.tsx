"use client";

import { AudioLines, Loader2, Play, Square } from "lucide-react";
import { useRef, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { getModelAudioConfig } from "@/lib/audio-gen";
import { voiceDetails } from "@/lib/voice-samples";

import type { AudioFormat } from "@/lib/audio-gen";

interface AudioControlsProps {
	balance?: string;
	rate: string | null;
	prompt: string;
	setPrompt: (prompt: string) => void;
	selectedModels: string[];
	voice: string;
	setVoice: (value: string) => void;
	audioFormat: AudioFormat;
	setAudioFormat: (value: AudioFormat) => void;
	speed: number;
	setSpeed: (value: number) => void;
	instructions: string;
	setInstructions: (value: string) => void;
	isGenerating: boolean;
	onGenerate: () => void;
}

export function AudioControls({
	balance,
	rate,
	prompt,
	setPrompt,
	selectedModels,
	voice,
	setVoice,
	audioFormat,
	setAudioFormat,
	speed,
	setSpeed,
	instructions,
	setInstructions,
	isGenerating,
	onGenerate,
}: AudioControlsProps) {
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	// Derive config from first selected model (settings apply globally)
	const primaryModel = selectedModels[0] ?? "";
	const config = getModelAudioConfig(primaryModel);
	const selectedVoice = voiceDetails(voice);

	const canGenerate = prompt.trim().length > 0 && selectedModels.length > 0;

	const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			if (prompt.trim() && !isGenerating && canGenerate) {
				onGenerate();
			}
		}
	};

	return (
		<div className="border-b bg-background p-4">
			<div className="max-w-4xl mx-auto space-y-3">
				<div className="rounded-md border-input border dark:bg-input/30 shadow-xs focus-within:ring-1 focus-within:ring-ring transition-colors">
					<Textarea
						ref={textareaRef}
						value={prompt}
						onChange={(e) => setPrompt(e.target.value)}
						onKeyDown={handleKeyDown}
						aria-label={config.music ? "Music prompt" : "Speech text"}
						placeholder={
							config.music
								? "Describe the music, tempo, instruments and mood…"
								: "Enter the text you want to turn into speech..."
						}
						className="min-h-[80px] max-h-[200px] resize-none border-0 bg-transparent dark:bg-transparent focus-visible:ring-0 shadow-none"
						disabled={isGenerating}
					/>
				</div>
				{config.supportsInstructions && (
					<Input
						value={instructions}
						onChange={(e) => setInstructions(e.target.value)}
						placeholder="Optional style instructions, e.g. 'Speak in a warm, friendly tone'"
						disabled={isGenerating}
					/>
				)}
				<div className="grid grid-cols-2 items-center gap-2 sm:flex sm:flex-wrap sm:gap-y-3">
					{config.voices.length > 0 && (
						<Select value={voice} onValueChange={setVoice}>
							<SelectTrigger
								aria-label="Voice"
								size="sm"
								className="w-full sm:w-auto sm:min-w-[130px]"
							>
								<SelectValue placeholder="Voice">
									{selectedVoice.label}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{config.voices.map((v) => {
									const { label, description } = voiceDetails(v);
									return (
										<SelectItem key={v} value={v} textValue={label}>
											<span className="font-medium">{label}</span>
											<span className="text-xs text-muted-foreground">
												{description}
											</span>
										</SelectItem>
									);
								})}
							</SelectContent>
						</Select>
					)}
					{selectedVoice.sample && config.voices.includes(voice) && (
						<VoiceSample
							key={voice}
							name={selectedVoice.label}
							url={selectedVoice.sample}
						/>
					)}
					{config.availableFormats.length > 1 && (
						<Select
							value={audioFormat}
							onValueChange={(val) => setAudioFormat(val as AudioFormat)}
						>
							<SelectTrigger
								aria-label="Audio format"
								size="sm"
								className="w-full sm:w-auto sm:min-w-[90px]"
							>
								<SelectValue placeholder="Format" />
							</SelectTrigger>
							<SelectContent>
								{config.availableFormats.map((format) => (
									<SelectItem key={format} value={format}>
										{format.toUpperCase()}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					)}
					{config.supportsSpeed && (
						<Select
							value={String(speed)}
							onValueChange={(val) => setSpeed(Number(val))}
						>
							<SelectTrigger
								aria-label="Playback speed"
								size="sm"
								className="w-full sm:w-auto sm:min-w-[90px]"
							>
								<SelectValue placeholder="Speed" />
							</SelectTrigger>
							<SelectContent>
								{config.availableSpeeds.map((s) => (
									<SelectItem key={s} value={String(s)}>
										{s}x
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					)}
					<div className="col-span-2 ml-auto flex min-w-0 flex-wrap items-center justify-between gap-3 max-sm:w-full">
						<div className="min-w-0 flex-1 text-xs text-muted-foreground sm:text-right">
							<div className="font-medium text-foreground tabular-nums">
								{rate
									? `Estimated ${rate} ${selectedModels.length > 1 ? "total" : "per clip"}`
									: prompt.trim()
										? "Price unavailable"
										: "Enter text for a price estimate"}
							</div>
							<div className="max-w-60 truncate" role="status">
								{balance}
								{balance && voice && " · "}
								{voice && config.voices.includes(voice) && (
									<>Voice: {selectedVoice.label}</>
								)}
							</div>
						</div>
						<Button
							onClick={onGenerate}
							disabled={isGenerating || !canGenerate}
							className="min-w-[120px]"
						>
							{isGenerating ? (
								<>
									<Loader2 className="h-4 w-4 animate-spin mr-2" />
									Generating...
								</>
							) : (
								<>
									<AudioLines className="h-4 w-4 mr-2" />
									Generate
								</>
							)}
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
}

function VoiceSample({ url, name }: { url: string; name: string }) {
	const player = useRef<HTMLAudioElement | null>(null);
	const [playing, setPlaying] = useState(false);
	useEffect(
		() => () => {
			player.current?.pause();
			player.current = null;
		},
		[],
	);
	const toggle = async () => {
		if (player.current) {
			player.current.pause();
			player.current = null;
			setPlaying(false);
			return;
		}
		const audio = new Audio(url);
		player.current = audio;
		setPlaying(true);
		audio.onended = () => {
			player.current = null;
			setPlaying(false);
		};
		try {
			await audio.play();
		} catch {
			if (player.current === audio) {
				player.current = null;
				setPlaying(false);
				toast.error("This voice sample is unavailable.");
			}
		}
	};
	return (
		<Button
			type="button"
			size="sm"
			variant="outline"
			aria-label={(playing ? "Stop " : "Play ") + name + " sample"}
			onClick={() => void toggle()}
		>
			{playing ? <Square /> : <Play />}
			{playing ? "Stop" : "Sample"}
		</Button>
	);
}
