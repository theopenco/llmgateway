"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { AdminOnly } from "@/components/role-gate";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useApi } from "@/lib/fetch-client";

function formatUsd(value: string): string {
	return `$${Number(value).toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}

/** Staff view and edit of an organization's dollar credit balance alerts. */
export function CreditAlertsCard({ orgId }: { orgId: string }) {
	const $api = useApi();
	const queryClient = useQueryClient();
	const options = { params: { path: { orgId } } };
	const { data, isLoading } = $api.useQuery(
		"get",
		"/admin/organizations/{orgId}/credit-alerts",
		options,
	);
	const save = $api.useMutation(
		"put",
		"/admin/organizations/{orgId}/credit-alerts",
		{
			meta: { errorMessage: "Failed to save credit alerts" },
			onSuccess: async () => {
				await queryClient.invalidateQueries({
					queryKey: $api.queryOptions(
						"get",
						"/admin/organizations/{orgId}/credit-alerts",
						options,
					).queryKey,
				});
			},
		},
	);

	const [thresholds, setThresholds] = useState("");
	const [recipients, setRecipients] = useState<string[]>([]);

	useEffect(() => {
		if (data) {
			setThresholds(data.thresholds.map((t) => t.threshold).join(", "));
			// An address that is no longer eligible would fail every save.
			setRecipients(
				data.recipients.filter((r) => data.eligibleRecipients.includes(r)),
			);
		}
	}, [data]);

	const parsed = thresholds
		.split(",")
		.map((t) => t.trim().replace(/[$\s]/g, ""))
		.filter(Boolean)
		.map(Number);
	const invalid =
		data !== undefined &&
		(parsed.some(
			(t) =>
				!Number.isFinite(t) ||
				t < data.limits.minThreshold ||
				t > data.limits.maxThreshold,
		) ||
			parsed.length > data.limits.maxThresholds);

	return (
		<Card>
			<CardHeader>
				<CardTitle>Credit balance alerts</CardTitle>
				<CardDescription>
					Emails when a credit deduction takes the balance below a dollar
					threshold; re-armed once the balance is back above it.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				{isLoading || !data ? (
					<p className="text-sm text-muted-foreground">Loading…</p>
				) : (
					<>
						<div className="space-y-1">
							{data.thresholds.length === 0 ? (
								<p className="text-sm text-muted-foreground">
									No thresholds set.
								</p>
							) : (
								data.thresholds.map((t) => (
									<div
										key={t.threshold}
										className="flex justify-between gap-3 text-sm"
									>
										<span className="tabular-nums">
											{formatUsd(t.threshold)}
										</span>
										<span className="text-muted-foreground">
											{t.lastAlertedAt
												? `Last alert ${new Date(t.lastAlertedAt).toLocaleString()} at ${formatUsd(t.lastAlertedBalance ?? "0")}`
												: "No alert sent"}
										</span>
									</div>
								))
							)}
						</div>
						<AdminOnly>
							<div className="space-y-2">
								<Label htmlFor="admin-credit-alert-thresholds">
									Thresholds (USD, comma separated)
								</Label>
								<Input
									id="admin-credit-alert-thresholds"
									value={thresholds}
									placeholder="5000, 2000"
									onChange={(e) => setThresholds(e.target.value)}
								/>
								{invalid ? (
									<p className="text-xs text-destructive">
										Up to {data.limits.maxThresholds} amounts between $
										{data.limits.minThreshold} and $
										{data.limits.maxThreshold.toLocaleString("en-US")}.
									</p>
								) : null}
							</div>
							<div className="space-y-2">
								<Label>Recipients</Label>
								<p className="text-xs text-muted-foreground">
									Billing email or verified members. None selected:{" "}
									{data.defaultRecipient ?? "no verified owner, nothing sent"}.
								</p>
								{data.eligibleRecipients.map((email) => (
									<div key={email} className="flex items-center gap-2">
										<Checkbox
											id={`admin-credit-alert-${email}`}
											checked={recipients.includes(email)}
											onCheckedChange={(checked) =>
												setRecipients((prev) =>
													checked === true
														? [...prev, email]
														: prev.filter((r) => r !== email),
												)
											}
										/>
										<Label
											htmlFor={`admin-credit-alert-${email}`}
											className="font-normal"
										>
											{email}
										</Label>
									</div>
								))}
							</div>
							<div className="flex justify-end">
								<Button
									size="sm"
									disabled={invalid || save.isPending}
									onClick={() =>
										save.mutate({
											...options,
											body: { thresholds: parsed, recipients },
										})
									}
								>
									{save.isPending ? "Saving…" : "Save alerts"}
								</Button>
							</div>
						</AdminOnly>
					</>
				)}
			</CardContent>
		</Card>
	);
}
