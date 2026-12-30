"use client";

import { useQueryClient } from "@tanstack/react-query";
import { CircleCheck, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";
import { ORG_NOTES_QUERY_KEY } from "@/lib/org-notes";

import { customerBlockReason } from "@llmgateway/shared/account-block";

import type { paths } from "@/lib/api/v1";

type Preview =
	paths["/admin/organizations/{orgId}/unblock-preview"]["get"]["responses"]["200"]["content"]["application/json"];
type Member = Preview["recordedMembers"][number];

const OUTCOME_LABELS: Record<
	Preview["organizations"][number]["outcome"],
	string
> = {
	active: "will be active",
	suspended: "stays suspended for child-safety review",
	blocked: "stays blocked by a block of its own",
};

interface UnblockOrgButtonProps {
	orgId: string;
	orgName: string;
	/** `restore` is for an active organization with deactivated members. */
	variant?: "icon" | "full" | "restore";
}

/**
 * Unblocks in one action, after showing what that does: the organization, the
 * organizations blocked with it and the members its blocks deactivated. Members
 * no block accounts for are restored only when ticked.
 */
export function UnblockOrgButton({
	orgId,
	orgName,
	variant = "icon",
}: UnblockOrgButtonProps) {
	const router = useRouter();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [done, setDone] = useState(false);
	const handleOpenChange = (next: boolean) => {
		setOpen(next);
		// Refreshed on closing: the page around it may drop this button, and the
		// result with it.
		if (!next && done) {
			setDone(false);
			void queryClient.invalidateQueries({ queryKey: ORG_NOTES_QUERY_KEY });
			router.refresh();
		}
	};
	const label = variant === "restore" ? "Restore members" : "Unblock";
	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			{variant === "icon" ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<span className="inline-flex">
							<DialogTrigger asChild>
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label="Unblock organization"
									className="text-emerald-600 hover:text-emerald-600"
								>
									<CircleCheck className="h-4 w-4" />
								</Button>
							</DialogTrigger>
						</span>
					</TooltipTrigger>
					<TooltipContent className="max-w-xs">
						Unblock the organization and the members its block deactivated
					</TooltipContent>
				</Tooltip>
			) : (
				<DialogTrigger asChild>
					<Button variant="outline" size="sm">
						<CircleCheck className="mr-1.5 h-4 w-4" />
						{label}
					</Button>
				</DialogTrigger>
			)}
			<DialogContent className="max-h-[85vh] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>
						{variant === "restore"
							? `Restore members of ${orgName}?`
							: `Unblock ${orgName}?`}
					</DialogTitle>
					<DialogDescription>
						Restored members can sign in again and no longer see a block reason.
						Cancelled subscriptions stay cancelled.
					</DialogDescription>
				</DialogHeader>
				{/* Mounted while open, so every opening starts from a fresh preview. */}
				<UnblockForm
					orgId={orgId}
					label={label}
					onDone={() => setDone(true)}
					onClose={() => handleOpenChange(false)}
				/>
			</DialogContent>
		</Dialog>
	);
}

function MemberLabel({ member }: { member: Member }) {
	const reason = customerBlockReason(member.blockReason);
	return (
		<span className="min-w-0">
			<span className="block truncate">{member.email}</span>
			<span className="block text-xs text-muted-foreground">
				Sees: {reason ?? "generic message"}
			</span>
			{member.blockReason && member.blockReason !== reason ? (
				<span className="block text-xs text-muted-foreground">
					Stored (internal): {member.blockReason}
				</span>
			) : null}
			{member.heldBy.length > 0 ? (
				<span className="block text-xs text-amber-700 dark:text-amber-400">
					Stays deactivated, held by the block of{" "}
					{member.heldBy.map((holder, index) => (
						<span key={holder.id}>
							{index > 0 ? ", " : ""}
							<Link
								className="underline"
								href={`/organizations/${holder.id}?tab=notes`}
							>
								{holder.name}
							</Link>
						</span>
					))}
				</span>
			) : null}
		</span>
	);
}

