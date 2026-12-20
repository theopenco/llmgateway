"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

export interface ImageSafetySettings {
	enabled: boolean;
	enforce: boolean;
	sendImages: boolean;
	sendVideos: boolean;
	timeoutMs: number;
	failMode: "open" | "closed_low_trust" | "closed";
	allowInEu: boolean;
}

/** For an API that predates the setting during a rolling deploy. */
export const DEFAULT_IMAGE_SAFETY: ImageSafetySettings = {
	enabled: false,
	enforce: false,
	sendImages: false,
	sendVideos: false,
	timeoutMs: 1500,
	failMode: "open",
	allowInEu: false,
};

const FAIL_MODE_LABELS: Record<ImageSafetySettings["failMode"], string> = {
	open: "Let the request through",
	closed_low_trust: "Refuse for strict-level organizations",
	closed: "Refuse every request",
};

/**
 * Image safety settings: hashing in the gateway, screening by the internal
 * moderation service, which owns the hash lists and classifiers.
 */
export function ImageSafetySettingsFields({
	value,
	onChange,
	disabled,
	eu,
	fieldId,
}: {
	value: ImageSafetySettings;
	onChange: (value: ImageSafetySettings) => void;
	disabled: boolean;
	eu: boolean;
	fieldId: (name: string) => string;
}) {
	const set = (patch: Partial<ImageSafetySettings>) =>
		onChange({ ...value, ...patch });
	const off = disabled || !value.enabled || (eu && !value.allowInEu);

	return (
		<fieldset className="flex flex-col gap-4 rounded-md border p-4">
			<legend className="px-1 text-sm font-medium">Image safety</legend>
			<p className="text-xs text-muted-foreground">
				Images are screened by the internal moderation service before any other
				classifier or the provider sees them: as hashes computed in the gateway,
				or as bytes the service hashes itself. Videos are screened only when
				their bytes are sent. Which hash lists and classifiers it consults is
				configured in the service. Needs <code>LLM_MODERATION_URL</code> on the
				gateway; off otherwise.
			</p>

			{eu && (
				<SwitchRow
					id={fieldId("image-safety-eu")}
					checked={value.allowInEu}
					disabled={disabled}
					onChange={(allowInEu) => set({ allowInEu })}
					label="Allow on the EU gateway"
					description="Off keeps the EU gateway from calling the service at all. The service applies its own per-source EU rules on top."
				/>
			)}

			<SwitchRow
				id={fieldId("image-safety-enabled")}
				checked={value.enabled}
				disabled={disabled}
				onChange={(enabled) => set({ enabled })}
				label="Screen images"
				description="Every request with images is screened, not a sample, and so are generated images. A finding opens a child-safety review case if review cases are on, and keeps the request with its images, encrypted, if flagged payloads and image keeping are on. The EU gateway records neither."
			/>

			<SwitchRow
				id={fieldId("image-safety-enforce")}
				checked={value.enforce}
				disabled={off}
				onChange={(enforce) => set({ enforce })}
				label="Block on the service's decision"
				description="Awaited before the provider call. Off screens in the background and only records findings; flagged images are still never sent to OpenAI moderation."
			/>

			<SwitchRow
				id={fieldId("image-safety-send-images")}
				checked={value.sendImages}
				disabled={off}
				onChange={(sendImages) => set({ sendImages })}
				label="Send image bytes"
				description="The service hashes the bytes itself, and classifiers need them. Off sends only hashes computed in the gateway, which is all hash lists need."
			/>

			<SwitchRow
				id={fieldId("image-safety-send-videos")}
				checked={value.sendVideos}
				disabled={off}
				onChange={(sendVideos) => set({ sendVideos })}
				label="Send video bytes"
				description="Request videos (up to 64 MiB) and generated videos go to the service, which matches the file and its keyframes against hash lists only. Off: videos are not screened."
			/>

			<div className="flex flex-wrap gap-4">
				<div className="space-y-2">
					<Label htmlFor={fieldId("image-safety-timeout")}>Timeout (ms)</Label>
					<Input
						id={fieldId("image-safety-timeout")}
						type="number"
						min={200}
						max={10000}
						step={1}
						className="w-32"
						value={value.timeoutMs}
						disabled={off}
						onChange={(event) => set({ timeoutMs: Number(event.target.value) })}
					/>
				</div>
				<div className="space-y-2">
					<Label htmlFor={fieldId("image-safety-fail-mode")}>
						When screening fails
					</Label>
					<Select
						value={value.failMode}
						disabled={off}
						onValueChange={(failMode) =>
							set({ failMode: failMode as ImageSafetySettings["failMode"] })
						}
					>
						<SelectTrigger
							id={fieldId("image-safety-fail-mode")}
							className="w-72"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{(
								Object.keys(
									FAIL_MODE_LABELS,
								) as ImageSafetySettings["failMode"][]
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

function SwitchRow({
	id,
	checked,
	disabled,
	onChange,
	label,
	description,
}: {
	id: string;
	checked: boolean;
	disabled: boolean;
	onChange: (checked: boolean) => void;
	label: string;
	description: string;
}) {
	return (
		<div className="flex items-center gap-3">
			<Switch
				id={id}
				checked={checked}
				disabled={disabled}
				onCheckedChange={onChange}
			/>
			<div className="space-y-0.5">
				<Label htmlFor={id}>{label}</Label>
				<p className="text-xs text-muted-foreground">{description}</p>
			</div>
		</div>
	);
}
