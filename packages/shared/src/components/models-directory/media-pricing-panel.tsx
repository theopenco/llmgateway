import {
	AudioLines,
	Blend,
	Film,
	Frame,
	Images,
	PencilRuler,
	Shapes,
	SquareStack,
	Timer,
	Volume2,
} from "lucide-react";

import { cn } from "@/lib/utils";
import {
	describeUnlistedImages,
	describeVideoLimits,
	formatMediaPrice,
	getMediaPriceDigits,
	getMediaSpecs,
	groupRowsByPrice,
	VIDEO_INPUT_COLUMN,
} from "@/media-pricing";

import type {
	MediaPrice,
	MediaPricing,
	MediaPricingMapping,
	MediaSpecId,
} from "@/media-pricing";

export const MEDIA_SPEC_ICONS = {
	length: Timer,
	audio: Volume2,
	frames: Frame,
	reference_images: Images,
	reference_video: Film,
	reference_audio: AudioLines,
	draft: PencilRuler,
	per_request: SquareStack,
	transparent: Blend,
	svg: Shapes,
} satisfies Record<MediaSpecId, typeof Timer>;

const HEAT_CLASS = {
	video: "bg-violet-500 dark:bg-violet-400",
	image: "bg-pink-500 dark:bg-pink-400",
} satisfies Record<MediaPricing["kind"], string>;

/** Tint behind a price, stronger the closer it is to the table's highest. */
export function MediaPriceHeat({
	kind,
	share,
	className,
}: {
	kind: MediaPricing["kind"];
	share: number;
	className?: string;
}) {
	const strength = 0.25 * share;
	return (
		<span
			aria-hidden="true"
			className={cn("absolute inset-0", HEAT_CLASS[kind], className)}
			style={{ opacity: 0.05 + strength }}
		/>
	);
}

const UNIT_LABEL = {
	video: "Per second",
	image: "Per image",
} satisfies Record<MediaPricing["kind"], string>;

/**
 * A price, with the list price struck through while a discount applies.
 * `inherit` keeps the surrounding text color, for inverted backgrounds.
 */
export function MediaPriceValue({
	price,
	digits,
	fixed = false,
	inherit = false,
}: {
	price: MediaPrice;
	digits: number;
	fixed?: boolean;
	inherit?: boolean;
}) {
	if (price.price >= price.list) {
		return formatMediaPrice(price.price, digits, fixed);
	}
	return (
		<>
			<span
				className={cn(
					"mr-1 text-[0.85em] font-normal line-through",
					inherit ? "opacity-70" : "text-muted-foreground",
				)}
			>
				<span className="sr-only">List price </span>
				{formatMediaPrice(price.list, digits, fixed)}
			</span>
			<span
				className={cn(!inherit && "text-emerald-800 dark:text-emerald-300")}
			>
				<span className="sr-only">, now </span>
				{formatMediaPrice(price.price, digits, fixed)}
			</span>
		</>
	);
}

/** "With audio: $2.40 per 1M tokens at 720p, 1080p", one per column. */
function describeTokenPrices({ columns, rows }: MediaPricing): string[] {
	return columns.map(
		({ label }, column) =>
			`${label}: ${groupRowsByPrice(rows, (row) => row.tokenPrices?.[column])
				.map(
					([price, labels], index) =>
						`${price}${index === 0 ? " per 1M tokens" : ""} at ${labels.join(", ")}`,
				)
				.join("; ")}`,
	);
}

/**
 * What the table leaves out: input charges and how the provider meters.
 * `detailed` adds the token rate behind every estimate, clip limits and the
 * prices of images outside the listed sizes.
 */
