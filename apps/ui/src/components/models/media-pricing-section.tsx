"use client";

import { ArrowUpRight } from "lucide-react";
import { useId, useState } from "react";

import {
	clipLengths,
	formatCost,
	groupNames,
	priceOrder,
	RateMatrix,
	resolveCell,
	TokenRatesTable,
} from "@/components/models/media-rate-matrix";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import { Slider } from "@/lib/components/slider";
import { groupMediaProviders, STANDARD_TIER } from "@/lib/media-pricing";
import { cn } from "@/lib/utils";

import {
	formatMediaPrice,
	getMediaPriceDigits,
} from "@llmgateway/shared/media-pricing";
import { formatNumber } from "@llmgateway/shared/number-format";

import type {
	CellSelection,
	MediaOrder,
	PricingCell,
} from "@/components/models/media-rate-matrix";
import type { MediaPricingData } from "@/lib/media-pricing";

/** Up to this many clip lengths are buttons; more get a slider. */
const MAX_LENGTH_BUTTONS = 4;
/** Providers sit side by side up to this many price columns in total. */
const MAX_COMPARED_COLUMNS = 5;
const DEFAULT_SECONDS = 10;
const DEFAULT_REFERENCE_SECONDS = 5;
const DEFAULT_IMAGES = 100;
const MAX_COUNT = 1_000_000;

