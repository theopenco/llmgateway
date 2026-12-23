"use client";

import {
	FAIL_MODE_LABELS,
	SwitchRow,
} from "@/components/image-safety-settings-fields";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";

export interface VideoSafetySettings {
	enabled: boolean;
	enforce: boolean;
	sendVideos: boolean;
	timeoutMs: number;
	failMode: "open" | "closed_low_trust" | "closed";
	allowInEu: boolean;
}

/** For an API that predates the setting during a rolling deploy. */
export const DEFAULT_VIDEO_SAFETY: VideoSafetySettings = {
	enabled: false,
	enforce: false,
	sendVideos: false,
	timeoutMs: 20_000,
	failMode: "open",
	allowInEu: false,
};

/** Video safety: its own switch, independent of image safety. */
export function VideoSafetySettingsFields({
	value,
	onChange,
	disabled,
	eu,
	fieldId,
}: {
	value: VideoSafetySettings;
	onChange: (value: VideoSafetySettings) => void;
	disabled: boolean;
	eu: boolean;
	fieldId: (name: string) => string;
}) {
	const set = (patch: Partial<VideoSafetySettings>) =>
		onChange({ ...value, ...patch });
	const off = disabled || !value.enabled || (eu && !value.allowInEu);

	return (
		<fieldset className="flex flex-col gap-4 rounded-md border p-4">
			<legend className="px-1 text-sm font-medium">Video safety</legend>
			<p className="text-xs text-muted-foreground">
				Independent of image safety. Needs <code>LLM_MODERATION_URL</code> on
				the gateway; off otherwise.
			</p>

			{eu && (
				<SwitchRow
					id={fieldId("video-safety-eu")}
					checked={value.allowInEu}
					disabled={disabled}
					onChange={(allowInEu) => set({ allowInEu })}
					label="Allow on the EU gateway"
					description="Off keeps the EU gateway from sending videos to the service at all."
				/>
			)}

			<SwitchRow
				id={fieldId("video-safety-enabled")}
				checked={value.enabled}
				disabled={disabled}
				onChange={(enabled) => set({ enabled })}
				label="Screen videos"
				description="On, the hashes of request and generated videos (up to 256 MiB) go to the moderation service, which matches exact copies of a listed file. A finding opens a review case, but never suspends an organization by itself. Off, videos are not screened."
			/>

			<SwitchRow
				id={fieldId("video-safety-enforce")}
				checked={value.enforce}
				disabled={off}
				onChange={(enforce) => set({ enforce })}
				label="Block on the service's decision"
				description="Awaited before the provider call, and before a generated video is served. Off screens in the background and only records findings."
			/>

			<SwitchRow
				id={fieldId("video-safety-send-videos")}
				checked={value.sendVideos}
				disabled={off}
				onChange={(sendVideos) => set({ sendVideos })}
				label="Send video files"
				description="Off, only hashes are sent. On, the whole file goes (up to 64 MiB per request, held in memory), so the service can also check its frames."
			/>

			<div className="flex flex-wrap gap-4">
				<div className="space-y-2">
					<Label htmlFor={fieldId("video-safety-timeout")}>Timeout (ms)</Label>
					<Input
						id={fieldId("video-safety-timeout")}
						type="number"
						min={1000}
						max={30000}
						step={1}
						className="w-32"
						value={value.timeoutMs}
						disabled={off}
						onChange={(event) => set({ timeoutMs: Number(event.target.value) })}
					/>
				</div>
				<div className="space-y-2">
					<Label htmlFor={fieldId("video-safety-fail-mode")}>
						When screening fails
					</Label>
					<Select
						value={value.failMode}
						disabled={off}
						onValueChange={(failMode) =>
							set({ failMode: failMode as VideoSafetySettings["failMode"] })
						}
					>
						<SelectTrigger
							id={fieldId("video-safety-fail-mode")}
							className="w-72"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{(
								Object.keys(
									FAIL_MODE_LABELS,
								) as VideoSafetySettings["failMode"][]
							).map((option) => (
								<SelectItem key={option} value={option}>
									{FAIL_MODE_LABELS[option]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			</div>
		</fieldset>
	);
}