function getMediaPricingNotes(
	mapping: MediaPricingMapping,
	pricing: MediaPricing,
	detailed = false,
): string[] {
	const { inputImage, tokenRates, rows, columns, kind, estimated } = pricing;
	const notes: string[] = [];
	if (inputImage) {
		const free =
			inputImage.free === 0
				? ""
				: inputImage.free === 1
					? " after the first"
					: ` after the first ${inputImage.free}`;
		notes.push(
			`+ ${formatMediaPrice(inputImage.price.price)} per ${kind === "video" ? "input" : "reference"} image${free}`,
		);
	}
	const videoInput = columns.find(({ id }) => id === VIDEO_INPUT_COLUMN);
	if (videoInput?.billsInputVideo) {
		notes.push(
			`With a reference video, its seconds count too${detailed ? " (at least two thirds of the clip length)" : ""}`,
		);
	} else if (videoInput?.detail) {
		notes.push(`With a reference video: ${videoInput.detail.toLowerCase()}`);
	}
	if (rows.length === 0) {
		notes.push("Image tokens depend on the size and quality you request");
	} else if (estimated) {
		notes.push(
			tokenRates.length > 0
				? `Estimates. Per 1M tokens: ${tokenRates
						.map(
							({ label, price }) =>
								`${label.toLowerCase()} ${formatMediaPrice(price.price)}`,
						)
						.join(", ")}`
				: "Estimates, billed by tokens",
			...(detailed && rows.every(({ tokenPrices }) => tokenPrices)
				? describeTokenPrices(pricing)
				: []),
		);
	}
	if (detailed) {
		notes.push(
			...describeVideoLimits(mapping, pricing),
			...describeUnlistedImages(mapping, pricing),
		);
	}
	return notes;
}

/**
 * Whether the options outgrow a card, counting struck list prices as one more
 * column. A dense table then spans each row, a full one scrolls.
 */
function outgrowsCard({ columns, rows }: MediaPricing): boolean {
	const discounted = rows.some(({ prices }) =>
		prices.some((price) => price !== null && price.price < price.list),
	);
	return columns.length + Number(discounted) > 3;
}

/** The row's cheapest to priciest option, after the discount. */
function MediaPriceSpan({
	prices,
	digits,
}: {
	prices: (MediaPrice | null)[];
	digits: number;
}) {
	const listed = prices.filter((price): price is MediaPrice => price !== null);
	const values = listed.map(({ price }) => price);
	const discounted = listed.some(({ price, list }) => price < list);
	return (
		<span
			className={cn(discounted && "text-emerald-800 dark:text-emerald-300")}
		>
			{formatMediaPrice(Math.min(...values), digits, true)} –{" "}
			{formatMediaPrice(Math.max(...values), digits, true)}
		</span>
	);
}

/**
 * Every priced combination of a mapping. `dense` fits a card: rows with many
 * options collapse to their price span.
 */