function Segmented<T extends string | number>({
	label,
	options,
	value,
	onChange,
}: {
	label: string;
	options: { value: T; label: string }[];
	value: T;
	onChange: (value: T) => void;
}) {
	return (
		<div
			role="group"
			aria-label={label}
			className="inline-flex max-w-full gap-0.5 overflow-x-auto rounded-lg border bg-muted/40 p-0.5"
		>
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					aria-pressed={option.value === value}
					onClick={() => onChange(option.value)}
					className={cn(
						"h-7 whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
						option.value === value
							? "bg-background text-foreground shadow-sm"
							: "text-muted-foreground hover:text-foreground",
					)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}

function RangeField({
	label,
	display,
	hint,
	value,
	min,
	max,
	onChange,
}: {
	label: string;
	display: string;
	hint?: string | null;
	value: number;
	min: number;
	max: number;
	onChange: (value: number) => void;
}) {
	const id = useId();
	return (
		<div>
			<div className="flex items-baseline justify-between gap-3 text-sm">
				<span id={id}>{label}</span>
				<span className="font-medium tabular-nums">{display}</span>
			</div>
			<Slider
				aria-labelledby={id}
				aria-valuetext={display}
				value={[value]}
				min={min}
				max={max}
				step={1}
				onValueChange={([next]) => onChange(next)}
				className="mt-3"
			/>
			{hint && <p className="mt-2 text-xs text-muted-foreground">{hint}</p>}
		</div>
	);
}

function BreakdownLine({ label, amount }: { label: string; amount: string }) {
	return (
		<div className="flex items-baseline justify-between gap-3">
			<dt className="text-muted-foreground">{label}</dt>
			<dd className="tabular-nums">{amount}</dd>
		</div>
	);
}

function itemLabel(kind: "video" | "image", count: number): string {
	return `${formatNumber(count)} ${kind === "video" ? "clip" : "image"}${count === 1 ? "" : "s"}`;
}

/** Total for the selected price, with the inputs that change it. */
function CostEstimate({
	cell,
	order,
	countText,
	namesProvider,
	onOrderChange,
	onCountChange,
}: {
	cell: PricingCell;
	order: MediaOrder;
	/** The count as typed, so the field can be cleared while editing. */
	countText: string;
	namesProvider: boolean;
	onOrderChange: (change: Partial<MediaOrder>) => void;
	onCountChange: (value: string) => void;
}) {
	const countId = useId();
	const { group, column, row } = cell;
	const { pricing } = group;
	const { inputImages, maxInputVideoSeconds } = group.providers[0];
	const { seconds, images, cost } = priceOrder(cell, order);
	const rate = row.prices[pricing.columns.indexOf(column)];
	if (!cost || !rate) {
		return null;
	}
	const isVideo = pricing.kind === "video";
	const lengths = clipLengths(cell);
	const rateLabel = formatMediaPrice(rate.price, getMediaPriceDigits(pricing));

	return (
		<section
			aria-label="Cost estimate"
			className="rounded-xl border bg-card p-5 lg:sticky lg:top-28 lg:row-span-2"
		>
			<p className="text-sm text-muted-foreground">
				{[
					namesProvider && groupNames(group),
					row.label,
					pricing.columns.length > 1 && column.label,
				]
					.filter(Boolean)
					.join(" · ")}
			</p>
			<p
				aria-live="polite"
				className="mt-1 text-4xl font-semibold tracking-tight tabular-nums"
			>
				{formatCost(cost.total)}
			</p>
			<p className="mt-1 text-sm text-muted-foreground">
				{itemLabel(pricing.kind, order.count)}
				{isVideo && ` of ${seconds} s`}
				{pricing.estimated && ", estimated"}
			</p>

			<div className="mt-5 space-y-5">
				{isVideo &&
					(lengths.length > MAX_LENGTH_BUTTONS ? (
						<RangeField
							label="Clip length"
							display={`${seconds} s`}
							value={lengths.indexOf(seconds)}
							min={0}
							max={lengths.length - 1}
							onChange={(index) => onOrderChange({ seconds: lengths[index] })}
						/>
					) : (
						<div className="flex items-center justify-between gap-3 text-sm">
							Clip length
							{lengths.length > 1 ? (
								<Segmented
									label="Clip length"
									options={lengths.map((value) => ({
										value,
										label: `${value} s`,
									}))}
									value={seconds}
									onChange={(value) => onOrderChange({ seconds: value })}
								/>
							) : (
								<span className="font-medium tabular-nums">
									{seconds} s only
								</span>
							)}
						</div>
					))}
				{column.billsInputVideo && (
					<RangeField
						label="Reference video"
						display={`${order.inputVideoSeconds} s`}
						hint={
							cost.inputVideoSeconds > order.inputVideoSeconds
								? `Billed as ${cost.inputVideoSeconds} s, the minimum for this clip length.`
								: null
						}
						value={order.inputVideoSeconds}
						min={1}
						max={maxInputVideoSeconds}
						onChange={(value) => onOrderChange({ inputVideoSeconds: value })}
					/>
				)}
				{pricing.inputImage && inputImages.max > inputImages.min && (
					<RangeField
						label={isVideo ? "Input images" : "References per image"}
						display={String(images)}
						value={images}
						min={inputImages.min}
						max={inputImages.max}
						onChange={(value) => onOrderChange({ inputImages: value })}
					/>
				)}
				<div className="flex items-center justify-between gap-3">
					<Label htmlFor={countId} className="font-normal">
						{isVideo ? "Clips" : "Images"}
					</Label>
					<Input
						id={countId}
						name="count"
						type="number"
						inputMode="numeric"
						autoComplete="off"
						min={1}
						max={MAX_COUNT}
						step={1}
						value={countText}
						onChange={(event) => onCountChange(event.target.value)}
						onBlur={() => onCountChange(String(Math.max(1, order.count)))}
						className="w-28 text-right tabular-nums"
					/>
				</div>
			</div>

			<dl className="mt-5 space-y-1.5 border-t pt-4 text-sm">
				<BreakdownLine
					label={isVideo ? `${seconds} s × ${rateLabel}` : "One image"}
					amount={formatCost(cost.output, cost.each)}
				/>
				{cost.inputVideo > 0 && (
					<BreakdownLine
						label={`${cost.inputVideoSeconds} s reference × ${rateLabel}`}
						amount={formatCost(cost.inputVideo, cost.each)}
					/>
				)}
				{cost.inputImages > 0 && (
					<BreakdownLine
						label={`${images} ${isVideo ? "input" : "reference"} image${images === 1 ? "" : "s"}`}
						amount={formatCost(cost.inputImages, cost.each)}
					/>
				)}
				{order.count > 1 && (
					<BreakdownLine
						label={`× ${itemLabel(pricing.kind, order.count)}`}
						amount={formatCost(cost.total)}
					/>
				)}
			</dl>
		</section>
	);
}

export function MediaPricingSection({
	modelName,
	title = `${modelName} pricing`,
	summary,
	data,
	notes,
}: {
	modelName: string;
	title?: string;
	summary: string;
	data: MediaPricingData;
	/** Billing rules in plain text; code goes in backticks. */
	notes: string[];
}) {
	const isVideo = data.providers[0].pricing[STANDARD_TIER].kind === "video";
	const [tierId, setTierId] = useState(STANDARD_TIER);
	const [selection, setSelection] = useState<CellSelection | null>(null);
	const [unit, setUnit] = useState<"unit" | "tokens">("unit");
	const [countText, setCountText] = useState(
		String(isVideo ? 1 : DEFAULT_IMAGES),
	);
	const [inputs, setInputs] = useState<Omit<MediaOrder, "count">>({
		seconds: DEFAULT_SECONDS,
		inputVideoSeconds: DEFAULT_REFERENCE_SECONDS,
		inputImages: 0,
	});
	const order: MediaOrder = {
		...inputs,
		count: Math.min(MAX_COUNT, Math.max(0, Math.floor(Number(countText) || 0))),
	};

	const groups = groupMediaProviders(data.providers, tierId);
	const priced = groups.filter(({ pricing }) => pricing.rows.length > 0);
	const active = priced.length > 0 ? resolveCell(priced, selection) : null;
	const picksProvider =
		priced.length > 1 &&
		priced.flatMap(({ pricing }) => pricing.columns).length >
			MAX_COMPARED_COLUMNS;
	const shown = picksProvider && active ? [active.group] : priced;
	const hasTokenPrices =
		shown.length > 0 &&
		shown.every(({ pricing }) => pricing.rows.every((row) => row.tokenPrices));
	const providerNote =
		groups.length > 1 || data.providers.length === 1
			? null
			: `${groups[0].providers.length > 1 ? "Same price on" : "Only on"} ${groupNames(groups[0])}`;

	const details = (
		<div className="space-y-4">
			{groups.some(({ pricing }) => pricing.tokenRates.length > 0) && (
				<TokenRatesTable groups={groups} />
			)}
			<ul className="max-w-3xl space-y-1.5 text-sm text-muted-foreground">
				{notes.map((note) => (
					<li key={note} className="flex gap-2">
						<span
							aria-hidden="true"
							className="mt-2 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60"
						/>
						<span>
							{note.split("`").map((part, index) =>
								index % 2 === 1 ? (
									<code
										key={index}
										className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground"
									>
										{part}
									</code>
								) : (
									part
								),
							)}
						</span>
					</li>
				))}
			</ul>
			<a
				href={`https://docs.llmgateway.io/features/${isVideo ? "video" : "image"}-generation`}
				className="inline-flex items-center gap-1 text-sm font-medium underline-offset-4 hover:underline"
			>
				{isVideo ? "Video" : "Image"} generation docs
				<ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
			</a>
		</div>
	);

	return (
		<div>
			<h2 className="text-xl font-semibold text-balance md:text-2xl">
				{title}
			</h2>
			<p className="mb-5 mt-1 max-w-3xl text-muted-foreground text-pretty">
				{summary}
			</p>
			{(data.tiers.length > 1 ||
				hasTokenPrices ||
				picksProvider ||
				providerNote) && (
				<div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
					{picksProvider && active && (
						<Segmented
							label="Provider"
							options={priced.map((group) => ({
								value: group.providers[0].id,
								label: groupNames(group),
							}))}
							value={active.group.providers[0].id}
							onChange={(providerId) =>
								setSelection({
									providerId,
									columnId: active.column.id,
									rowId: active.row.id,
								})
							}
						/>
					)}
					{data.tiers.length > 1 && (
						<Segmented
							label="Service tier"
							options={data.tiers.map(({ id, name }) => ({
								value: id,
								label: name,
							}))}
							value={tierId}
							onChange={setTierId}
						/>
					)}
					{hasTokenPrices && (
						<Segmented
							label="Price unit"
							options={[
								{ value: "unit", label: "$ per second" },
								{ value: "tokens", label: "$ per 1M tokens" },
							]}
							value={unit}
							onChange={setUnit}
						/>
					)}
					{providerNote && (
						<p className="text-sm text-muted-foreground">{providerNote}</p>
					)}
				</div>
			)}
			{active ? (
				<div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:grid-rows-[auto_1fr] lg:items-start">
					<RateMatrix
						modelName={modelName}
						groups={shown}
						active={active}
						order={order}
						showsTokens={hasTokenPrices && unit === "tokens"}
						onSelect={setSelection}
					/>
					<CostEstimate
						cell={active}
						order={order}
						countText={countText}
						namesProvider={priced.length > 1}
						onOrderChange={(change) =>
							setInputs((current) => ({ ...current, ...change }))
						}
						onCountChange={setCountText}
					/>
					{details}
				</div>
			) : (
				<div className="max-w-2xl">{details}</div>
			)}
		</div>
	);
}
