import { cn } from "@/lib/utils";

import { MediaPriceHeat, MediaPriceValue } from "@llmgateway/shared/components";
import {
	estimateMediaCost,
	getMediaPriceDigits,
} from "@llmgateway/shared/media-pricing";
import { formatNumber } from "@llmgateway/shared/number-format";

import type { MediaPricingProvider } from "@/lib/media-pricing";
import type {
	MediaPricing,
	MediaPricingColumn,
	MediaPricingRow,
} from "@llmgateway/shared/media-pricing";

/** bg-muted/40 over the page, opaque so a sticky cell hides what scrolls by. */
const HEADER_CLASS =
	"bg-[color-mix(in_oklab,var(--muted)_40%,var(--background))]";

const providerList = new Intl.ListFormat("en-US", { type: "conjunction" });

/** Providers that charge the same, and the price table they share. */
export interface PricingGroup {
	providers: MediaPricingProvider[];
	pricing: MediaPricing;
}

export interface PricingCell {
	group: PricingGroup;
	column: MediaPricingColumn;
	row: MediaPricingRow;
}

export interface CellSelection {
	providerId: string;
	columnId: string;
	rowId: string;
}

/** What the visitor wants to make; each cell fits it to its own limits. */
export interface MediaOrder {
	seconds: number;
	inputVideoSeconds: number;
	inputImages: number;
	count: number;
}

export function groupNames(group: PricingGroup): string {
	return providerList.format(group.providers.map(({ name }) => name));
}

/** Cents once the bill it belongs to reaches a dollar, finer below that. */
export function formatCost(value: number, bill = value): string {
	return `$${value.toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: bill >= 1 ? 2 : bill >= 0.1 ? 3 : 4,
	})}`;
}

export function clipLengths({ group, row }: PricingCell): number[] {
	const { maxAudioSeconds } = group.providers[0];
	return maxAudioSeconds
		? Array.from({ length: maxAudioSeconds }, (_, index) => index + 1)
		: row.seconds;
}

export function priceOrder(cell: PricingCell, order: MediaOrder) {
	const { inputImages } = cell.group.providers[0];
	const lengths = clipLengths(cell);
	const seconds = lengths.reduce(
		(best, length) =>
			Math.abs(length - order.seconds) < Math.abs(best - order.seconds)
				? length
				: best,
		lengths[0] ?? 0,
	);
	const images = Math.min(
		inputImages.max,
		Math.max(inputImages.min, order.inputImages),
	);
	return {
		seconds,
		images,
		cost: estimateMediaCost(
			cell.group.pricing,
			{ row: cell.row, columnId: cell.column.id },
			{
				seconds,
				inputVideoSeconds: order.inputVideoSeconds,
				inputImages: images,
				count: order.count,
			},
		),
	};
}

/** The selected combination, or the closest one, in groups with prices. */
export function resolveCell(
	groups: PricingGroup[],
	selection: CellSelection | null,
): PricingCell {
	const group =
		groups.find(({ providers }) =>
			providers.some(({ id }) => id === selection?.providerId),
		) ?? groups[0];
	const { columns, rows } = group.pricing;
	const offers = (column: MediaPricingColumn, row: MediaPricingRow) =>
		row.prices[columns.indexOf(column)] !== null;
	const offered = columns.filter((column) =>
		rows.some((row) => offers(column, row)),
	);
	const column =
		offered.find(({ id }) => id === selection?.columnId) ?? offered[0];
	const available = rows.filter((row) => offers(column, row));
	const row =
		available.find(({ id }) => id === selection?.rowId) ??
		available.find(({ id }) => id === "720p") ??
		available[0];
	return { group, column, row };
}

