"use client";

import { useQueryClient } from "@tanstack/react-query";
import { format, parseISO } from "date-fns";
import {
	Building2,
	Copy,
	ExternalLink,
	Mail,
	MessageSquareReply,
	Send,
	StickyNote,
	Trash2,
} from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import { toast } from "sonner";

import {
	SendGuardOverride,
	sendBlockedReason,
} from "@/components/send-guard-override";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useUser } from "@/hooks/useUser";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";
import {
	channelLabel,
	firstNameOf,
	gmailComposeUrl,
	type GrowthProspectDetail,
	type GrowthStatus,
	renderTemplate,
	STATUSES,
	trackedLink,
	unfilledVariables,
} from "@/lib/growth";
import { mailConfigBlocker } from "@/lib/growth-send-blocker";

import { GrowthLoadError } from "./growth-shell";
import { StatusPill } from "./growth-status-pill";

const selectClass =
	"h-9 w-full rounded-md border border-border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

const TOUCH_LABEL: Record<string, string> = {
	sent: "Sent",
	reply: "Reply",
	note: "Note",
	status: "Status",
};

function useInvalidate() {
	const queryClient = useQueryClient();
	return async () => {
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: ["get", "/admin/growth/prospects"],
			}),
			queryClient.invalidateQueries({
				queryKey: ["get", "/admin/growth/prospects/{id}"],
			}),
			queryClient.invalidateQueries({
				queryKey: ["get", "/admin/growth/campaigns"],
			}),
		]);
	};
}

const CLOSED_STATUSES = new Set(["won", "lost", "bounced", "unsubscribed"]);

