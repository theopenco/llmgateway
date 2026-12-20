"use client";

import { format, formatDistanceToNowStrict } from "date-fns";
import { ShieldAlert } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { useApi } from "@/lib/fetch-client";

import { formatNumber } from "@llmgateway/shared/number-format";

type Days = "1" | "7" | "30" | "90";
type Tier =
	"hash_csam" | "hash_other" | "hash_log_only" | "media_classifier" | "text";

const PERIODS: { value: Days; label: string }[] = [
	{ value: "1", label: "24h" },
	{ value: "7", label: "7d" },
	{ value: "30", label: "30d" },
	{ value: "90", label: "90d" },
];

// `rebuilt`: what the backfill restores for hours before live counting;
// null when it restores nothing.
const TIERS: {
	tier: Tier;
	title: string;
	note: string;
	rebuilt: string | null;
}[] = [
	{
		tier: "hash_csam",
		title: "Known-CSAM list match",
		note: "Most severe. Confirmed: the service vouches for the list.",
		rebuilt: "matches that opened a review case",
	},
	{
		tier: "hash_other",
		title: "Other list match",
		note: "Block and review; not reportable on the match alone.",
		rebuilt: "matches that opened a review case",
	},
	{
		tier: "hash_log_only",
		title: "List hit, log-only",
		note: "Reported by the service but not enforced.",
		rebuilt: null,
	},
	{
		tier: "media_classifier",
		title: "Image or video safety classifier",
		note: "A suspicion, no list match.",
		rebuilt: "findings that opened a review case",
	},
	{
		tier: "text",
		title: "Moderation classifier flag",
		note: "Child-safety category from the general moderation classifier, on text or on an image it scored.",
		rebuilt: "flags whose payload was preserved",
	},
];

// One wording per case, shared with the flagged-payloads page.
const TEXT_KINDS: Record<string, string> = {
	text_only: "Text only",
	image_attached: "Text flagged, image attached",
	image_matched: "Image flagged",
	output_generated: "Output generated, not kept",
};

interface Coverage {
	liveSince: string | null;
	backfilledFrom: string | null;
}

function formatHour(iso: string | Date): string {
	return format(new Date(iso), "PP p");
}

/**
 * Whether a tier's total covers the whole period: live counts only exist from
 * `liveSince`, and before it only what the backfill could rebuild.
 */
function tierCoverage(
	rebuilt: string | null,
	from: Date,
	coverage: Coverage,
): { state: "complete" | "partial" | "none"; note: string | null } {
	const live = coverage.liveSince ? new Date(coverage.liveSince) : null;
	if (live && from >= live) {
		return { state: "complete", note: null };
	}
	if (!rebuilt) {
		return live
			? { state: "partial", note: `Counted since ${formatHour(live)} only.` }
			: { state: "none", note: "Not counted live yet; not rebuilt." };
	}
	const backfill = coverage.backfilledFrom
		? new Date(coverage.backfilledFrom)
		: null;
	if (!backfill) {
		return live
			? { state: "partial", note: `No data before ${formatHour(live)}.` }
			: { state: "none", note: null };
	}
	const before = live ? `Before ${formatHour(live)}` : "So far";
	const gap = backfill > from ? `; no data before ${formatHour(backfill)}` : "";
	return { state: "partial", note: `${before}: only ${rebuilt}${gap}.` };
}

interface TierRow {
	tier: Tier;
	media: string;
	direction: "input" | "output";
	kind: string;
	source: string;
	matchType: string;
	confirmed: boolean;
	action: "blocked" | "logged" | "log_only";
	count: number;
}

function detailLabel(row: TierRow): string {
	if (row.tier === "text") {
		return TEXT_KINDS[row.kind] ?? (row.kind || "Unknown");
	}
	const parts = [
		row.direction === "output" ? "model output" : "customer input",
		row.media,
		row.source || null,
		row.kind || null,
		row.matchType || null,
		row.tier === "hash_csam"
			? row.confirmed
				? "confirmed"
				: "unconfirmed"
			: null,
	].filter(Boolean);
	return parts.join(" · ") || "—";
}

