"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	ArrowRight,
	Check,
	Download,
	Pencil,
	Plus,
	Trash2,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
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
	type GrowthCampaign,
	type GrowthChannel,
	type GrowthPlaybook,
} from "@/lib/growth";
import { cn } from "@/lib/utils";

import { GrowthLoadError, GrowthShell } from "./growth-shell";

type Step = GrowthCampaign["sequence"][number];

const selectClass =
	"h-9 rounded-md border border-border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

const VARIABLES = [
	"firstName",
	"company",
	"name",
	"personalization",
	"link",
	"sender",
];

function useInvalidateCampaigns() {
	const queryClient = useQueryClient();
	return async () => {
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: ["get", "/admin/growth/campaigns"],
			}),
			queryClient.invalidateQueries({
				queryKey: ["get", "/admin/growth/prospects"],
			}),
		]);
	};
}

function PlaybookCard({ playbook }: { playbook: GrowthPlaybook }) {
	const $api = useApi();
	const invalidate = useInvalidateCampaigns();
	const load = $api.useMutation("post", "/admin/growth/playbooks/{key}/load", {
		meta: { errorMessage: "Could not load the playbook" },
		onSuccess: async (result) => {
			await invalidate();
			toast.success(
				result.added
					? `Loaded ${result.added} targets`
					: "Playbook is up to date",
			);
		},
	});
	const loaded = playbook.loadedCampaignId !== null;
	return (
		<div className="flex flex-col gap-3 rounded-lg border border-border/60 bg-card p-4">
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<p className="text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
						{channelLabel(playbook.channel, true)}
					</p>
					<p className="font-medium">{playbook.name}</p>
				</div>
				{loaded ? (
					<span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-300">
						<Check className="h-3 w-3" /> Loaded
					</span>
				) : null}
			</div>
			<p className="flex-1 text-sm text-muted-foreground">{playbook.goal}</p>
			<p className="text-xs text-muted-foreground">
				{playbook.targetCount > 0
					? `${playbook.targetCount} curated targets`
					: "Bring your own list (CSV import)"}
				{playbook.steps > 0
					? ` · ${playbook.steps}-step email sequence`
					: " · checklist, no emails"}
			</p>
			<div className="flex gap-2">
				<Button
					size="sm"
					variant={loaded ? "outline" : "default"}
					disabled={load.isPending}
					onClick={() =>
						load.mutate({ params: { path: { key: playbook.key } } })
					}
				>
					<Download className="mr-1.5 h-4 w-4" />{" "}
					{loaded ? "Sync targets" : "Load playbook"}
				</Button>
				{loaded ? (
					<Button size="sm" variant="ghost" asChild>
						<Link href={`/growth/outreach?channel=${playbook.channel}`}>
							Work it <ArrowRight className="ml-1 h-4 w-4" />
						</Link>
					</Button>
				) : null}
			</div>
		</div>
	);
}

