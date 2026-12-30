"use client";

import { Loader2, Pencil } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { AdminOnly } from "@/components/role-gate";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

interface UserOrganizationLimitDialogProps {
	userId: string;
	userEmail: string;
	organizations: {
		count: number;
		limit: number;
		limitOverride: number | null;
	};
}

/** Shows a user's organization usage and lets full admins change the limit. */
export function UserOrganizationLimitDialog({
	userId,
	userEmail,
	organizations,
}: UserOrganizationLimitDialogProps) {
	const router = useRouter();
	const $api = useApi();
	const [isRefreshing, startRefresh] = useTransition();
	const [open, setOpen] = useState(false);
	const [value, setValue] = useState("");
	const { count, limit, limitOverride } = organizations;

	const mutation = $api.useMutation(
		"patch",
		"/admin/users/{userId}/organization-limit",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setOpen(false);
				startRefresh(() => router.refresh());
			},
		},
	);
	const error = mutation.isError
		? apiErrorMessage(mutation.error, "Failed to update the organization limit")
		: null;

	const handleOpenChange = (next: boolean) => {
		// A pending request must not close a later editing session, and until the
		// refresh lands the props still hold the previous limit.
		if (mutation.isPending || isRefreshing) {
			return;
		}
		if (next) {
			mutation.reset();
			setValue(limitOverride === null ? "" : String(limitOverride));
		}
		setOpen(next);
	};

	return (
		<div className="flex items-center gap-1">
			<span
				className={count >= limit ? "font-medium tabular-nums" : "tabular-nums"}
			>
				{count} / {limit}
			</span>
			<AdminOnly>
				<Dialog open={open} onOpenChange={handleOpenChange}>
					<DialogTrigger asChild>
						<Button
							variant="ghost"
							size="icon"
							aria-label={`Edit organization limit for ${userEmail}`}
							aria-disabled={isRefreshing}
						>
							{isRefreshing ? (
								<Loader2 className="h-4 w-4 animate-spin" />
							) : (
								<Pencil className="h-4 w-4" />
							)}
						</Button>
					</DialogTrigger>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>Organization limit</DialogTitle>
							<DialogDescription>
								How many organizations {userEmail} can create or join, in any
								role. DevPass and Chat organizations do not count. Lowering the
								limit keeps existing memberships.
							</DialogDescription>
						</DialogHeader>
						<form
							className="space-y-4"
							onSubmit={(event) => {
								event.preventDefault();
								const trimmed = value.trim();
								mutation.mutate({
									params: { path: { userId } },
									body: {
										organizationLimit: trimmed === "" ? null : Number(trimmed),
									},
								});
							}}
						>
							<div className="space-y-2">
								<Label htmlFor="user-organization-limit">
									Maximum organizations
								</Label>
								<Input
									id="user-organization-limit"
									type="number"
									min={1}
									max={1000}
									step={1}
									value={value}
									placeholder="Default"
									onChange={(event) => setValue(event.target.value)}
								/>
								<p className="text-xs text-muted-foreground">
									Currently in {count} of {limit}. Leave empty to use the
									default.
								</p>
							</div>
							{error ? (
								<p className="text-sm text-destructive">{error}</p>
							) : null}
							<DialogFooter>
								<Button
									type="button"
									variant="outline"
									onClick={() => handleOpenChange(false)}
									disabled={mutation.isPending}
								>
									Cancel
								</Button>
								<Button type="submit" disabled={mutation.isPending}>
									{mutation.isPending ? (
										<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									) : null}
									Save
								</Button>
							</DialogFooter>
						</form>
					</DialogContent>
				</Dialog>
			</AdminOnly>
		</div>
	);
}
