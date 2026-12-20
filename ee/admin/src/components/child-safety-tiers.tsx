"use client";

import { formatDistanceToNowStrict } from "date-fns";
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

const TIERS: { tier: Tier; title: string; note: string }[] = [
	{
		tier: "hash_csam",
		title: "Known-CSAM list match",
		note: "Most severe. Confirmed: the service vouches for the list.",
	},
	{
		tier: "hash_other",
		title: "Other list match",
		note: "Block and review; not reportable on the match alone.",
	},
	{
		tier: "hash_log_only",
		title: "List hit, log-only",
		note: "Reported by the service but not enforced.",
	},
	{
		tier: "media_classifier",
		title: "Image or video classifier",
		note: "A suspicion, no list match.",
	},
	{
		tier: "text",
		title: "Text classifier flag",
		note: "Child-safety category on text.",
	},
];

const TEXT_KINDS: Record<string, string> = {
	text_only: "Text only",
	image_attached: "Image attached, not checked for minors",
	image_matched: "Image flagged",
	output_generated: "Output generated, not kept",
};

interface TierRow {
	tier: Tier;
	media: string;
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
						<HashTrack hashMatches={data.hashMatches} />
						<div className="grid gap-4 md:grid-cols-2">
							{TIERS.map(({ tier, title, note }) => {
								const rows = (data.tiers as TierRow[]).filter(
									(row) => row.tier === tier,
								);
								const total = rows.reduce((sum, row) => sum + row.count, 0);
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
											<span className="text-lg font-semibold tabular-nums">
												{formatNumber(total)}
											</span>
										</div>
										<p className="text-xs text-muted-foreground">{note}</p>
										{rows.length > 0 ? (
											<Table className="mt-2">
												<TableHeader>
													<TableRow>
														<TableHead>Detail</TableHead>
														<TableHead className="text-right">
															Blocked
														</TableHead>
														<TableHead className="text-right">Logged</TableHead>
														{tier === "hash_log_only" ? (
															<TableHead className="text-right">
																Log-only
															</TableHead>
														) : null}
													</TableRow>
												</TableHeader>
												<TableBody>
													{groupDetails(rows).map((detail) => (
														<TableRow key={detail.label}>
															<TableCell className="text-xs">
																{detail.label}
															</TableCell>
															<TableCell className="text-right tabular-nums">
																{formatNumber(detail.blocked)}
															</TableCell>
															<TableCell className="text-right tabular-nums">
																{formatNumber(detail.logged)}
															</TableCell>
															{tier === "hash_log_only" ? (
																<TableCell className="text-right tabular-nums">
																	{formatNumber(detail.logOnly)}
																</TableCell>
															) : null}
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
							<OrganizationTable organizations={data.organizations} />
						)}
					</>
				)}
			</CardContent>
		</Card>
	);
}

interface HashMatches {
	total: number;
	unreviewed: number;
	unreported: number;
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
	return (
		<section aria-labelledby="hash-track" className="min-w-0 space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<h3 id="hash-track" className="text-sm font-medium">
					Hash matches
				</h3>
				<Badge variant={hashMatches.total > 0 ? "destructive" : "outline"}>
					{formatNumber(hashMatches.total)} total
				</Badge>
				<Badge variant="outline">
					{formatNumber(hashMatches.unreviewed)} unreviewed
				</Badge>
				<Badge variant="outline">
					{formatNumber(hashMatches.unreported)} unreported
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
}: {
	organizations: OrganizationRow[];
}) {
	if (organizations.length === 0) {
		return (
			<p className="text-xs text-muted-foreground">
				No child-safety detections in this period.
			</p>
		);
	}
	return (
		<section aria-labelledby="child-safety-orgs" className="min-w-0 space-y-2">
			<h3 id="child-safety-orgs" className="text-sm font-medium">
				By organization (hash matches first)
			</h3>
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Organization</TableHead>
						<TableHead className="text-right">Known-CSAM list</TableHead>
						<TableHead className="text-right">Other list</TableHead>
						<TableHead className="text-right">Log-only</TableHead>
						<TableHead className="text-right">Media classifier</TableHead>
						<TableHead className="text-right">Text</TableHead>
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