function groupDetails(rows: TierRow[]) {
	const details = new Map<
		string,
		{ label: string; blocked: number; logged: number; logOnly: number }
	>();
	for (const row of rows) {
		const label = detailLabel(row);
		const entry = details.get(label) ?? {
			label,
			blocked: 0,
			logged: 0,
			logOnly: 0,
		};
		if (row.action === "blocked") {
			entry.blocked += row.count;
		} else if (row.action === "logged") {
			entry.logged += row.count;
		} else {
			entry.logOnly += row.count;
		}
		details.set(label, entry);
	}
	const list: {
		label: string;
		blocked: number;
		logged: number;
		logOnly: number;
	}[] = [];
	details.forEach((entry) => list.push(entry));
	return list.sort(
		(a, b) =>
			b.blocked + b.logged + b.logOnly - (a.blocked + a.logged + a.logOnly),
	);
}

/**
 * Child-safety detections by evidence tier, hash matches first and never
 * mixed into classifier or text counts. On an organization page pass orgId.
 */
export function ChildSafetyTiers({ orgId }: { orgId?: string }) {
	const [days, setDays] = useState<Days>("7");
	const $api = useApi();
	const { data, isPending, isError, refetch } = $api.useQuery(
		"get",
		"/admin/content-filter/child-safety-stats",
		{ params: { query: { days, ...(orgId ? { orgId } : {}) } } },
		{ staleTime: 0 },
	);

	return (
		<Card id="child-safety-tiers" className="min-w-0">
			<CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
				<div className="space-y-1">
					<CardTitle className="flex items-center gap-2">
						<ShieldAlert className="h-5 w-5" />
						Child-safety detections by evidence
					</CardTitle>
					<CardDescription>
						Hash-list matches are counted on their own, apart from classifier
						and text flags.
					</CardDescription>
				</div>
				<div className="flex gap-1" role="group" aria-label="Period">
					{PERIODS.map((period) => (
						<Button
							key={period.value}
							size="sm"
							variant={days === period.value ? "default" : "outline"}
							onClick={() => setDays(period.value)}
							aria-pressed={days === period.value}
						>
							{period.label}
						</Button>
					))}
				</div>
			</CardHeader>
			<CardContent className="min-w-0 space-y-6">
				{isPending ? (
					<p className="text-sm text-muted-foreground">Loading…</p>
				) : isError || !data ? (
					<div role="alert" className="text-sm">
						Could not load child-safety stats.{" "}
						<Button size="sm" variant="link" onClick={() => void refetch()}>
							Retry
						</Button>
					</div>
				) : (
					<>
						<CoverageNotice
							from={new Date(data.from)}
							coverage={data.coverage}
						/>
						<HashTrack hashMatches={data.hashMatches} />
						<div className="grid gap-4 md:grid-cols-2">
							{TIERS.map(({ tier, title, note, rebuilt }) => {
								const rows = (data.tiers as TierRow[]).filter(
									(row) => row.tier === tier,
								);
								const total = rows.reduce((sum, row) => sum + row.count, 0);
								const covered = tierCoverage(
									rebuilt,
									new Date(data.from),
									data.coverage,
								);
								const logOnly = tier === "hash_log_only";
								return (
									<div
										key={tier}
										className={
											tier === "hash_csam"
												? "min-w-0 rounded-md border border-destructive/50 p-3"
												: "min-w-0 rounded-md border p-3"
										}
									>
										<div className="flex items-baseline justify-between gap-2">
											<h3 className="text-sm font-medium">{title}</h3>
											{covered.state === "none" && total === 0 ? (
												<span className="text-sm text-muted-foreground">
													No data
												</span>
											) : (
												<span className="flex items-baseline gap-2">
													{covered.state === "complete" ? null : (
														<Badge variant="outline">partial</Badge>
													)}
													<span className="text-lg font-semibold tabular-nums">
														{formatNumber(total)}
													</span>
												</span>
											)}
										</div>
										<p className="text-xs text-muted-foreground">{note}</p>
										{covered.note ? (
											<p className="text-xs text-muted-foreground">
												{covered.note}
											</p>
										) : null}
										{rows.length > 0 ? (
											<Table className="mt-2">
												<TableHeader>
													<TableRow>
														<TableHead>Detail</TableHead>
														{logOnly ? (
															<TableHead className="text-right">
																Log-only
															</TableHead>
														) : (
															<>
																<TableHead className="text-right">
																	Blocked
																</TableHead>
																<TableHead className="text-right">
																	Logged
																</TableHead>
															</>
														)}
													</TableRow>
												</TableHeader>
												<TableBody>
													{groupDetails(rows).map((detail) => (
														<TableRow key={detail.label}>
															<TableCell className="whitespace-normal break-words text-xs">
																{detail.label}
															</TableCell>
															{logOnly ? (
																<TableCell className="text-right tabular-nums">
																	{formatNumber(detail.logOnly)}
																</TableCell>
															) : (
																<>
																	<TableCell className="text-right tabular-nums">
																		{formatNumber(detail.blocked)}
																	</TableCell>
																	<TableCell className="text-right tabular-nums">
																		{formatNumber(detail.logged)}
																	</TableCell>
																</>
															)}
														</TableRow>
													))}
												</TableBody>
											</Table>
										) : null}
									</div>
								);
							})}
						</div>
						{orgId ? null : (
							<OrganizationTable
								organizations={data.organizations}
								truncated={data.organizationsTruncated}
								complete={
									tierCoverage(null, new Date(data.from), data.coverage)
										.state === "complete"
								}
							/>
						)}
					</>
				)}
			</CardContent>
		</Card>
	);
}