function UnblockForm({
	orgId,
	label,
	onDone,
	onClose,
}: {
	orgId: string;
	label: string;
	onDone: () => void;
	onClose: () => void;
}) {
	const $api = useApi();
	const [comment, setComment] = useState("");
	const [picked, setPicked] = useState<string[]>([]);
	const [keepHeld, setKeepHeld] = useState(false);
	const query = $api.useQuery(
		"get",
		"/admin/organizations/{orgId}/unblock-preview",
		{ params: { path: { orgId } } },
		{ staleTime: 0, gcTime: 0, refetchOnWindowFocus: false },
	);
	const mutation = $api.useMutation(
		"post",
		"/admin/organizations/{orgId}/unblock",
		{ meta: { inlineError: true }, onSuccess: onDone },
	);

	if (mutation.isSuccess) {
		return (
			<>
				<p className="text-sm" role="status">
					{mutation.data.message}
				</p>
				<DialogFooter>
					<Button variant="outline" onClick={onClose}>
						Close
					</Button>
				</DialogFooter>
			</>
		);
	}
	if (query.isLoading) {
		return (
			<p className="flex items-center gap-2 text-sm text-muted-foreground">
				<Loader2 className="h-4 w-4 animate-spin" />
				Checking what this block holds…
			</p>
		);
	}
	if (!query.data) {
		return (
			<p className="text-sm text-destructive" role="alert">
				{apiErrorMessage(query.error, "Failed to load the block")}
			</p>
		);
	}

	const preview = query.data;
	if (preview.heldByChildSafetyReview) {
		return (
			<p className="text-sm" role="alert">
				A child-safety review case holds this organization suspended. Restore or
				dismiss the case in the{" "}
				<Link className="underline" href="/content-filter/child-safety-review">
					child-safety review queue
				</Link>{" "}
				first.
			</p>
		);
	}

	const held = preview.recordedMembers.filter((m) => m.heldBy.length > 0);
	const free = preview.unaccountedMembers.filter((m) => m.heldBy.length === 0);
	const nothingToDo =
		preview.active &&
		preview.organizations.length === 0 &&
		preview.recordedMembers.length === 0 &&
		picked.length === 0;
	const loading = mutation.isPending;

	return (
		<>
			<div className="space-y-4 text-sm">
				{preview.organizations.length > 0 ? (
					<section className="space-y-1">
						<h4 className="font-medium">Organizations blocked with it</h4>
						<ul className="space-y-1">
							{preview.organizations.map((org) => (
								<li key={org.id}>
									<Link
										className="underline"
										href={`/organizations/${org.id}?tab=notes`}
									>
										{org.name}
									</Link>{" "}
									<span className="text-muted-foreground">
										{OUTCOME_LABELS[org.outcome]}
									</span>
								</li>
							))}
						</ul>
					</section>
				) : null}
				{preview.recordedMembers.length > 0 ? (
					<section className="space-y-1">
						<h4 className="font-medium">Members the block deactivated</h4>
						<ul className="max-h-48 space-y-2 overflow-y-auto">
							{preview.recordedMembers.map((member) => (
								<li key={member.id}>
									<MemberLabel member={member} />
								</li>
							))}
						</ul>
					</section>
				) : null}
				{preview.unaccountedMembers.length > 0 ? (
					<fieldset className="space-y-2" disabled={loading}>
						<legend className="font-medium">Other deactivated members</legend>
						<p className="text-muted-foreground">
							This block did not deactivate these: another one, a block from
							before records, or staff did. Tick the ones to restore.
						</p>
						{free.length > 1 ? (
							<Button
								type="button"
								variant="link"
								size="sm"
								className="h-auto p-0"
								onClick={() =>
									setPicked(
										picked.length === free.length ? [] : free.map((m) => m.id),
									)
								}
							>
								{picked.length === free.length ? "Clear" : "Tick all"}
							</Button>
						) : null}
						<ul className="max-h-48 space-y-2 overflow-y-auto">
							{preview.unaccountedMembers.map((member) => (
								<li key={member.id}>
									<label className="flex items-start gap-2">
										<input
											type="checkbox"
											className="mt-1 h-4 w-4 shrink-0"
											checked={picked.includes(member.id)}
											disabled={member.heldBy.length > 0}
											onChange={(event) =>
												setPicked((current) =>
													event.target.checked
														? [...current, member.id]
														: current.filter((id) => id !== member.id),
												)
											}
										/>
										<MemberLabel member={member} />
									</label>
								</li>
							))}
						</ul>
					</fieldset>
				) : null}
				{held.length > 0 ? (
					<label className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
						<input
							type="checkbox"
							className="mt-1 h-4 w-4 shrink-0"
							checked={keepHeld}
							disabled={loading}
							onChange={(event) => setKeepHeld(event.target.checked)}
						/>
						<span>
							Keep {held.length} member(s) deactivated: another blocked
							organization holds them. Unblocking that one restores them.
						</span>
					</label>
				) : null}
				<div className="space-y-2">
					<Label htmlFor={`unblock-${orgId}-comment`}>
						Internal comment (admins only)
					</Label>
					<Textarea
						id={`unblock-${orgId}-comment`}
						value={comment}
						onChange={(event) => setComment(event.target.value)}
						maxLength={4000}
						disabled={loading}
						placeholder="Why, e.g. false positive after review. Never shown to the customer."
					/>
				</div>
			</div>
			{mutation.isError ? (
				<p className="text-sm text-destructive" role="alert">
					{apiErrorMessage(mutation.error, "Failed to unblock organization")}
				</p>
			) : null}
			<DialogFooter>
				<Button variant="outline" onClick={onClose} disabled={loading}>
					Cancel
				</Button>
				<Button
					disabled={
						loading ||
						!comment.trim() ||
						nothingToDo ||
						(held.length > 0 && !keepHeld)
					}
					onClick={() =>
						mutation.mutate({
							params: { path: { orgId } },
							body: {
								internalComment: comment.trim(),
								restoreUserIds: picked,
								keepHeldMembers: keepHeld,
							},
						})
					}
				>
					{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
					{label}
				</Button>
			</DialogFooter>
		</>
	);
}