export function MediaPriceTable({
	pricing,
	dense = true,
}: {
	pricing: MediaPricing;
	dense?: boolean;
}) {
	const { columns, rows, tokenRates, kind } = pricing;
	if (rows.length === 0) {
		return (
			<table className="w-full text-xs">
				<thead>
					<tr className="text-[10px] uppercase tracking-wider text-muted-foreground">
						<th scope="col" className="pb-1 text-left font-normal">
							Tokens
						</th>
						<th scope="col" className="pb-1 text-right font-normal">
							Per 1M
						</th>
					</tr>
				</thead>
				<tbody>
					{tokenRates.map(({ id, label, price }) => (
						<tr key={id}>
							<th
								scope="row"
								className="py-0.5 text-left font-normal text-muted-foreground"
							>
								{label}
							</th>
							<td className="py-0.5 text-right font-semibold tabular-nums text-foreground">
								<MediaPriceValue price={price} digits={4} />
							</td>
						</tr>
					))}
				</tbody>
			</table>
		);
	}

	const digits = getMediaPriceDigits(pricing);
	if (rows.length === 1 && columns.length === 1 && rows[0].prices[0]) {
		return (
			<div className="flex items-baseline justify-between gap-3">
				<span className="text-xs text-muted-foreground">
					<span className="text-[10px] uppercase tracking-wider">
						{UNIT_LABEL[kind]}
					</span>{" "}
					· {rows[0].label}
				</span>
				<span className="text-base font-semibold leading-none tabular-nums text-foreground">
					<MediaPriceValue price={rows[0].prices[0]} digits={digits} />
				</span>
			</div>
		);
	}

	if (dense && outgrowsCard(pricing)) {
		return (
			<table className="w-full text-xs">
				<thead>
					<tr className="text-[10px] text-muted-foreground">
						<th
							scope="col"
							className="pb-1 text-left font-normal uppercase tracking-wider"
						>
							{UNIT_LABEL[kind]}
						</th>
						<th scope="col" className="pb-1 text-right font-normal">
							{columns[0].shortLabel} to{" "}
							{columns[columns.length - 1].label.toLowerCase()}
						</th>
					</tr>
				</thead>
				<tbody>
					{rows.map((row) => (
						<tr key={row.id}>
							<th
								scope="row"
								title={row.detail ?? undefined}
								className="py-0.5 text-left font-medium text-foreground"
							>
								{row.label}
							</th>
							<td className="py-0.5 text-right font-semibold tabular-nums text-foreground">
								<MediaPriceSpan prices={row.prices} digits={digits} />
							</td>
						</tr>
					))}
				</tbody>
			</table>
		);
	}

	const highest = Math.max(
		...rows.flatMap(({ prices }) => prices.map((price) => price?.price ?? 0)),
	);
	return (
		<table className="w-full text-xs">
			<thead>
				<tr className="text-[10px] text-muted-foreground">
					<th
						scope="col"
						className="w-px whitespace-nowrap pb-1 pr-2 text-left font-normal uppercase tracking-wider"
					>
						{columns.length > 1 ? (
							UNIT_LABEL[kind]
						) : (
							<span className="sr-only">
								{kind === "video" ? "Resolution" : "Size"}
							</span>
						)}
					</th>
					{columns.map((column) => (
						<th
							key={column.id}
							scope="col"
							className={cn(
								"pb-1 pl-1 text-right font-normal",
								columns.length === 1 && "uppercase tracking-wider",
							)}
						>
							{column.shortLabel}
						</th>
					))}
				</tr>
			</thead>
			<tbody>
				{rows.map((row) => (
					<tr key={row.id}>
						<th
							scope="row"
							title={row.detail ?? undefined}
							className="w-px whitespace-nowrap py-px pr-2 text-left font-medium text-foreground"
						>
							{row.label}
						</th>
						{row.prices.map((price, index) => (
							<td key={columns[index].id} className="py-px pl-1">
								<span className="relative flex h-5 items-center justify-end whitespace-nowrap px-1 tabular-nums">
									{price ? (
										<>
											<MediaPriceHeat
												kind={kind}
												share={highest > 0 ? price.price / highest : 0}
												className="rounded-[3px]"
											/>
											<span className="relative font-semibold text-foreground">
												<MediaPriceValue price={price} digits={digits} fixed />
											</span>
										</>
									) : (
										<span className="text-muted-foreground">
											<span aria-hidden="true">—</span>
											<span className="sr-only">Not available</span>
										</span>
									)}
								</span>
							</td>
						))}
					</tr>
				))}
			</tbody>
		</table>
	);
}

