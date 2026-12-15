"use client";

import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import {
	ArrowRightLeft,
	FileCode2,
	FolderGit2,
	Loader2,
	ShieldAlert,
	Trash2,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { EnterpriseFeatureCard } from "@/components/contact-sales";
import { useDashboardNavigation } from "@/hooks/useDashboardNavigation";
import { Alert, AlertDescription, AlertTitle } from "@/lib/components/alert";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/lib/components/alert-dialog";
import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/lib/components/dialog";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/lib/components/empty";
import { Label } from "@/lib/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { Skeleton } from "@/lib/components/skeleton";
import { Switch } from "@/lib/components/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { toast } from "@/lib/components/use-toast";
import { hasEnterpriseFeature } from "@/lib/enterprise-feature-access";
import { useApi } from "@/lib/fetch-client";

import { SHARED_SESSION_RETENTION_PRESETS } from "@llmgateway/shared/shared-sessions";

import type { paths } from "@/lib/api/v1";

type SettingsResponse =
	paths["/projects/{id}/shared-sessions/settings"]["get"]["responses"][200]["content"]["application/json"];
type Settings = SettingsResponse["settings"];
type Session =
	paths["/projects/{id}/shared-sessions"]["get"]["responses"][200]["content"]["application/json"]["sessions"][number];

const DOCS_URL = "https://docs.llmgateway.io/features/shared-sessions";

const SCOPES: Array<{
	value: Settings["scope"];
	label: string;
	description: string;
}> = [
	{
		value: "member",
		label: "Each developer",
		description:
			"A developer's agents share that developer's own sessions. Sharing follows who created the API key.",
	},
	{
		value: "project",
		label: "Whole project",
		description:
			"Every API key in this project starts with every developer's sessions.",
	},
];

function errorMessage(error: unknown, fallback: string) {
	return error &&
		typeof error === "object" &&
		"message" in error &&
		typeof error.message === "string"
		? error.message
		: fallback;
}

function sameSettings(a: Settings, b: Settings) {
	return (
		a.enabled === b.enabled &&
		a.scope === b.scope &&
		a.injectContext === b.injectContext &&
		a.retentionDays === b.retentionDays
	);
}

function relativeTime(value: string) {
	return formatDistanceToNow(new Date(value), { addSuffix: true });
}

function workspaceName(workspace: string | null) {
	return workspace?.split(/[\\/]/).filter(Boolean).pop() ?? null;
}

function SettingRow({
	id,
	title,
	description,
	checked,
	disabled,
	onChange,
}: {
	id: string;
	title: string;
	description: string;
	checked: boolean;
	disabled: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<div className="flex items-start justify-between gap-4">
			<div className="flex flex-col gap-1">
				<Label htmlFor={id} className="leading-snug">
					{title}
				</Label>
				<p className="text-muted-foreground text-sm">{description}</p>
			</div>
			<Switch
				id={id}
				checked={checked}
				disabled={disabled}
				onCheckedChange={onChange}
			/>
		</div>
	);
}

function SettingsCard({
	projectId,
	data,
	onSaved,
}: {
	projectId: string;
	data: SettingsResponse;
	onSaved: () => void;
}) {
	const api = useApi();
	const [draft, setDraft] = useState<Settings | null>(null);
	const settings = draft ?? data.settings;
	const save = api.useMutation(
		"put",
		"/projects/{id}/shared-sessions/settings",
	);
	const locked = !data.canManage || save.isPending;
	// Without the plan the only change left is turning sharing off.
	const frozen = locked || !data.available;
	const scope = SCOPES.find((option) => option.value === settings.scope);
	// A change back to what is saved leaves nothing to save.
	const update = (change: Partial<Settings>) => {
		const next = { ...settings, ...change };
		setDraft(sameSettings(next, data.settings) ? null : next);
	};

	return (
		<Card>
			<CardHeader>
				<CardTitle>Sharing</CardTitle>
				<CardDescription>
					The gateway keeps what the developer asked, the agent&apos;s final
					answers and the paths of files it changed, so the next agent starts
					with them. Pasted credentials are redacted before anything is stored.
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-6">
				{!data.available && (
					<Alert>
						<ShieldAlert />
						<AlertTitle>Not included in your plan</AlertTitle>
						<AlertDescription>
							Nothing is recorded or shared on this project. Sessions already
							stored are kept until their retention ends or you delete them.
						</AlertDescription>
					</Alert>
				)}
				{data.zeroDataRetention && (
					<Alert>
						<ShieldAlert />
						<AlertTitle>Zero data retention is active</AlertTitle>
						<AlertDescription>
							Shared sessions store prompts and answers, so they stay off while
							zero data retention applies to this organization.
						</AlertDescription>
					</Alert>
				)}
				<SettingRow
					id="shared-sessions-enabled"
					title="Share sessions between coding agents"
					description="Applies to recognized coding agents that send a session id on this project's API keys."
					checked={settings.enabled}
					// Judged by the saved setting, so an unsaved switch can be undone.
					disabled={
						locked ||
						((data.zeroDataRetention || !data.available) &&
							!data.settings.enabled)
					}
					onChange={(enabled) => update({ enabled })}
				/>
				<div className="grid gap-6 md:grid-cols-2">
					<div className="flex flex-col gap-2">
						<Label htmlFor="shared-sessions-scope">Who shares</Label>
						<Select
							value={settings.scope}
							disabled={frozen}
							onValueChange={(value) =>
								update({ scope: value as Settings["scope"] })
							}
						>
							<SelectTrigger id="shared-sessions-scope" className="w-full">
								<SelectValue>{scope?.label}</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{SCOPES.map((option) => (
									<SelectItem key={option.value} value={option.value}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<p className="text-muted-foreground text-sm">
							{scope?.description}
						</p>
					</div>
					<div className="flex flex-col gap-2">
						<Label htmlFor="shared-sessions-retention">Keep sessions for</Label>
						<Select
							value={String(settings.retentionDays)}
							disabled={frozen}
							onValueChange={(value) =>
								update({ retentionDays: Number(value) })
							}
						>
							<SelectTrigger id="shared-sessions-retention" className="w-full">
								<SelectValue>
									{settings.retentionDays === 1
										? "1 day"
										: `${settings.retentionDays} days`}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{SHARED_SESSION_RETENTION_PRESETS.map((days) => (
									<SelectItem key={days} value={String(days)}>
										{days === 1 ? "1 day" : `${days} days`}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<p className="text-muted-foreground text-sm">
							Counted from a session&apos;s last request. A shorter period also
							applies to sessions already stored.
						</p>
					</div>
				</div>
				<SettingRow
					id="shared-sessions-inject"
					title="Start new sessions with earlier ones"
					description="Adds the most recent sessions from the same workspace to a new session's system prompt. Off keeps them available through the MCP tools only."
					checked={settings.injectContext}
					disabled={frozen}
					onChange={(injectContext) => update({ injectContext })}
				/>
			</CardContent>
			<CardFooter className="flex flex-wrap items-center justify-between gap-3">
				<p className="text-muted-foreground text-sm">
					{!data.canManage ? (
						"Organization owners, admins and project admins change these settings."
					) : data.available ? (
						<>
							Agents can also read sessions on demand through the{" "}
							<Link href={DOCS_URL} className="underline whitespace-nowrap">
								MCP tools
							</Link>
							.
						</>
					) : (
						"Sharing can be turned back on with the Enterprise plan."
					)}
				</p>
				{data.canManage && (
					<Button
						disabled={!draft || save.isPending}
						onClick={() =>
							save.mutate(
								{ params: { path: { id: projectId } }, body: settings },
								{
									onSuccess: () => {
										setDraft(null);
										onSaved();
										toast({ title: "Shared session settings saved" });
									},
									onError: (error) =>
										toast({
											title: "Unable to save",
											description: errorMessage(
												error,
												"Check the settings and try again.",
											),
											variant: "destructive",
										}),
								},
							)
						}
					>
						{save.isPending && (
							<Loader2 data-icon="inline-start" className="animate-spin" />
						)}
						Save changes
					</Button>
				)}
			</CardFooter>
		</Card>
	);
}

function SessionDialog({
	projectId,
	session,
	onClose,
}: {
	projectId: string;
	session: Session | null;
	onClose: () => void;
}) {
	const api = useApi();
	const detail = api.useQuery(
		"get",
		"/projects/{id}/shared-sessions/{sessionId}",
		{ params: { path: { id: projectId, sessionId: session?.id ?? "" } } },
		{ enabled: session !== null },
	);
	const workspace = session?.workspace;

	return (
		<Dialog open={session !== null} onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="flex max-h-[85vh] flex-col gap-4 sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle className="line-clamp-2 leading-snug break-words pr-6">
						{session?.title}
					</DialogTitle>
					<DialogDescription asChild>
						<div className="flex flex-wrap items-center gap-2">
							<Badge variant="secondary">{session?.agentLabel}</Badge>
							<span>
								{session?.isOwn ? "You" : (session?.ownerName ?? "Teammate")}
							</span>
							{session?.model && <span>· {session.model}</span>}
							{session && <span>· {relativeTime(session.updatedAt)}</span>}
						</div>
					</DialogDescription>
				</DialogHeader>
				<div className="-mx-6 flex min-h-0 flex-col gap-4 overflow-y-auto px-6">
					{workspace && (
						<p className="text-muted-foreground flex items-center gap-2 text-sm">
							<FolderGit2 className="size-4 shrink-0" />
							<span className="break-all font-mono">{workspace}</span>
						</p>
					)}
					{detail.isPending ? (
						<Skeleton className="h-40" />
					) : detail.isError ? (
						<Alert variant="destructive">
							<AlertDescription>
								Unable to load this session.{" "}
								<Button variant="link" onClick={() => void detail.refetch()}>
									Try again
								</Button>
							</AlertDescription>
						</Alert>
					) : (
						<>
							<ol className="flex flex-col gap-3">
								{detail.data.session.turns.map((turn, index) => (
									<li
										key={`${turn.at}-${index}`}
										className={
											turn.kind === "prompt"
												? "bg-muted rounded-lg p-3"
												: "rounded-lg border p-3"
										}
									>
										<p className="text-muted-foreground mb-1 text-xs font-medium">
											{turn.kind === "prompt" ? "Developer" : "Agent"}
										</p>
										<p className="text-sm break-words whitespace-pre-wrap">
											{turn.text}
										</p>
									</li>
								))}
							</ol>
							{detail.data.session.files.length > 0 && (
								<div className="flex flex-col gap-2">
									<p className="text-sm font-medium">Files changed</p>
									<ul className="flex flex-col gap-1">
										{detail.data.session.files.map((file) => (
											<li
												key={file}
												className="text-muted-foreground flex items-center gap-2 text-sm"
											>
												<FileCode2 className="size-4 shrink-0" />
												<span className="break-all font-mono">{file}</span>
											</li>
										))}
									</ul>
								</div>
							)}
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

function SessionsCard({
	projectId,
	canManage,
	retained = false,
}: {
	projectId: string;
	canManage: boolean;
	/** Sharing is off: show what is still stored, and no card when none is. */
	retained?: boolean;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const queryOptions = {
		params: { path: { id: projectId }, query: { limit: 50 } },
	};
	const query = api.useQuery(
		"get",
		"/projects/{id}/shared-sessions",
		queryOptions,
	);
	const remove = api.useMutation(
		"delete",
		"/projects/{id}/shared-sessions/{sessionId}",
	);
	const removeAll = api.useMutation("delete", "/projects/{id}/shared-sessions");
	const [open, setOpen] = useState<Session | null>(null);
	// `"all"` asks to clear every session the member may delete.
	const [deleting, setDeleting] = useState<Session | "all" | null>(null);
	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: api.queryOptions(
				"get",
				"/projects/{id}/shared-sessions",
				queryOptions,
			).queryKey,
		});
	const sessions = query.data?.sessions ?? [];
	const pending = remove.isPending || removeAll.isPending;
	const deletable = sessions.filter((session) => canManage || session.isOwn);

	function confirmDelete() {
		const done = {
			onSuccess: () => {
				setDeleting(null);
				void refresh();
				toast({
					title: deleting === "all" ? "Sessions deleted" : "Session deleted",
				});
			},
			onError: (error: unknown) =>
				toast({
					title: "Unable to delete",
					description: errorMessage(error, "Try again in a moment."),
					variant: "destructive",
				}),
		};
		if (deleting === "all") {
			removeAll.mutate({ params: { path: { id: projectId } } }, done);
		} else if (deleting) {
			remove.mutate(
				{ params: { path: { id: projectId, sessionId: deleting.id } } },
				done,
			);
		}
	}

	// Nothing is shown while loading either, so the card does not flash for a
	// project that never stored a session. A failed load stays visible.
	if (retained && !query.isError && sessions.length === 0) {
		return null;
	}

	return (
		<Card>
			<CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
				<div className="flex flex-col gap-1.5">
					<CardTitle>Sessions</CardTitle>
					<CardDescription>
						{retained
							? "Stored while sharing was on. Kept until their retention ends or you delete them."
							: query.data?.visibility === "member"
								? "Your sessions on this project, newest first."
								: "Every developer's sessions on this project, newest first."}
					</CardDescription>
				</div>
				{deletable.length > 0 && (
					<Button variant="outline" onClick={() => setDeleting("all")}>
						<Trash2 data-icon="inline-start" />
						{canManage ? "Delete all" : "Delete mine"}
					</Button>
				)}
			</CardHeader>
			<CardContent>
				{query.isPending ? (
					<Skeleton className="h-48" />
				) : query.isError ? (
					<Alert variant="destructive">
						<AlertDescription>
							Unable to load sessions.{" "}
							<Button variant="link" onClick={() => void query.refetch()}>
								Try again
							</Button>
						</AlertDescription>
					</Alert>
				) : sessions.length === 0 ? (
					<Empty>
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<ArrowRightLeft />
							</EmptyMedia>
							<EmptyTitle>No sessions yet</EmptyTitle>
							<EmptyDescription>
								A session appears here once a coding agent on this project
								finishes a turn with sharing on.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Task</TableHead>
								<TableHead className="hidden md:table-cell">Agent</TableHead>
								<TableHead className="hidden lg:table-cell">
									Developer
								</TableHead>
								<TableHead className="hidden lg:table-cell">
									Workspace
								</TableHead>
								<TableHead className="hidden md:table-cell">
									Last active
								</TableHead>
								<TableHead className="w-10">
									<span className="sr-only">Actions</span>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{sessions.map((session) => (
								<TableRow key={session.id}>
									<TableCell className="max-w-0 w-full whitespace-normal">
										<button
											type="button"
											className="flex w-full flex-col items-start gap-1 text-left"
											onClick={() => setOpen(session)}
										>
											<span className="line-clamp-2 font-medium break-words hover:underline">
												{session.title}
											</span>
											<span className="text-muted-foreground text-xs">
												{session.turnCount === 1
													? "1 turn"
													: `${session.turnCount} turns`}
												<span className="md:hidden">
													{" "}
													· {session.agentLabel} ·{" "}
													{relativeTime(session.updatedAt)}
												</span>
											</span>
										</button>
									</TableCell>
									<TableCell className="hidden md:table-cell">
										<Badge variant="secondary">{session.agentLabel}</Badge>
									</TableCell>
									<TableCell className="hidden lg:table-cell">
										{session.isOwn ? "You" : (session.ownerName ?? "Teammate")}
									</TableCell>
									<TableCell
										className="text-muted-foreground hidden font-mono text-xs lg:table-cell"
										title={session.workspace ?? undefined}
									>
										{workspaceName(session.workspace) ?? "—"}
									</TableCell>
									<TableCell className="text-muted-foreground hidden whitespace-nowrap md:table-cell">
										{relativeTime(session.updatedAt)}
									</TableCell>
									<TableCell>
										{(canManage || session.isOwn) && (
											<Button
												variant="ghost"
												size="icon"
												aria-label={`Delete session: ${session.title}`}
												onClick={() => setDeleting(session)}
											>
												<Trash2 />
											</Button>
										)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</CardContent>
			<SessionDialog
				projectId={projectId}
				session={open}
				onClose={() => setOpen(null)}
			/>
			<AlertDialog
				open={deleting !== null}
				onOpenChange={(next) => !next && !pending && setDeleting(null)}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{deleting === "all"
								? canManage
									? "Delete every session on this project?"
									: "Delete all your sessions?"
								: "Delete this session?"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							Agents stop receiving{" "}
							{deleting === "all" ? "these sessions" : "this session"} at once.
							Stored content is removed and cannot be restored.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
						<AlertDialogAction
							disabled={pending}
							onClick={(event) => {
								event.preventDefault();
								confirmDelete();
							}}
						>
							{pending && (
								<Loader2 data-icon="inline-start" className="animate-spin" />
							)}
							Delete
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Card>
	);
}

export function SharedSessions({ projectId }: { projectId: string }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const { selectedOrganization } = useDashboardNavigation();
	const enterprise = hasEnterpriseFeature(
		selectedOrganization,
		"shared_sessions",
	);
	const queryOptions = { params: { path: { id: projectId } } };
	// Loaded without the plan too: a project that lost it can still switch
	// sharing off and delete the sessions it stored.
	const settings = api.useQuery(
		"get",
		"/projects/{id}/shared-sessions/settings",
		queryOptions,
	);
	const manageable = enterprise || settings.data?.settings.enabled === true;

	return (
		<div className="flex flex-col gap-6 p-4 pt-6 md:p-8">
			<div className="flex flex-col gap-1">
				<h1 className="text-2xl font-bold tracking-tight md:text-3xl">
					Shared Sessions
				</h1>
				<p className="text-muted-foreground">
					Switch coding agents without starting over: each one starts with what
					the others already did.
				</p>
			</div>
			{!manageable ? (
				<>
					<EnterpriseFeatureCard
						description="Shared sessions are available on the Enterprise plan"
						features={[
							"Sessions from Claude Code, Codex, OpenCode, Grok Build and other coding agents in one place",
							"A new session starts with the developer's earlier ones, whatever agent ran them",
							"Share per developer or across the whole project",
							"MCP tools for agents to look sessions up on demand",
							"Credentials redacted, configurable retention, every change audited",
						]}
						actions={
							<Button variant="outline" asChild>
								<Link href={DOCS_URL}>Read the docs</Link>
							</Button>
						}
					>
						A developer who moves from one coding agent to another loses the
						session: the plan, the decisions, the files already changed. Shared
						sessions keep that context at the gateway and hand it to the next
						agent.
					</EnterpriseFeatureCard>
					{settings.data && (
						<SessionsCard
							projectId={projectId}
							canManage={settings.data.canManage}
							retained
						/>
					)}
				</>
			) : settings.isPending ? (
				<Skeleton className="h-72" />
			) : settings.isError ? (
				<Alert variant="destructive">
					<AlertDescription>
						Unable to load shared session settings.{" "}
						<Button variant="link" onClick={() => void settings.refetch()}>
							Try again
						</Button>
					</AlertDescription>
				</Alert>
			) : (
				<>
					<SettingsCard
						projectId={projectId}
						data={settings.data}
						onSaved={() =>
							void queryClient.invalidateQueries({
								queryKey: api.queryOptions(
									"get",
									"/projects/{id}/shared-sessions/settings",
									queryOptions,
								).queryKey,
							})
						}
					/>
					<SessionsCard
						projectId={projectId}
						canManage={settings.data.canManage}
					/>
				</>
			)}
		</div>
	);
}
