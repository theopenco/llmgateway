"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Lock, ShieldBan, StickyNote } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";
import { notesQueryKey } from "@/lib/org-notes";

import {
	ORGANIZATION_BLOCK_CATEGORIES,
	ORGANIZATION_BLOCK_CATEGORY_LABELS,
} from "@llmgateway/shared/account-block";

import type { paths } from "@/lib/api/v1";
import type { OrganizationBlockCategory } from "@llmgateway/shared/account-block";

type NotesResponse =
	paths["/admin/organizations/{orgId}/notes"]["get"]["responses"]["200"]["content"]["application/json"];

const SOURCE_LABELS: Record<NotesResponse["blocks"][number]["source"], string> =
	{
		admin: "Admin block",
		admin_bulk: "Bulk block",
		admin_disable: "Disabled",
		member_cascade: "Blocked with another organization",
	};

const NO_CATEGORY = "none";

function formatDateTime(value: string): string {
	return new Date(value).toLocaleString("en-US", {
		dateStyle: "medium",
		timeStyle: "short",
	});
}

function actorLabel(
	user: { email: string; name: string | null } | null,
	fallback: string,
): string {
	return user ? user.email : fallback;
}

function AddNoteForm({
	orgId,
	onSaved,
}: {
	orgId: string;
	onSaved: () => void;
}) {
	const $api = useApi();
	const [body, setBody] = useState("");
	const [category, setCategory] = useState<
		OrganizationBlockCategory | typeof NO_CATEGORY
	>(NO_CATEGORY);
	const mutation = $api.useMutation(
		"post",
		"/admin/organizations/{orgId}/notes",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setBody("");
				setCategory(NO_CATEGORY);
				onSaved();
			},
		},
	);
	return (
		<div className="space-y-2">
			<Label htmlFor={`note-${orgId}`}>Add a note</Label>
			<Textarea
				id={`note-${orgId}`}
				value={body}
				onChange={(event) => setBody(event.target.value)}
				maxLength={4000}
				disabled={mutation.isPending}
				placeholder="Context for other admins. Never shown to the customer."
			/>
			<div className="flex flex-wrap items-center gap-2">
				<Select
					value={category}
					onValueChange={(value) =>
						setCategory(value as OrganizationBlockCategory | typeof NO_CATEGORY)
					}
					disabled={mutation.isPending}
				>
					<SelectTrigger className="min-w-48" aria-label="Note category">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={NO_CATEGORY}>No category</SelectItem>
						{ORGANIZATION_BLOCK_CATEGORIES.map((value) => (
							<SelectItem key={value} value={value}>
								{ORGANIZATION_BLOCK_CATEGORY_LABELS[value]}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Button
					size="sm"
					disabled={!body.trim() || mutation.isPending}
					onClick={() =>
						mutation.mutate({
							params: { path: { orgId } },
							body: {
								body: body.trim(),
								...(category === NO_CATEGORY ? {} : { category }),
							},
						})
					}
				>
					{mutation.isPending && (
						<Loader2 className="mr-2 h-4 w-4 animate-spin" />
					)}
					Add note
				</Button>
			</div>
			{mutation.isError && (
				<p className="text-sm text-destructive" role="alert">
					{apiErrorMessage(mutation.error, "Failed to add the note")}
				</p>
			)}
		</div>
	);
}

/** Staff-only block history and notes. The API refuses non-admin roles. */
export function NotesTab({ orgId }: { orgId: string }) {
	const $api = useApi();
	const router = useRouter();
	const queryClient = useQueryClient();
	const readOnly = !canWrite(useAdminRole());
	const query = $api.useQuery("get", "/admin/organizations/{orgId}/notes", {
		params: { path: { orgId } },
	});
	const refresh = () => {
		void queryClient.invalidateQueries({
			queryKey: notesQueryKey($api, orgId),
		});
		router.refresh();
	};

	if (query.isLoading) {
		return (
			<div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
				<Loader2 className="h-4 w-4 animate-spin" />
				Loading notes…
			</div>
		);
	}
	if (!query.data) {
		return (
			<p className="py-8 text-center text-sm text-muted-foreground">
				{apiErrorMessage(query.error, "Failed to load notes")}
			</p>
		);
	}

	const { organization, blocks, notes } = query.data;
	const active = (organization.status ?? "active") === "active";
	const openBlock = blocks.find((block) => !block.unblockedAt);
	// Without either, the customer deleted the organization.
	const blocked = !active && (!!openBlock || !!organization.blockReason);

	return (
		<div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
			<section className="space-y-3">
				<div className="flex items-center gap-2 text-xs text-muted-foreground">
					<Lock className="h-3.5 w-3.5" />
					Admins only. Never shown to the customer, in emails, invoices or the
					customer audit log.
				</div>
				{blocked ? (
					<div className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
						<div className="flex items-center gap-2">
							<ShieldBan className="h-4 w-4 text-destructive" />
							<span className="font-medium">
								Blocked
								{openBlock
									? ` since ${formatDateTime(openBlock.createdAt)}`
									: ""}
							</span>
						</div>
						<p className="text-muted-foreground">
							Customer sees: {organization.shownReason ?? "generic message"}
						</p>
						{organization.blockReason &&
						organization.blockReason !== organization.shownReason ? (
							<p className="text-muted-foreground">
								Stored reason (internal): {organization.blockReason}
							</p>
						) : null}
					</div>
				) : active && organization.deactivatedMemberCount > 0 ? (
					<p className="rounded-lg border p-4 text-sm">
						Active, but {organization.deactivatedMemberCount} member(s) are
						still deactivated.
					</p>
				) : null}

				<h3 className="text-sm font-semibold">Block history</h3>
				{blocks.length === 0 ? (
					<p className="text-sm text-muted-foreground">No recorded blocks.</p>
				) : (
					<ol className="space-y-3">
						{blocks.map((block) => (
							<li
								key={block.id}
								className="rounded-lg border border-border/60 bg-card p-3 text-sm"
							>
								<div className="flex flex-wrap items-center gap-2">
									<Badge
										variant={block.unblockedAt ? "outline" : "destructive"}
									>
										{block.unblockedAt ? "Lifted" : "Active"}
									</Badge>
									<Badge variant="secondary">
										{ORGANIZATION_BLOCK_CATEGORY_LABELS[block.category]}
									</Badge>
									<span className="text-xs text-muted-foreground">
										{SOURCE_LABELS[block.source]} ·{" "}
										{formatDateTime(block.createdAt)} ·{" "}
										{actorLabel(block.blockedBy, "automatic")}
									</span>
								</div>
								<p className="mt-2 whitespace-pre-wrap">
									{block.internalComment}
								</p>
								<p className="mt-2 text-xs text-muted-foreground">
									Customer sees: {block.customerReason ?? "generic message"} ·{" "}
									{block.deactivatedUserCount} member(s) deactivated
								</p>
								{block.unblockedAt ? (
									<p className="mt-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
										Lifted {formatDateTime(block.unblockedAt)} by{" "}
										{actorLabel(block.unblockedBy, "automatic")}
										{block.unblockComment ? `: ${block.unblockComment}` : ""}
									</p>
								) : null}
							</li>
						))}
					</ol>
				)}
			</section>

			<section className="space-y-3">
				<h3 className="flex items-center gap-2 text-sm font-semibold">
					<StickyNote className="h-4 w-4" />
					Notes
				</h3>
				{!readOnly && <AddNoteForm orgId={orgId} onSaved={refresh} />}
				{notes.length === 0 ? (
					<p className="text-sm text-muted-foreground">No notes yet.</p>
				) : (
					<ul className="space-y-2">
						{notes.map((note) => (
							<li
								key={note.id}
								className="rounded-lg border border-border/60 bg-card p-3 text-sm"
							>
								<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
									{note.category ? (
										<Badge variant="secondary">
											{ORGANIZATION_BLOCK_CATEGORY_LABELS[note.category]}
										</Badge>
									) : null}
									{formatDateTime(note.createdAt)} ·{" "}
									{actorLabel(note.author, "automatic")}
								</div>
								<p className="mt-2 whitespace-pre-wrap">{note.body}</p>
							</li>
						))}
					</ul>
				)}
			</section>
		</div>
	);
}