/** Price table, input charges and accepted inputs of one media mapping. */
export function MediaPricingPanel({
	mapping,
	pricing,
	imageInputRequired,
	dense = true,
	detailed,
	className,
}: {
	mapping: MediaPricingMapping;
	pricing: MediaPricing;
	imageInputRequired?: boolean | null;
	dense?: boolean;
	detailed?: boolean;
	className?: string;
}) {
	const notes = getMediaPricingNotes(mapping, pricing, detailed);
	const scrolls = !dense && outgrowsCard(pricing);
	const specs = getMediaSpecs(mapping, pricing, imageInputRequired);
	return (
		<div className={cn("space-y-2.5", className)}>
			<div className="rounded-md border border-border/30 bg-muted/40 p-2.5">
				<div
					className="relative overflow-x-auto"
					{...(scrolls && {
						role: "group",
						"aria-label": "Price per size and quality",
						tabIndex: 0,
					})}
				>
					<MediaPriceTable pricing={pricing} dense={dense} />
				</div>
				{notes.length > 0 && (
					<ul className="mt-2 space-y-0.5 border-t border-border/40 pt-2 text-[11px] leading-snug text-muted-foreground">
						{notes.map((note) => (
							<li key={note}>{note}</li>
						))}
					</ul>
				)}
			</div>
			<ul className="flex flex-wrap gap-1">
				{specs.map(({ id, label }) => {
					const Icon = MEDIA_SPEC_ICONS[id];
					return (
						<li
							key={id}
							className="inline-flex items-center gap-1 rounded border border-border/50 bg-background/70 px-1.5 py-0.5 text-[10px] text-muted-foreground"
						>
							<Icon className="h-3 w-3" aria-hidden="true" />
							{label}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

/** One line per mapping for the directory table: each tier next to its price. */
export function MediaPriceStrip({
	mapping,
	pricing,
}: {
	mapping: MediaPricingMapping;
	pricing: MediaPricing;
}) {
	const { columns, rows, tokenRates, kind, estimated } = pricing;
	const digits = getMediaPriceDigits(pricing);
	const listed = columns.filter(({ id }) => id !== VIDEO_INPUT_COLUMN);
	const spansOptions = listed.length > 2;
	const caption =
		rows.length === 0
			? ["Per 1M tokens"]
			: [
					spansOptions
						? `${rows.length} sizes, ${listed.length} quality levels`
						: null,
					listed.length === 2
						? listed
								.map(({ label }, index) =>
									index === 0 ? label : label.toLowerCase(),
								)
								.join(" / ")
						: null,
					...getMediaSpecs(mapping, pricing)
						.filter(({ id }) =>
							kind === "video"
								? id === "length" || (id === "audio" && listed.length === 1)
								: id === "reference_images",
						)
						.map(({ label }) => label),
					estimated ? "estimate" : null,
				].filter((part): part is string => part !== null);
	return (
		<div className="flex flex-col items-end gap-0.5">
			<div className="flex flex-wrap items-baseline justify-end gap-x-4 gap-y-0.5 tabular-nums">
				{spansOptions && (
					<MediaPriceSpan
						prices={rows.flatMap(({ prices }) => prices)}
						digits={digits}
					/>
				)}
				{rows.length === 0
					? tokenRates
							.filter(({ id }) => !id.startsWith("cached_"))
							.map(({ id, label, price }) => (
								<span key={id} className="whitespace-nowrap">
									<span className="mr-1.5 font-sans text-xs text-muted-foreground">
										{label}
									</span>
									<MediaPriceValue price={price} digits={4} />
								</span>
							))
					: !spansOptions &&
						rows.map((row) => (
							<span key={row.id} className="whitespace-nowrap">
								<span className="mr-1.5 font-sans text-xs text-muted-foreground">
									{row.label}
								</span>
								{listed.map((column, index) => {
									const price = row.prices[columns.indexOf(column)];
									return (
										<span key={column.id}>
											{index > 0 && (
												<span className="text-muted-foreground"> / </span>
											)}
											{price ? (
												<MediaPriceValue price={price} digits={digits} fixed />
											) : (
												"—"
											)}
										</span>
									);
								})}
							</span>
						))}
				{rows.length > 0 && (
					<span className="font-sans text-xs text-muted-foreground">
						{kind === "video" ? "per sec" : "per image"}
					</span>
				)}
			</div>
			<div className="font-sans text-[11px] text-muted-foreground">
				{caption.join(" · ")}
			</div>
		</div>
	);
}
