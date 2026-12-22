import { defaultImageSettings } from "@/api/images";
import { ChoiceChip } from "@/components/ui";

import { getModelImageConfig } from "@llmgateway/shared/image-generation-config";

import type { ImageSettings } from "@/api/images";

const qualities = ["auto", "low", "medium", "high", "xhigh", "max"] as const;
const ratios = [
	"auto",
	"1:1",
	"16:9",
	"9:16",
	"3:4",
	"4:3",
	"3:2",
	"2:3",
	"5:4",
	"4:5",
	"21:9",
	"1:4",
	"4:1",
	"1:8",
	"8:1",
] as const;

function capitalized(value: string) {
	return value === "xhigh"
		? "Extra high"
		: value.charAt(0).toUpperCase() + value.slice(1);
}

/** Size, shape, quality, and count for a picture, as chips. */
export function ImageOptionChips({
	value,
	onChange,
	count,
	onCountChange,
	hasReferences = false,
	supportsFlex = false,
	disabled,
}: {
	value: ImageSettings;
	onChange: (value: ImageSettings) => void;
	count: number;
	onCountChange: (count: number) => void;
	hasReferences?: boolean;
	supportsFlex?: boolean;
	disabled?: boolean;
}) {
	const config = getModelImageConfig(value.model);
	const svg = config.supportsSvgOutput && value.format === "svg";
	return (
		<>
			{!config.usesPixelDimensions && (
				<ChoiceChip
					label="Shape"
					icon="aspect"
					value={value.aspectRatio}
					options={config.supportedAspectRatios ?? ratios}
					format={(ratio) => (ratio === "auto" ? "Any shape" : ratio)}
					disabled={disabled}
					onChange={(aspectRatio) => onChange({ ...value, aspectRatio })}
				/>
			)}
			{value.model !== "auto" && (
				<ChoiceChip
					label="Size"
					icon="frame"
					value={value.size}
					options={config.availableSizes as readonly string[]}
					format={(size) => (size === "auto" ? "Any size" : size)}
					disabled={disabled}
					onChange={(size) => onChange({ ...value, size })}
				/>
			)}
			{config.supportsQuality && (
				<ChoiceChip
					label="Quality"
					icon="quality"
					value={value.quality}
					options={qualities.filter((quality) =>
						config.availableQualities.includes(quality),
					)}
					format={(quality) => `${capitalized(quality)} quality`}
					disabled={disabled}
					onChange={(quality) => onChange({ ...value, quality })}
				/>
			)}
			{!svg && (
				<ChoiceChip
					label="Pictures"
					icon="stack"
					value={String(count)}
					options={["1", "2", "3", "4"]}
					format={(amount) =>
						amount === "1" ? "1 picture" : `${amount} pictures`
					}
					disabled={disabled}
					onChange={(amount) => onCountChange(Number(amount))}
				/>
			)}
			{config.supportsSvgOutput && (
				<ChoiceChip
					label="Format"
					icon="image"
					value={value.format}
					options={["image", "svg"]}
					format={(format) => (format === "svg" ? "SVG" : "PNG")}
					disabled={disabled || hasReferences}
					onChange={(format) => onChange({ ...value, format })}
				/>
			)}
			{config.supportsModeration && (
				<ChoiceChip
					label="Moderation"
					icon="shield"
					value={value.moderation}
					options={["auto", "low"]}
					format={(level) =>
						level === "auto" ? "Standard filter" : "Relaxed filter"
					}
					disabled={disabled}
					onChange={(moderation) => onChange({ ...value, moderation })}
				/>
			)}
			{supportsFlex && (
				<ChoiceChip
					label="Speed"
					icon="timer"
					value={value.flex ? "flex" : "standard"}
					options={["standard", "flex"]}
					format={(speed) =>
						speed === "flex" ? "Slower, half the cost" : "Standard speed"
					}
					disabled={disabled}
					onChange={(speed) => onChange({ ...value, flex: speed === "flex" })}
				/>
			)}
		</>
	);
}

export { defaultImageSettings };