/** Token rates side by side, for providers that charge for more than output. */
export function TokenRatesTable({ groups }: { groups: PricingGroup[] }) {
	const labels = new Map(
		groups.flatMap(({ pricing }) =>
			pricing.tokenRates.map(({ id, label }): [string, string] => [id, label]),
		),
	);
	return (
		<div className="relative overflow-x-auto rounded-xl border">
			<table className="w-full text-sm">
				<thead>
					<tr
						className={cn(
							"border-b text-xs text-muted-foreground",
							HEADER_CLASS,
						)}
					>
						<th scope="col" className="px-4 py-2.5 text-left font-medium">
							Token rates
						</th>
						{groups.map((group) => (
							<th
								key={group.providers[0].id}
								scope="col"
								className="px-4 py-2.5 text-right font-medium"
							>
								{groups.length > 1 && `${groupNames(group)}, `}per 1M tokens
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{Array.from(labels, ([id, label]) => (
						<tr key={id} className="border-b last:border-b-0">
							<th scope="row" className="px-4 py-2.5 text-left font-normal">
								{label}
							</th>
							{groups.map(({ providers, pricing }) => {
								const rate = pricing.tokenRates.find(
									(candidate) => candidate.id === id,
								);
								return (
									<td
										key={providers[0].id}
										className="px-4 py-2.5 text-right font-medium tabular-nums"
									>
										{rate ? (
											<MediaPriceValue price={rate.price} digits={4} />
										) : (
											"—"
										)}
									</td>
								);
							})}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

/** Every resolution against every option; picking a price selects it. */
export function RateMatrix({
	modelName,
	groups,
	active,
	order,
	showsTokens,
	onSelect,
}: {
	modelName: string;
	groups: PricingGroup[];
	active: PricingCell;
	order: MediaOrder;
	/** Show the token rates behind the prices. */
	showsTokens: boolean;
	onSelect: (selection: CellSelection) => void;
}) {
	const isVideo = active.group.pricing.kind === "video";
	const digits = showsTokens
		? 2
		: Math.max(...groups.map(({ pricing }) => getMediaPriceDigits(pricing)));
	const shownPrice = (row: MediaPricingRow, index: number) =>
		showsTokens ? row.tokenPrices?.[index] : row.prices[index];
	const highest = Math.max(
		...groups.flatMap(({ pricing }) =>
			pricing.rows.flatMap((row) =>
				row.prices.map((_, index) => shownPrice(row, index)?.price ?? 0),
			),
		),
	);
	const rows = new Map<string, MediaPricingRow>();
	for (const row of groups.flatMap(({ pricing }) => pricing.rows)) {
		const known = rows.get(row.id);
		rows.set(row.id, {
			...row,
			detail: known && known.detail !== row.detail ? null : row.detail,
		});
	}
	const comparesProviders = groups.length > 1;
	const hasOptions = groups.some(({ pricing }) => pricing.columns.length > 1);
	const namesProviders = comparesProviders && !hasOptions;
	const unit = isVideo ? "per second" : "per image";

	return (
		<div className="relative overflow-x-auto rounded-xl border">
			<table className="w-full text-sm">
				<caption className="sr-only">
					{modelName} prices in USD {showsTokens ? "per 1M tokens" : unit}.
					Select a price to estimate its cost.
				</caption>
				<thead className={cn("border-b text-left", HEADER_CLASS)}>
					{comparesProviders && hasOptions && (
						<tr>
							<td className={cn("sticky left-0 z-10", HEADER_CLASS)} />
							{groups.map((group) => (
								<th
									key={group.providers[0].id}
									scope="colgroup"
									colSpan={group.pricing.columns.length}
									className="px-4 pt-3 text-xs font-medium text-muted-foreground"
								>
									{groupNames(group)}
								</th>
							))}
						</tr>
					)}
					<tr>
						<th
							scope="col"
							className={cn(
								"sticky left-0 z-10 px-4 py-3 align-bottom text-xs font-medium text-muted-foreground",
								HEADER_CLASS,
							)}
						>
							{isVideo ? "Resolution" : "Size"}
						</th>
						{groups.flatMap((group) =>
							group.pricing.columns.map((column) => {
								const detail = namesProviders
									? column.label
									: showsTokens && column.billsInputVideo
										? "Input + output tokens"
										: column.detail;
								return (
									<th
										key={`${group.providers[0].id}:${column.id}`}
										scope="col"
										className="min-w-30 px-4 py-3 text-right align-bottom font-medium"
									>
										{namesProviders ? groupNames(group) : column.label}
										{detail && (
											<span className="block text-xs font-normal text-muted-foreground">
												{detail}
											</span>
										)}
									</th>
								);
							}),
						)}
					</tr>
				</thead>
				<tbody>
					{Array.from(rows.values(), (listed) => (
						<tr key={listed.id} className="border-b last:border-b-0">
							<th
								scope="row"
								className="sticky left-0 z-10 bg-background px-4 py-2 text-left font-medium"
							>
								{listed.label}
								{listed.detail && (
									<span className="block text-xs font-normal text-muted-foreground">
										{listed.detail}
									</span>
								)}
							</th>
							{groups.flatMap((group) => {
								const { kind, columns } = group.pricing;
								const row = group.pricing.rows.find(
									({ id }) => id === listed.id,
								);
								return columns.map((column, index) => {
									const key = `${group.providers[0].id}:${column.id}`;
									const price = row && shownPrice(row, index);
									if (!row || !price) {
										return (
											<td
												key={key}
												className="px-4 py-2 text-right text-muted-foreground"
											>
												<span aria-hidden="true">—</span>
												<span className="sr-only">Not available</span>
											</td>
										);
									}
									const selected =
										group.pricing === active.group.pricing &&
										column === active.column &&
										row === active.row;
									const { seconds, cost } = priceOrder(
										{ group, column, row },
										order,
									);
									return (
										<td key={key} className="p-1">
											<button
												type="button"
												aria-pressed={selected}
												onClick={() =>
													onSelect({
														providerId: group.providers[0].id,
														columnId: column.id,
														rowId: row.id,
													})
												}
												className={cn(
													"relative flex min-h-13 w-full flex-col items-end justify-center overflow-hidden rounded-lg px-3 py-1.5 tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
													selected
														? "bg-foreground text-background"
														: "hover:bg-muted",
												)}
											>
												{!selected && (
													<MediaPriceHeat
														kind={kind}
														share={highest > 0 ? price.price / highest : 0}
													/>
												)}
												<span className="sr-only">
													{[
														comparesProviders && groupNames(group),
														row.label,
														column.label,
													]
														.filter(Boolean)
														.join(", ")}
													:{" "}
												</span>
												<span className="relative text-base font-semibold leading-tight">
													<MediaPriceValue
														price={price}
														digits={digits}
														fixed
														inherit={selected}
													/>
												</span>
												{cost && order.count > 0 && (
													<span
														className={cn(
															"relative whitespace-nowrap text-xs",
															selected
																? "text-background/75"
																: "text-foreground/70",
														)}
													>
														{isVideo
															? `${formatCost(cost.each)} for ${seconds} s`
															: `${formatCost(cost.total)} for ${formatNumber(order.count)}`}
													</span>
												)}
											</button>
										</td>
									);
								});
							})}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