function Composer({
	detail,
	onNext,
}: {
	detail: GrowthProspectDetail;
	onNext?: () => void;
}) {
	const { prospect, campaign } = detail;
	const $api = useApi();
	const invalidate = useInvalidate();
	const { user } = useUser();
	const mail = $api.useQuery("get", "/admin/growth/mail");
	const [personalization, setPersonalization] = useState("");
	const [sender, setSender] = useState(user?.name ?? "");
	const [draft, setDraft] = useState<{ subject: string; body: string } | null>(
		null,
	);
	const [confirming, setConfirming] = useState<"send" | "next" | null>(null);
	// Kept for a follow-up "send anyway" after a stale attempt, which needs
	// both the override and force.
	const [overrideReason, setOverrideReason] = useState<string | null>(null);
	const openNextAfterSend = useRef(false);
	// The token from when this step's draft started: a refused send refetches
	// the prospect, and a newer token must not clear the draft it refused.
	const [pinned, setPinned] = useState({
		step: prospect.sequenceStep,
		token: detail.draftToken,
	});
	if (pinned.step !== prospect.sequenceStep) {
		setPinned({ step: prospect.sequenceStep, token: detail.draftToken });
	}
	const draftToken = pinned.token ?? undefined;
	const sequence = campaign?.sequence ?? [];
	const step = sequence[prospect.sequenceStep];
	const context = {
		firstName: firstNameOf(prospect.contactName),
		company: prospect.name,
		name: prospect.name,
		personalization,
		link: trackedLink(prospect.channel, campaign?.utmCampaign ?? null),
		sender: sender || user?.name || null,
	};
	const subject =
		draft?.subject ?? (step ? renderTemplate(step.subject, context) : "");
	const body = draft?.body ?? (step ? renderTemplate(step.body, context) : "");
	const missing = unfilledVariables(`${subject}\n${body}`);
	const config = mail.data;
	const viaCrm = detail.sendsFrom === "crm";
	const sendBlocker = !prospect.contactEmail
		? "Add a contact email to send."
		: CLOSED_STATUSES.has(prospect.status)
			? `This target is ${prospect.status}.`
			: missing.length > 0
				? `Fill in before sending: ${missing.join(", ")}`
				: config
					? mailConfigBlocker(config, {
							viaCrm,
							holdsSlot: detail.pendingSend,
						})
					: null;
	const log = $api.useMutation("post", "/admin/growth/prospects/{id}/touches", {
		meta: { errorMessage: "Could not log the email" },
		onSuccess: async () => {
			await invalidate();
			setPersonalization("");
			setDraft(null);
			setOverrideReason(null);
			send.reset();
			toast.success("Logged. Next follow-up scheduled.");
		},
		// Refused when another admin settled the attempt; show where it is now.
		// Not onError, which would turn off the error toast.
		onSettled: async (_data, error) => {
			if (error) {
				send.reset();
				await invalidate();
			}
		},
	});
	const send = $api.useMutation("post", "/admin/growth/prospects/{id}/send", {
		meta: { errorMessage: "Could not send the email" },
		onSuccess: async (result) => {
			await Promise.all([invalidate(), mail.refetch()]);
			setPersonalization("");
			setDraft(null);
			setOverrideReason(null);
			if (result.warning) {
				toast.warning(result.warning);
			} else {
				toast.success(
					result.mode === "dry_run"
						? "Dry run: recorded as sent, no email went out."
						: `Sent to ${prospect.contactEmail}${result.mode === "gmail" ? " from the CRM inbox" : ""}. Next follow-up scheduled.`,
				);
			}
			if (openNextAfterSend.current) {
				onNext?.();
			}
		},
		// A refused send may mean the target moved on; show where it is now.
		onError: async () => {
			await Promise.all([invalidate(), mail.refetch()]);
		},
	});
	const markSent = (confirmsAttempt?: string, sentTo?: string) =>
		log.mutate({
			params: { path: { id: prospect.id } },
			body: {
				kind: "sent",
				subject: subject || null,
				body: body || null,
				confirmsAttempt,
				sentTo,
				seen: {
					contactEmail: prospect.contactEmail,
					step: prospect.sequenceStep + 1,
					campaignId: prospect.campaignId,
				},
			},
		});
	const sendNow = (next: boolean) => {
		if (confirming !== (next ? "next" : "send")) {
			setConfirming(next ? "next" : "send");
			window.setTimeout(() => setConfirming(null), 5000);
			return;
		}
		setConfirming(null);
		openNextAfterSend.current = next;
		send.mutate({
			params: { path: { id: prospect.id } },
			body: {
				subject,
				body,
				step: prospect.sequenceStep + 1,
				draftToken,
			},
		});
	};
	// A refusal is about the step it was sent for; the target may have moved on.
	const refusal =
		send.variables?.body.step === prospect.sequenceStep + 1 ? send.error : null;
	// The send guard refused: it names why, and an admin may override.
	const blocked = sendBlockedReason(refusal);
	// Companies already in the CRM hear from the shared Gmail inbox.
	const sendLabel = viaCrm
		? "Send from CRM inbox"
		: config?.mode === "dry_run"
			? "Send (dry run)"
			: "Send via Resend";
	// This send, or an earlier one at this step, got no clear answer; only the
	// admin can tell whether it went out.
	const unconfirmed =
		refusal && "attemptId" in refusal && refusal.attemptId ? refusal : null;

	// Marking by hand logs this address, so it is always on screen.
	const recipient = prospect.contactEmail ? ` to ${prospect.contactEmail}` : "";

	if (!step) {
		return (
			<div className="flex flex-col gap-2 rounded-lg border border-border/60 p-3 text-sm">
				<p className="text-muted-foreground">
					{sequence.length > 0
						? `All ${sequence.length} steps of this sequence are sent.`
						: "No email sequence for this target. Log outreach you did elsewhere (a form, a DM, a post)."}
				</p>
				<Button
					size="sm"
					variant="outline"
					className="self-start"
					disabled={log.isPending}
					onClick={() => markSent()}
				>
					<Send className="mr-1.5 h-4 w-4" /> Log outreach{recipient}
				</Button>
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-3 rounded-lg border border-border/60 p-3">
			<div className="flex items-center justify-between">
				<p className="text-sm font-medium">
					Step {prospect.sequenceStep + 1} of {sequence.length}
				</p>
				<span className="text-xs text-muted-foreground">{campaign?.name}</span>
			</div>
			<div className="grid gap-1.5">
				<Label htmlFor="gp-personal" className="text-xs">
					Personal first line
				</Label>
				<Textarea
					id="gp-personal"
					rows={2}
					placeholder="Something specific: a launch, a post, a job opening, a recent issue they wrote"
					value={personalization}
					disabled={draft !== null}
					onChange={(event) => setPersonalization(event.target.value)}
				/>
			</div>
			<div className="grid gap-1.5">
				<Label htmlFor="gp-sender" className="text-xs">
					Signed as
				</Label>
				<Input
					id="gp-sender"
					value={sender}
					disabled={draft !== null}
					onChange={(event) => setSender(event.target.value)}
				/>
			</div>
			<div className="grid gap-1.5">
				<div className="flex items-center justify-between">
					<Label htmlFor="gp-subject" className="text-xs">
						Email{recipient}
					</Label>
					{draft ? (
						<button
							type="button"
							className="text-xs underline"
							onClick={() => setDraft(null)}
						>
							Reset to template
						</button>
					) : null}
				</div>
				<Input
					id="gp-subject"
					aria-label="Subject"
					value={subject}
					onChange={(event) => setDraft({ subject: event.target.value, body })}
				/>
				<Textarea
					aria-label="Body"
					rows={12}
					value={body}
					onChange={(event) => setDraft({ subject, body: event.target.value })}
				/>
				<p className="text-[11px] text-muted-foreground">
					An unsubscribe link and our postal address are added below the
					signature when sent.
					{viaCrm
						? " It goes out from the shared CRM inbox and is logged on the CRM account."
						: ""}
				</p>
			</div>
			{config ? (
				<p className="text-xs text-muted-foreground">
					{config.mode === "live"
						? `From ${viaCrm ? "the shared CRM inbox" : config.from} · replies to ${config.replyTo ?? "you"} · ${config.sentToday}/${config.dailyLimit} sent today`
						: "Dry run: GROWTH_RESEND_API_KEY is not set, so sends are recorded but no email goes out."}
				</p>
			) : null}
			{sendBlocker ? (
				<p className="text-xs text-amber-700 dark:text-amber-400">
					{sendBlocker}
				</p>
			) : null}
			{blocked ? (
				<SendGuardOverride
					reason={blocked}
					pending={send.isPending}
					onOverride={(reason) => {
						setOverrideReason(reason);
						send.mutate({
							params: { path: { id: prospect.id } },
							body: {
								subject,
								body,
								step: prospect.sequenceStep + 1,
								draftToken,
								override: { reason },
							},
						});
					}}
				/>
			) : null}
			{unconfirmed ? (
				<div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-xs">
					<span className="min-w-0 flex-1 basis-60">{unconfirmed.message}</span>
					<Button
						size="sm"
						variant="outline"
						disabled={log.isPending || send.isPending}
						onClick={() =>
							markSent(
								unconfirmed.attemptId,
								"sentTo" in unconfirmed ? unconfirmed.sentTo : undefined,
							)
						}
					>
						It went out
					</Button>
					<Button
						size="sm"
						variant="destructive"
						disabled={log.isPending || send.isPending}
						onClick={() =>
							send.mutate({
								params: { path: { id: prospect.id } },
								body: {
									subject,
									body,
									step: prospect.sequenceStep + 1,
									draftToken,
									replacesAttempt: unconfirmed.attemptId,
									override: overrideReason
										? { reason: overrideReason }
										: undefined,
								},
							})
						}
					>
						Send anyway
					</Button>
				</div>
			) : null}
			{refusal && !blocked && !unconfirmed ? (
				<p role="alert" className="text-xs text-destructive">
					{apiErrorMessage(refusal, "Could not send the email")}
				</p>
			) : null}
			<div className="flex flex-wrap gap-2">
				<Button
					size="sm"
					variant={confirming === "send" ? "destructive" : "default"}
					disabled={!!sendBlocker || send.isPending || !config}
					onClick={() => sendNow(false)}
				>
					<Send className="mr-1.5 h-4 w-4" />
					{confirming === "send"
						? `Confirm: send to ${prospect.contactEmail}`
						: sendLabel}
				</Button>
				{onNext ? (
					<Button
						size="sm"
						variant={confirming === "next" ? "destructive" : "outline"}
						disabled={!!sendBlocker || send.isPending || !config}
						onClick={() => sendNow(true)}
					>
						{confirming === "next"
							? "Confirm: send & open next"
							: "Send & next"}
					</Button>
				) : null}
				<Button
					size="sm"
					variant="outline"
					onClick={async () => {
						await navigator.clipboard.writeText(
							`Subject: ${subject}\n\n${body}`,
						);
						toast.success("Email copied");
					}}
				>
					<Copy className="mr-1.5 h-4 w-4" /> Copy
				</Button>
				{prospect.contactEmail ? (
					<Button size="sm" variant="outline" asChild>
						<a
							href={gmailComposeUrl(prospect.contactEmail, subject, body)}
							target="_blank"
							rel="noopener noreferrer"
						>
							<Mail className="mr-1.5 h-4 w-4" /> Open in Gmail
						</a>
					</Button>
				) : null}
				<Button
					size="sm"
					variant="ghost"
					disabled={log.isPending}
					onClick={() => markSent()}
				>
					Mark as sent elsewhere
				</Button>
			</div>
		</div>
	);
}

function Details({ detail }: { detail: GrowthProspectDetail }) {
	const { prospect } = detail;
	const $api = useApi();
	const invalidate = useInvalidate();
	const [form, setForm] = useState({
		contactName: prospect.contactName ?? "",
		contactEmail: prospect.contactEmail ?? "",
		url: prospect.url ?? "",
		audienceSize: prospect.audienceSize?.toString() ?? "",
		cost: prospect.cost?.toString() ?? "",
		notes: prospect.notes ?? "",
		nextFollowUpAt: prospect.nextFollowUpAt?.slice(0, 10) ?? "",
	});
	// A send moves the follow-up after this form opened; only a date the user
	// picked overwrites it.
	const [followUpEdited, setFollowUpEdited] = useState(false);
	const update = $api.useMutation("patch", "/admin/growth/prospects/{id}", {
		meta: { errorMessage: "Could not save" },
		onSuccess: async () => {
			setFollowUpEdited(false);
			await invalidate();
			toast.success("Saved");
		},
	});
	const field = (key: keyof typeof form) => ({
		value: form[key],
		onChange: (event: { target: { value: string } }) =>
			setForm((current) => ({ ...current, [key]: event.target.value })),
	});
	return (
		<div className="grid gap-3 sm:grid-cols-2">
			<div className="grid gap-1.5">
				<Label className="text-xs">Contact name</Label>
				<Input {...field("contactName")} />
			</div>
			<div className="grid gap-1.5">
				<Label className="text-xs">Contact email</Label>
				<Input type="email" {...field("contactEmail")} />
			</div>
			<div className="grid gap-1.5 sm:col-span-2">
				<Label className="text-xs">Website</Label>
				<Input {...field("url")} />
			</div>
			<div className="grid gap-1.5">
				<Label className="text-xs">Audience</Label>
				<Input type="number" min={0} {...field("audienceSize")} />
			</div>
			<div className="grid gap-1.5">
				<Label className="text-xs">Price (USD)</Label>
				<Input type="number" min={0} {...field("cost")} />
			</div>
			<div className="grid gap-1.5">
				<Label className="text-xs">Next follow-up</Label>
				<Input
					type="date"
					// An edit made while a save is in flight would be dropped.
					disabled={update.isPending}
					value={
						followUpEdited
							? form.nextFollowUpAt
							: (prospect.nextFollowUpAt?.slice(0, 10) ?? "")
					}
					onChange={(event) => {
						setFollowUpEdited(true);
						setForm((current) => ({
							...current,
							nextFollowUpAt: event.target.value,
						}));
					}}
				/>
			</div>
			<div className="grid gap-1.5 sm:col-span-2">
				<Label className="text-xs">Notes</Label>
				<Textarea rows={3} {...field("notes")} />
			</div>
			<Button
				size="sm"
				variant="outline"
				className="self-start"
				disabled={update.isPending}
				onClick={() =>
					update.mutate({
						params: { path: { id: prospect.id } },
						body: {
							contactName: form.contactName.trim() || null,
							contactEmail: form.contactEmail.trim() || null,
							url: form.url.trim() || null,
							audienceSize: form.audienceSize
								? Number(form.audienceSize)
								: null,
							cost: form.cost ? Number(form.cost) : null,
							notes: form.notes.trim() || null,
							...(followUpEdited
								? {
										nextFollowUpAt: form.nextFollowUpAt
											? new Date(
													`${form.nextFollowUpAt}T09:00:00Z`,
												).toISOString()
											: null,
									}
								: {}),
						},
					})
				}
			>
				Save details
			</Button>
		</div>
	);
}

function SheetBody({
	detail,
	onClose,
	onNext,
}: {
	detail: GrowthProspectDetail;
	onClose: () => void;
	onNext?: () => void;
}) {
	const { prospect, touches } = detail;
	const $api = useApi();
	const invalidate = useInvalidate();
	const [note, setNote] = useState("");
	const update = $api.useMutation("patch", "/admin/growth/prospects/{id}", {
		meta: { errorMessage: "Could not update status" },
		onSuccess: invalidate,
	});
	const touch = $api.useMutation(
		"post",
		"/admin/growth/prospects/{id}/touches",
		{
			meta: { errorMessage: "Could not log it" },
			onSuccess: async () => {
				await invalidate();
				setNote("");
			},
		},
	);
	const promote = $api.useMutation(
		"post",
		"/admin/growth/prospects/{id}/promote",
		{
			meta: { errorMessage: "Could not add to the CRM" },
			onSuccess: async () => {
				await invalidate();
				toast.success("Added to the enterprise CRM");
			},
		},
	);
	const remove = $api.useMutation("delete", "/admin/growth/prospects/{id}", {
		meta: { errorMessage: "Could not delete" },
		onSuccess: async () => {
			await invalidate();
			onClose();
		},
	});
	const path = { params: { path: { id: prospect.id } } };

	return (
		<div className="flex flex-col gap-5 px-4 pb-8">
			<div className="grid gap-3 sm:grid-cols-2">
				<div className="grid gap-1.5">
					<Label className="text-xs">Status</Label>
					<select
						className={selectClass}
						value={prospect.status}
						onChange={(event) =>
							update.mutate({
								...path,
								body: { status: event.target.value as GrowthStatus },
							})
						}
					>
						{STATUSES.map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</select>
				</div>
				<div className="grid gap-1.5">
					<Label className="text-xs">Priority</Label>
					<select
						className={selectClass}
						value={prospect.priority}
						onChange={(event) =>
							update.mutate({
								...path,
								body: {
									priority: event.target.value as "low" | "medium" | "high",
								},
							})
						}
					>
						<option value="high">High</option>
						<option value="medium">Medium</option>
						<option value="low">Low</option>
					</select>
				</div>
			</div>

			<section className="flex flex-col gap-2">
				<h3 className="text-sm font-semibold">Next email</h3>
				<Composer
					key={`${prospect.id}-${prospect.sequenceStep}`}
					detail={detail}
					onNext={onNext}
				/>
				<div className="flex flex-wrap gap-2">
					<Button
						size="sm"
						variant="outline"
						disabled={touch.isPending}
						onClick={() => touch.mutate({ ...path, body: { kind: "reply" } })}
					>
						<MessageSquareReply className="mr-1.5 h-4 w-4" /> They replied
					</Button>
					{prospect.crmAccountId ? (
						<Button size="sm" variant="outline" asChild>
							<Link href={`/crm/${encodeURIComponent(prospect.crmAccountId)}`}>
								<Building2 className="mr-1.5 h-4 w-4" /> Open in CRM
							</Link>
						</Button>
					) : (
						<Button
							size="sm"
							variant="outline"
							disabled={promote.isPending}
							onClick={() => promote.mutate(path)}
						>
							<Building2 className="mr-1.5 h-4 w-4" /> Add to enterprise CRM
						</Button>
					)}
				</div>
			</section>

			<section className="flex flex-col gap-2">
				<h3 className="text-sm font-semibold">Details</h3>
				<Details key={prospect.id} detail={detail} />
			</section>

			<section className="flex flex-col gap-2">
				<h3 className="text-sm font-semibold">History</h3>
				<div className="flex gap-2">
					<Input
						placeholder="Add a note"
						value={note}
						onChange={(event) => setNote(event.target.value)}
					/>
					<Button
						size="sm"
						variant="outline"
						disabled={!note.trim() || touch.isPending}
						onClick={() =>
							touch.mutate({
								...path,
								body: { kind: "note", body: note.trim() },
							})
						}
					>
						<StickyNote className="h-4 w-4" />
					</Button>
				</div>
				{touches.length === 0 ? (
					<p className="text-xs text-muted-foreground">Nothing logged yet.</p>
				) : (
					<ol className="flex flex-col gap-2 border-l border-border pl-4">
						{touches.map((item) => (
							<li key={item.id} className="text-sm">
								<p className="flex items-baseline justify-between gap-2">
									<span className="font-medium">
										{TOUCH_LABEL[item.kind]}
										{item.messageId ? " via Resend" : ""}
										{item.step ? ` · step ${item.step}` : ""}
										{item.subject ? ` · ${item.subject}` : ""}
									</span>
									<span className="shrink-0 text-xs text-muted-foreground">
										{format(parseISO(item.createdAt), "MMM d, HH:mm")}
									</span>
								</p>
								{item.kind === "note" && item.body ? (
									<p className="whitespace-pre-wrap text-muted-foreground">
										{item.body}
									</p>
								) : null}
								{item.authorEmail ? (
									<p className="text-xs text-muted-foreground">
										{item.authorEmail}
									</p>
								) : null}
							</li>
						))}
					</ol>
				)}
			</section>

			<Button
				size="sm"
				variant="ghost"
				className="self-start text-rose-600"
				disabled={remove.isPending}
				onClick={() => {
					if (window.confirm(`Delete ${prospect.name} and its history?`)) {
						remove.mutate(path);
					}
				}}
			>
				<Trash2 className="mr-1.5 h-4 w-4" /> Delete target
			</Button>
		</div>
	);
}

export function GrowthProspectSheet({
	prospectId,
	onClose,
	onNext,
}: {
	prospectId: string | null;
	onClose: () => void;
	onNext?: () => void;
}) {
	const $api = useApi();
	const detail = $api.useQuery(
		"get",
		"/admin/growth/prospects/{id}",
		{ params: { path: { id: prospectId ?? "" } } },
		{ enabled: !!prospectId },
	);
	const prospect = detail.data?.prospect;
	return (
		<Sheet open={!!prospectId} onOpenChange={(open) => !open && onClose()}>
			<SheetContent className="w-full overflow-y-auto sm:max-w-xl">
				<SheetHeader>
					<SheetTitle className="flex items-center gap-2 pr-6">
						<span className="truncate">{prospect?.name ?? "Loading…"}</span>
						{prospect?.url ? (
							<a
								href={prospect.url}
								target="_blank"
								rel="noopener noreferrer"
								className="text-muted-foreground hover:text-foreground"
							>
								<ExternalLink className="h-4 w-4" />
							</a>
						) : null}
					</SheetTitle>
					<SheetDescription asChild>
						<div className="flex items-center gap-2">
							{prospect ? (
								<>
									<StatusPill status={prospect.status} />
									<span>{channelLabel(prospect.channel, true)}</span>
									{prospect.category ? (
										<span>· {prospect.category}</span>
									) : null}
								</>
							) : null}
						</div>
					</SheetDescription>
				</SheetHeader>
				{detail.isError ? (
					<div className="px-4">
						<GrowthLoadError
							title="This target failed to load"
							error={detail.error}
							retrying={detail.isFetching}
							onRetry={() => void detail.refetch()}
						/>
					</div>
				) : detail.data && detail.data.prospect.id === prospectId ? (
					<SheetBody detail={detail.data} onClose={onClose} onNext={onNext} />
				) : (
					<div className="flex flex-col gap-3 px-4">
						<Skeleton className="h-10" />
						<Skeleton className="h-48" />
					</div>
				)}
			</SheetContent>
		</Sheet>
	);
}