function SequenceEditor({
	campaign,
	open,
	onOpenChange,
}: {
	campaign: GrowthCampaign | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const $api = useApi();
	const invalidate = useInvalidateCampaigns();
	const [name, setName] = useState(campaign?.name ?? "");
	const [channel, setChannel] = useState<GrowthChannel>(
		campaign?.channel ?? "cold_email",
	);
	const [goal, setGoal] = useState(campaign?.goal ?? "");
	const [utm, setUtm] = useState(campaign?.utmCampaign ?? "");
	const [steps, setSteps] = useState<Step[]>(
		campaign?.sequence ?? [
			{
				delayDays: 0,
				subject: "",
				body: "Hi {{firstName}},\n\n{{personalization}}\n\n\n\n{{sender}}",
			},
		],
	);
	const done = async () => {
		await invalidate();
		toast.success("Campaign saved");
		onOpenChange(false);
	};
	const create = $api.useMutation("post", "/admin/growth/campaigns", {
		meta: { errorMessage: "Could not create the campaign" },
		onSuccess: done,
	});
	const update = $api.useMutation("patch", "/admin/growth/campaigns/{id}", {
		meta: { errorMessage: "Could not save the campaign" },
		onSuccess: done,
	});
	const setStep = (index: number, patch: Partial<Step>) =>
		setSteps((current) =>
			current.map((step, i) => (i === index ? { ...step, ...patch } : step)),
		);
	const valid =
		name.trim() &&
		steps.every((step) => step.subject.trim() && step.body.trim());
	const body = {
		name: name.trim(),
		channel,
		goal: goal.trim() || null,
		utmCampaign: utm.trim() || null,
		sequence: steps,
	};
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
				<DialogHeader>
					<DialogTitle>
						{campaign ? "Edit campaign" : "New campaign"}
					</DialogTitle>
					<DialogDescription>
						Variables: {VARIABLES.map((v) => `{{${v}}}`).join(" ")}. Each step
						waits its delay after the previous send.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-3 sm:grid-cols-2">
					<div className="grid gap-1.5">
						<Label>Name</Label>
						<Input
							value={name}
							onChange={(event) => setName(event.target.value)}
						/>
					</div>
					<div className="grid gap-1.5">
						<Label>Channel</Label>
						<select
							className={selectClass}
							value={channel}
							onChange={(event) =>
								setChannel(event.target.value as GrowthChannel)
							}
						>
							{CHANNELS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</div>
					<div className="grid gap-1.5">
						<Label>Goal</Label>
						<Input
							value={goal}
							onChange={(event) => setGoal(event.target.value)}
						/>
					</div>
					<div className="grid gap-1.5">
						<Label>utm_campaign</Label>
						<Input
							value={utm}
							placeholder="enterprise-outbound"
							onChange={(event) => setUtm(event.target.value)}
						/>
					</div>
				</div>
				<div className="flex flex-col gap-3">
					{steps.map((step, index) => (
						<div
							key={index}
							className="flex flex-col gap-2 rounded-lg border border-border/60 p-3"
						>
							<div className="flex items-center gap-2">
								<span className="text-sm font-medium">Step {index + 1}</span>
								<span className="text-xs text-muted-foreground">wait</span>
								<Input
									type="number"
									min={0}
									className="h-8 w-16"
									value={step.delayDays}
									onChange={(event) =>
										setStep(index, {
											delayDays: Math.max(0, Number(event.target.value) || 0),
										})
									}
								/>
								<span className="text-xs text-muted-foreground">days</span>
								<Button
									size="icon"
									variant="ghost"
									className="ml-auto h-8 w-8"
									aria-label={`Remove step ${index + 1}`}
									onClick={() =>
										setSteps((current) => current.filter((_, i) => i !== index))
									}
								>
									<Trash2 className="h-4 w-4" />
								</Button>
							</div>
							<Input
								placeholder="Subject"
								value={step.subject}
								onChange={(event) =>
									setStep(index, { subject: event.target.value })
								}
							/>
							<Textarea
								rows={7}
								value={step.body}
								onChange={(event) =>
									setStep(index, { body: event.target.value })
								}
							/>
						</div>
					))}
					<Button
						size="sm"
						variant="outline"
						className="self-start"
						disabled={steps.length >= 10}
						onClick={() =>
							setSteps((current) => [
								...current,
								{
									delayDays: 4,
									subject: "",
									body: "Hi {{firstName}},\n\n\n\n{{sender}}",
								},
							])
						}
					>
						<Plus className="mr-1.5 h-4 w-4" /> Add step
					</Button>
				</div>
				<DialogFooter>
					<Button
						disabled={!valid || create.isPending || update.isPending}
						onClick={() =>
							campaign
								? update.mutate({ params: { path: { id: campaign.id } }, body })
								: create.mutate({ body })
						}
					>
						Save campaign
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function CampaignRow({
	campaign,
	onEdit,
}: {
	campaign: GrowthCampaign;
	onEdit: () => void;
}) {
	const $api = useApi();
	const invalidate = useInvalidateCampaigns();
	const update = $api.useMutation("patch", "/admin/growth/campaigns/{id}", {
		meta: { errorMessage: "Could not update the campaign" },
		onSuccess: invalidate,
	});
	const { stats } = campaign;
	const replyRate =
		stats.contacted > 0
			? Math.round((stats.replied / stats.contacted) * 100)
			: null;
	return (
		<tr className="border-t border-border/40">
			<td className="px-4 py-3">
				<p className="font-medium">{campaign.name}</p>
				<p className="text-xs text-muted-foreground">
					{channelLabel(campaign.channel, true)}
					{campaign.sequence.length
						? ` · ${campaign.sequence.length} steps`
						: ""}
					{campaign.utmCampaign ? ` · utm ${campaign.utmCampaign}` : ""}
				</p>
			</td>
			<td className="px-4 py-3 text-right tabular-nums">{stats.prospects}</td>
			<td className="px-4 py-3 text-right tabular-nums">{stats.contacted}</td>
			<td className="px-4 py-3 text-right tabular-nums">
				{replyRate === null ? "—" : `${replyRate}%`}
			</td>
			<td className="px-4 py-3 text-right tabular-nums">{stats.won}</td>
			<td
				className={cn(
					"px-4 py-3 text-right tabular-nums",
					stats.dueNow > 0 && "font-medium text-rose-600",
				)}
			>
				{stats.dueNow}
			</td>
			<td className="px-4 py-3">
				<select
					className={cn(selectClass, "h-8 text-xs")}
					value={campaign.status}
					onChange={(event) =>
						update.mutate({
							params: { path: { id: campaign.id } },
							body: { status: event.target.value as GrowthCampaign["status"] },
						})
					}
				>
					<option value="active">Active</option>
					<option value="paused">Paused</option>
					<option value="done">Done</option>
				</select>
			</td>
			<td className="px-4 py-3 text-right">
				<Button size="sm" variant="ghost" onClick={onEdit}>
					<Pencil className="mr-1.5 h-3.5 w-3.5" /> Sequence
				</Button>
			</td>
		</tr>
	);
}

export function GrowthCampaignsView() {
	const $api = useApi();
	const campaignsQuery = $api.useQuery("get", "/admin/growth/campaigns");
	const { data, isLoading } = campaignsQuery;
	const [editing, setEditing] = useState<GrowthCampaign | null>(null);
	const [editorOpen, setEditorOpen] = useState(false);
	const openEditor = (campaign: GrowthCampaign | null) => {
		setEditing(campaign);
		setEditorOpen(true);
	};
	return (
		<GrowthShell
			title="Campaigns & playbooks"
			description="Ready-made outreach playbooks with curated targets and tested email sequences, plus your own campaigns."
			actions={
				<Button size="sm" onClick={() => openEditor(null)}>
					<Plus className="mr-1.5 h-4 w-4" /> New campaign
				</Button>
			}
		>
			<section className="flex flex-col gap-3">
				<h2 className="text-lg font-semibold">Playbooks</h2>
				{campaignsQuery.isError ? (
					<GrowthLoadError
						title="Campaigns failed to load"
						error={campaignsQuery.error}
						retrying={campaignsQuery.isFetching}
						onRetry={() => void campaignsQuery.refetch()}
					/>
				) : isLoading || !data ? (
					<div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
						{Array.from({ length: 6 }).map((_, index) => (
							<Skeleton key={index} className="h-[180px]" />
						))}
					</div>
				) : (
					<div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
						{data.playbooks.map((playbook) => (
							<PlaybookCard key={playbook.key} playbook={playbook} />
						))}
					</div>
				)}
			</section>
			<section className="flex flex-col gap-3">
				<h2 className="text-lg font-semibold">Campaigns</h2>
				<div className="overflow-x-auto rounded-lg border border-border/60 bg-card">
					<table className="w-full text-sm">
						<thead className="text-left text-[11px] uppercase tracking-wider text-muted-foreground">
							<tr>
								<th className="px-4 py-2.5 font-medium">Campaign</th>
								<th className="px-4 py-2.5 text-right font-medium">Targets</th>
								<th className="px-4 py-2.5 text-right font-medium">
									Contacted
								</th>
								<th className="px-4 py-2.5 text-right font-medium">
									Reply rate
								</th>
								<th className="px-4 py-2.5 text-right font-medium">Won</th>
								<th className="px-4 py-2.5 text-right font-medium">Due</th>
								<th className="px-4 py-2.5 font-medium">Status</th>
								<th className="px-4 py-2.5" />
							</tr>
						</thead>
						<tbody>
							{!data ? (
								<tr>
									<td
										colSpan={8}
										className="px-4 py-10 text-center text-muted-foreground"
									>
										{campaignsQuery.isError
											? "See the error above."
											: "Loading…"}
									</td>
								</tr>
							) : data.campaigns.length === 0 ? (
								<tr>
									<td
										colSpan={8}
										className="px-4 py-10 text-center text-muted-foreground"
									>
										No campaigns yet. Load a playbook above to start.
									</td>
								</tr>
							) : (
								data.campaigns.map((campaign) => (
									<CampaignRow
										key={campaign.id}
										campaign={campaign}
										onEdit={() => openEditor(campaign)}
									/>
								))
							)}
						</tbody>
					</table>
				</div>
			</section>
			<SequenceEditor
				key={`${editing?.id ?? "new"}-${String(editorOpen)}`}
				campaign={editing}
				open={editorOpen}
				onOpenChange={setEditorOpen}
			/>
		</GrowthShell>
	);
}