function CoverageNotice({
	from,
	coverage,
}: {
	from: Date;
	coverage: Coverage;
}) {
	if (tierCoverage(null, from, coverage).state === "complete") {
		return null;
	}
	return (
		<p role="note" className="rounded-md border border-dashed p-3 text-xs">
			{coverage.liveSince
				? `Live counting started ${formatHour(coverage.liveSince)}.`
				: "Live counting has recorded nothing yet."}{" "}
			{coverage.backfilledFrom
				? `Earlier hours, from ${formatHour(coverage.backfilledFrom)}, hold only what the backfill rebuilt from review cases and preserved payloads: log-only list hits, text flags that were not preserved and classifier findings that opened no case are missing there.`
				: "Earlier hours have no data."}
		</p>
	);
}

interface HashMatches {
	knownCsam: { images: number; unreported: number };
	otherLists: { images: number };
	unreviewedImages: number;
	oldestUnreviewedAt: string | null;
	items: {
		hitId: string;
		createdAt: string;
		organizationId: string;
		organizationName: string | null;
		trigger: string;
		caseId: string;
		caseStatus: string;
		matches: {
			lists: string[];
			matchType: string | null;
			confirmed: boolean | null;
		}[];
		flaggedPayloadId: string | null;
		viewed: boolean;
		reportedAt: string | null;
	}[];
}

