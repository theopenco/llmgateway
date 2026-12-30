"use client";

import { useQueryClient } from "@tanstack/react-query";
import { format, formatDistanceToNowStrict, isPast, parseISO } from "date-fns";
import { AlarmClock, ExternalLink, Plus, Search, Upload } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useApi } from "@/lib/fetch-client";
import {
	CHANNELS,
	channelLabel,
	formatAudience,
	type GrowthCampaign,
	type GrowthChannel,
	type GrowthStatus,
	parseProspectCsv,
	STATUSES,
} from "@/lib/growth";
import { cn } from "@/lib/utils";

import { GrowthProspectSheet } from "./growth-prospect-sheet";
import { GrowthLoadError, GrowthShell } from "./growth-shell";
import { StatusPill } from "./growth-status-pill";

const selectClass =
	"h-9 rounded-md border border-border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

function FollowUp({ value }: { value: string | null }) {
	if (!value) {
		return <span className="text-muted-foreground">—</span>;
	}
	const date = parseISO(value);
	const overdue = isPast(date);
	return (
		<span
			className={cn(
				"whitespace-nowrap",
				overdue
					? "font-medium text-rose-600 dark:text-rose-400"
					: "text-muted-foreground",
			)}
		>
			{overdue ? "due " : "in "}
			{formatDistanceToNowStrict(date)}
			{overdue ? " ago" : ""}
		</span>
	);
}

function CampaignSelect({
	campaigns,
	channel,
	value,
	onChange,
}: {
	campaigns: GrowthCampaign[];
	channel: GrowthChannel;
	value: string;
	onChange: (value: string) => void;
}) {
	const options = campaigns.filter((campaign) => campaign.channel === channel);
	return (
		<select
			className={selectClass}
			value={value}
			onChange={(event) => onChange(event.target.value)}
		>
			<option value="">No campaign</option>
			{options.map((campaign) => (
				<option key={campaign.id} value={campaign.id}>
					{campaign.name}
				</option>
			))}
		</select>
	);
}

function AddProspectDialog({
	open,
	onOpenChange,
	campaigns,
	defaultChannel,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	campaigns: GrowthCampaign[];
	defaultChannel: GrowthChannel;
}) {
	const $api = useApi();
	const queryClient = useQueryClient();
	const [channel, setChannel] = useState<GrowthChannel>(defaultChannel);
	const [campaignId, setCampaignId] = useState("");
	const [form, setForm] = useState({
		name: "",
		url: "",
		contactName: "",
		contactEmail: "",
		audienceSize: "",
		notes: "",
	});
	const create = $api.useMutation("post", "/admin/growth/prospects", {
		meta: { errorMessage: "Could not add the target" },
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: ["get", "/admin/growth/prospects"],
			});
			toast.success("Target added");
			onOpenChange(false);
		},
	});
	const field = (key: keyof typeof form) => ({
		value: form[key],
		onChange: (event: { target: { value: string } }) =>
			setForm((current) => ({ ...current, [key]: event.target.value })),
	});
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>Add a target</DialogTitle>
					<DialogDescription>
						A company, newsletter, podcast, directory or community to reach out
						to.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-3 sm:grid-cols-2">
					<div className="grid gap-1.5">
						<Label>Channel</Label>
						<select
							className={selectClass}
							value={channel}
							onChange={(event) => {
								setChannel(event.target.value as GrowthChannel);
								// Campaigns belong to one channel.
								setCampaignId("");
							}}
						>
							{CHANNELS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</div>
					<div className="grid gap-1.5">
						<Label>Campaign</Label>
						<CampaignSelect
							campaigns={campaigns}
							channel={channel}
							value={campaignId}
							onChange={setCampaignId}
						/>
					</div>
					<div className="grid gap-1.5 sm:col-span-2">
						<Label htmlFor="gp-name">Name</Label>
						<Input
							id="gp-name"
							placeholder="Acme, TLDR AI, r/LocalLLaMA…"
							{...field("name")}
						/>
					</div>
					<div className="grid gap-1.5 sm:col-span-2">
						<Label htmlFor="gp-url">Website</Label>
						<Input id="gp-url" placeholder="https://" {...field("url")} />
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor="gp-contact">Contact name</Label>
						<Input id="gp-contact" {...field("contactName")} />
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor="gp-email">Contact email</Label>
						<Input id="gp-email" type="email" {...field("contactEmail")} />
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor="gp-aud">Audience</Label>
						<Input
							id="gp-aud"
							type="number"
							min={0}
							placeholder="Subscribers"
							{...field("audienceSize")}
						/>
					</div>
					<div className="grid gap-1.5 sm:col-span-2">
						<Label htmlFor="gp-notes">Notes</Label>
						<Textarea id="gp-notes" rows={2} {...field("notes")} />
					</div>
				</div>
				<DialogFooter>
					<Button
						disabled={!form.name.trim() || create.isPending}
						onClick={() =>
							create.mutate({
								body: {
									channel,
									campaignId: campaignId || null,
									name: form.name.trim(),
									url: form.url.trim() || null,
									contactName: form.contactName.trim() || null,
									contactEmail: form.contactEmail.trim() || null,
									audienceSize: form.audienceSize
										? Number(form.audienceSize)
										: null,
									notes: form.notes.trim() || null,
								},
							})
						}
					>
						Add target
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function ImportDialog({
	open,
	onOpenChange,
	campaigns,
	defaultChannel,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	campaigns: GrowthCampaign[];
	defaultChannel: GrowthChannel;
}) {
	const $api = useApi();
	const queryClient = useQueryClient();
	const [channel, setChannel] = useState<GrowthChannel>(defaultChannel);
	const [campaignId, setCampaignId] = useState("");
	const [text, setText] = useState("");
	const parsed = useMemo(() => parseProspectCsv(text), [text]);
	const importRows = $api.useMutation(
		"post",
		"/admin/growth/prospects/import",
		{
			meta: { errorMessage: "Import failed" },
			onSuccess: async (result) => {
				await queryClient.invalidateQueries({
					queryKey: ["get", "/admin/growth/prospects"],
				});
				toast.success(
					`Imported ${result.added}, skipped ${result.skipped} duplicates`,
				);
				onOpenChange(false);
			},
		},
	);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>Import a list</DialogTitle>
					<DialogDescription>
						Paste a CSV with a header row, for example an Apollo or Clay export.
						Recognised columns: company, name, email, website, category,
						subscribers, notes.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-3 sm:grid-cols-2">
					<select
						className={selectClass}
						value={channel}
						onChange={(event) => {
							setChannel(event.target.value as GrowthChannel);
							// Campaigns belong to one channel.
							setCampaignId("");
						}}
					>
						{CHANNELS.map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</select>
					<CampaignSelect
						campaigns={campaigns}
						channel={channel}
						value={campaignId}
						onChange={setCampaignId}
					/>
				</div>
				<Textarea
					rows={10}
					className="font-mono text-xs"
					placeholder={
						"company,full name,email,website,notes\nAcme,Ada Lovelace,ada@acme.io,acme.io,Hiring ML platform engineers"
					}
					value={text}
					onChange={(event) => setText(event.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					{parsed.rows.length} rows ready
					{parsed.dropped
						? `, ${parsed.dropped} without a name or email skipped`
						: ""}
					{parsed.rows.length > 1000
						? ". Only the first 1000 are imported per batch."
						: ""}
				</p>
				<DialogFooter>
					<Button
						disabled={parsed.rows.length === 0 || importRows.isPending}
						onClick={() =>
							importRows.mutate({
								body: {
									channel,
									campaignId: campaignId || null,
									rows: parsed.rows.slice(0, 1000),
								},
							})
						}
					>
						Import {Math.min(parsed.rows.length, 1000)} targets
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function GrowthOutreachView() {
	const $api = useApi();
	const searchParams = useSearchParams();
	const initialChannel = searchParams.get("channel") as GrowthChannel | null;
	const [channel, setChannel] = useState<GrowthChannel | "">(
		CHANNELS.some((c) => c.value === initialChannel) ? initialChannel! : "",
	);
	const [status, setStatus] = useState<GrowthStatus | "">("");
	const [due, setDue] = useState(false);
	const [search, setSearch] = useState("");
	const [query, setQuery] = useState("");
	const [openId, setOpenId] = useState<string | null>(null);
	const [addOpen, setAddOpen] = useState(false);
	const [importOpen, setImportOpen] = useState(false);

	const prospects = $api.useInfiniteQuery(
		"get",
		"/admin/growth/prospects",
		{
			params: {
				query: {
					channel: channel || undefined,
					status: status || undefined,
					due: due ? "true" : undefined,
					search: query || undefined,
				},
			},
		},
		{
			initialPageParam: "",
			pageParamName: "cursor",
			getNextPageParam: (lastPage) => lastPage?.nextCursor ?? undefined,
		},
	);
	const campaigns = $api.useQuery("get", "/admin/growth/campaigns");
	// Replies land in the shared CRM inbox; match them to prospects on open so
	// replied ones leave the follow-up queue.
	const queryClient = useQueryClient();
	const syncReplies = $api.useMutation("post", "/admin/growth/replies/sync", {
		meta: { errorMessage: "Could not check the CRM inbox for replies" },
		onSuccess: async (result) => {
			if (result.matched > 0) {
				toast.success(
					`${result.matched} new ${result.matched === 1 ? "reply" : "replies"} found in the CRM inbox`,
				);
				await queryClient.invalidateQueries({
					queryKey: ["get", "/admin/growth/prospects"],
				});
			}
			for (const error of result.errors) {
				toast.error(`${error.mailbox}: ${error.message}`);
			}
		},
	});
	const { mutate: runReplySync } = syncReplies;
	useEffect(() => {
		runReplySync({});
	}, [runReplySync]);
	const campaignList = campaigns.data?.campaigns ?? [];
	const campaignName = new Map(campaignList.map((c) => [c.id, c.name]));
	// Counts are the same on every page; the first one carries them.
	const data = prospects.data?.pages[0];
	const rows = useMemo(() => {
		const seen = new Set<string>();
		return (prospects.data?.pages ?? [])
			.flatMap((page) => page.prospects)
			.filter((row) => {
				if (seen.has(row.id)) {
					return false;
				}
				seen.add(row.id);
				return true;
			});
	}, [prospects.data]);
	const openIndex = rows.findIndex((row) => row.id === openId);
	// The next target in the current list that can still be emailed.
	const nextId =
		openIndex === -1
			? null
			: (rows
					.slice(openIndex + 1)
					.find(
						(row) =>
							row.contactEmail &&
							!["won", "lost", "bounced", "unsubscribed"].includes(row.status),
					)?.id ?? null);
	const total = Object.values(data?.statusCounts ?? {}).reduce(
		(sum, n) => sum + n,
		0,
	);

	return (
		<GrowthShell
			title="Outreach"
			description="Every company, newsletter, podcast, directory and community we are working, with the follow-ups that are due."
			actions={
				<>
					<Button
						variant="outline"
						size="sm"
						onClick={() => setImportOpen(true)}
					>
						<Upload className="mr-1.5 h-4 w-4" /> Import CSV
					</Button>
					<Button size="sm" onClick={() => setAddOpen(true)}>
						<Plus className="mr-1.5 h-4 w-4" /> Add target
					</Button>
				</>
			}
		>
			<div className="flex flex-wrap gap-1.5">
				{[{ value: "" as const, label: "All channels" }, ...CHANNELS].map(
					(option) => (
						<button
							key={option.value || "all"}
							type="button"
							onClick={() => setChannel(option.value)}
							className={cn(
								"rounded-full border px-3 py-1 text-xs transition-colors",
								channel === option.value
									? "border-foreground bg-foreground text-background"
									: "border-border text-muted-foreground hover:text-foreground",
							)}
						>
							{option.label}
						</button>
					),
				)}
			</div>

			{data && (data.dueNow > 0 || due) ? (
				<button
					type="button"
					onClick={() => setDue((value) => !value)}
					className={cn(
						"flex items-center justify-between gap-3 rounded-lg border p-3 text-left text-sm transition-colors",
						due
							? "border-rose-500/60 bg-rose-500/10"
							: "border-rose-500/30 bg-rose-500/5 hover:bg-rose-500/10",
					)}
				>
					<span className="flex items-center gap-2 font-medium">
						<AlarmClock className="h-4 w-4 text-rose-600" />
						{data.dueNow === 0
							? "No follow-ups due"
							: `${data.dueNow} follow-up${data.dueNow === 1 ? "" : "s"} due`}
					</span>
					<span className="text-xs text-muted-foreground">
						{due ? "Show all" : "Show only due"}
					</span>
				</button>
			) : null}

			<div className="flex flex-wrap items-center gap-2">
				<div className="flex flex-wrap gap-1">
					<button
						type="button"
						onClick={() => setStatus("")}
						className={cn(
							"rounded-md px-2.5 py-1 text-xs",
							status === "" ? "bg-muted font-medium" : "text-muted-foreground",
						)}
					>
						All <span className="tabular-nums">{total}</span>
					</button>
					{STATUSES.map((option) => (
						<button
							key={option.value}
							type="button"
							onClick={() => setStatus(option.value)}
							className={cn(
								"rounded-md px-2.5 py-1 text-xs",
								status === option.value
									? "bg-muted font-medium"
									: "text-muted-foreground",
							)}
						>
							{option.label}{" "}
							<span className="tabular-nums">
								{data?.statusCounts[option.value] ?? 0}
							</span>
						</button>
					))}
				</div>
				<form
					className="relative ml-auto w-full sm:w-64"
					onSubmit={(event) => {
						event.preventDefault();
						setQuery(search.trim());
					}}
				>
					<Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
					<Input
						className="pl-9"
						placeholder="Search name or contact"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
				</form>
			</div>

			<div className="overflow-x-auto rounded-lg border border-border/60 bg-card">
				<table className="w-full text-sm">
					<thead className="text-left text-[11px] uppercase tracking-wider text-muted-foreground">
						<tr className="border-b border-border/60">
							<th className="px-4 py-2.5 font-medium">Target</th>
							<th className="px-4 py-2.5 font-medium">Channel</th>
							<th className="px-4 py-2.5 font-medium">Contact</th>
							<th className="px-4 py-2.5 text-right font-medium">Audience</th>
							<th className="px-4 py-2.5 font-medium">Status</th>
							<th className="px-4 py-2.5 text-right font-medium">Step</th>
							<th className="px-4 py-2.5 font-medium">Follow-up</th>
							<th className="px-4 py-2.5 font-medium">Last touch</th>
						</tr>
					</thead>
					<tbody>
						{prospects.isLoading ? (
							Array.from({ length: 6 }).map((_, index) => (
								<tr key={index}>
									<td colSpan={8} className="px-4 py-2">
										<Skeleton className="h-6" />
									</td>
								</tr>
							))
						) : prospects.isError || !data ? (
							<tr>
								<td colSpan={8} className="p-4">
									<GrowthLoadError
										title="Targets failed to load"
										error={prospects.error}
										retrying={prospects.isFetching}
										onRetry={() => void prospects.refetch()}
									/>
								</td>
							</tr>
						) : rows.length === 0 ? (
							<tr>
								<td
									colSpan={8}
									className="px-4 py-12 text-center text-sm text-muted-foreground"
								>
									No targets here yet. Load a playbook from Campaigns &
									playbooks, import a CSV, or add one by hand.
								</td>
							</tr>
						) : (
							rows.map((row) => (
								<tr
									key={row.id}
									onClick={() => setOpenId(row.id)}
									className="cursor-pointer border-t border-border/40 hover:bg-muted/40"
								>
									<td className="max-w-[280px] px-4 py-2.5">
										<div className="flex items-center gap-1.5">
											<button
												type="button"
												onClick={(event) => {
													event.stopPropagation();
													setOpenId(row.id);
												}}
												className="truncate rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
											>
												{row.name}
											</button>
											{row.url ? (
												<a
													href={row.url}
													target="_blank"
													rel="noopener noreferrer"
													onClick={(event) => event.stopPropagation()}
													className="shrink-0 text-muted-foreground hover:text-foreground"
													aria-label={`Open ${row.name}`}
												>
													<ExternalLink className="h-3.5 w-3.5" />
												</a>
											) : null}
										</div>
										<span className="block truncate text-xs text-muted-foreground">
											{[
												row.category,
												row.campaignId
													? campaignName.get(row.campaignId)
													: null,
											]
												.filter(Boolean)
												.join(" · ") || "—"}
										</span>
									</td>
									<td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
										{channelLabel(row.channel, true)}
									</td>
									<td className="max-w-[220px] px-4 py-2.5">
										<span className="block truncate">
											{row.contactName ?? "—"}
										</span>
										<span className="block truncate text-xs text-muted-foreground">
											{row.contactEmail ?? ""}
										</span>
									</td>
									<td className="px-4 py-2.5 text-right tabular-nums">
										{formatAudience(row.audienceSize)}
									</td>
									<td className="px-4 py-2.5">
										<StatusPill status={row.status} />
									</td>
									<td className="px-4 py-2.5 text-right tabular-nums text-muted-foreground">
										{row.sequenceStep}
									</td>
									<td className="px-4 py-2.5 text-xs">
										<FollowUp value={row.nextFollowUpAt} />
									</td>
									<td className="whitespace-nowrap px-4 py-2.5 text-xs text-muted-foreground">
										{row.lastContactedAt
											? format(parseISO(row.lastContactedAt), "MMM d")
											: "—"}
									</td>
								</tr>
							))
						)}
					</tbody>
				</table>
			</div>
			{data && rows.length > 0 ? (
				<div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
					<span className="tabular-nums">
						Showing {rows.length.toLocaleString()} of{" "}
						{data.total.toLocaleString()}
					</span>
					{prospects.hasNextPage ? (
						<Button
							variant="outline"
							size="sm"
							disabled={prospects.isFetchingNextPage}
							onClick={() => void prospects.fetchNextPage()}
						>
							{prospects.isFetchingNextPage ? "Loading…" : "Load more"}
						</Button>
					) : null}
				</div>
			) : null}

			<AddProspectDialog
				key={`add-${String(addOpen)}`}
				open={addOpen}
				onOpenChange={setAddOpen}
				campaigns={campaignList}
				defaultChannel={channel || "cold_email"}
			/>
			<ImportDialog
				key={`import-${String(importOpen)}`}
				open={importOpen}
				onOpenChange={setImportOpen}
				campaigns={campaignList}
				defaultChannel={channel || "cold_email"}
			/>
			<GrowthProspectSheet
				prospectId={openId}
				onClose={() => setOpenId(null)}
				onNext={nextId ? () => setOpenId(nextId) : undefined}
			/>
		</GrowthShell>
	);
}