function HashTrack({ hashMatches }: { hashMatches: HashMatches }) {
	const { knownCsam } = hashMatches;
	return (
		<section aria-labelledby="hash-track" className="min-w-0 space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<h3 id="hash-track" className="text-sm font-medium">
					Hash matches on review cases
				</h3>
				<Badge variant={knownCsam.images > 0 ? "destructive" : "outline"}>
					{formatNumber(knownCsam.images)} known-CSAM{" "}
					{knownCsam.images === 1 ? "image" : "images"}
				</Badge>
				<Badge variant={knownCsam.unreported > 0 ? "destructive" : "outline"}>
					{formatNumber(knownCsam.unreported)} known-CSAM unreported
				</Badge>
				<Badge variant="outline">
					{formatNumber(hashMatches.otherLists.images)} other-list{" "}
					{hashMatches.otherLists.images === 1 ? "image" : "images"}
				</Badge>
				<Badge variant="outline">
					{formatNumber(hashMatches.unreviewedImages)} on open cases
				</Badge>
				{hashMatches.oldestUnreviewedAt ? (
					<span className="text-xs text-muted-foreground">
						oldest unreviewed{" "}
						{formatDistanceToNowStrict(
							new Date(hashMatches.oldestUnreviewedAt),
						)}{" "}
						ago
					</span>
				) : null}
			</div>
			<p className="text-xs text-muted-foreground">
				Counted in matched images. Other-list matches are not reportable on the
				match alone.
			</p>
			{hashMatches.items.length > 0 ? (
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Detected</TableHead>
							<TableHead>Organization</TableHead>
							<TableHead>List</TableHead>
							<TableHead>Match</TableHead>
							<TableHead>Case</TableHead>
							<TableHead>Viewed</TableHead>
							<TableHead>Reported</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{hashMatches.items.map((item) => (
							<TableRow key={item.hitId}>
								<TableCell className="whitespace-nowrap text-xs">
									{formatDistanceToNowStrict(new Date(item.createdAt))} ago
								</TableCell>
								<TableCell className="text-xs">
									<Link
										href={`/organizations/${item.organizationId}`}
										className="underline-offset-2 hover:underline"
									>
										{item.organizationName ?? item.organizationId}
									</Link>
								</TableCell>
								<TableCell className="text-xs">
									{item.matches.map((match, index) => (
										<div key={index}>{match.lists.join(", ") || "—"}</div>
									))}
								</TableCell>
								<TableCell className="text-xs">
									{item.matches.map((match, index) => (
										<div key={index}>
											{match.matchType ?? "—"} ·{" "}
											{match.confirmed === null
												? "not recorded"
												: match.confirmed
													? "confirmed"
													: "unconfirmed"}
										</div>
									))}
								</TableCell>
								<TableCell className="text-xs">
									<Link
										href={`/content-filter/child-safety-review/${item.caseId}`}
										className="underline-offset-2 hover:underline"
									>
										{item.caseStatus}
									</Link>
								</TableCell>
								<TableCell className="text-xs">
									{item.flaggedPayloadId
										? item.viewed
											? "Yes"
											: "No"
										: "Not preserved"}
								</TableCell>
								<TableCell className="text-xs">
									{item.reportedAt ? "Yes" : "No"}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			) : (
				<p className="text-xs text-muted-foreground">
					No hash matches in this period.
				</p>
			)}
		</section>
	);
}

interface OrganizationRow {
	organizationId: string;
	organizationName: string | null;
	hashCsam: number;
	hashOther: number;
	hashLogOnly: number;
	mediaClassifier: number;
	text: number;
}

function OrganizationTable({
	organizations,
	truncated,
	complete,
}: {
	organizations: OrganizationRow[];
	truncated: boolean;
	/** Live counts cover the whole period. */
	complete: boolean;
}) {
	if (organizations.length === 0) {
		return (
			<p className="text-xs text-muted-foreground">
				{complete
					? "No child-safety detections in this period."
					: "No child-safety detections recorded in this period; see the coverage note above."}
			</p>
		);
	}
	return (
		<section aria-labelledby="child-safety-orgs" className="min-w-0 space-y-2">
			<h3 id="child-safety-orgs" className="text-sm font-medium">
				By organization (hash matches first)
			</h3>
			{truncated ? (
				<p className="text-xs text-muted-foreground">
					Showing the first {organizations.length} organizations; more had
					detections in this period.
				</p>
			) : null}
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Organization</TableHead>
						<TableHead className="text-right">Known-CSAM list</TableHead>
						<TableHead className="text-right">Other list</TableHead>
						<TableHead className="text-right">Log-only list hit</TableHead>
						<TableHead className="text-right">Image/video classifier</TableHead>
						<TableHead className="text-right">Moderation classifier</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{organizations.map((row) => (
						<TableRow key={row.organizationId}>
							<TableCell className="text-xs">
								<Link
									href={`/organizations/${row.organizationId}#child-safety-tiers`}
									className="underline-offset-2 hover:underline"
								>
									{row.organizationName ?? row.organizationId}
								</Link>
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{row.hashCsam > 0 ? (
									<Badge variant="destructive">
										{formatNumber(row.hashCsam)}
									</Badge>
								) : (
									"0"
								)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatNumber(row.hashOther)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatNumber(row.hashLogOnly)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatNumber(row.mediaClassifier)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatNumber(row.text)}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
		</section>
	);
}
