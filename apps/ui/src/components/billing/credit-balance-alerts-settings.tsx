"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Decimal } from "decimal.js";
import { X } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Checkbox } from "@/lib/components/checkbox";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import { useToast } from "@/lib/components/use-toast";
import { useDashboardState } from "@/lib/dashboard-state";
import { useApi } from "@/lib/fetch-client";

/** The draft amount, or null when it is not a number. */
function parseAmount(draft: string): Decimal | null {
	try {
		return draft.trim() === "" ? null : new Decimal(draft.trim());
	} catch {
		return null;
	}
}

function formatUsd(value: string | number): string {
	return `$${Number(value).toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}

function CreditBalanceAlertsSettings() {
	const { toast } = useToast();
	const queryClient = useQueryClient();
	const api = useApi();
	const { selectedOrganization } = useDashboardState();
	const organizationId = selectedOrganization?.id ?? "";

	const queryOptions = api.queryOptions(
		"get",
		"/orgs/{organizationId}/credit-alerts",
		{ params: { path: { organizationId } } },
	);
	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{organizationId}/credit-alerts",
		{ params: { path: { organizationId } } },
		{ enabled: Boolean(organizationId) },
	);
	const save = api.useMutation("put", "/orgs/{organizationId}/credit-alerts");

	const [thresholds, setThresholds] = useState<string[]>([]);
	const [recipients, setRecipients] = useState<string[]>([]);
	const [draft, setDraft] = useState("");

	useEffect(() => {
		if (data) {
			setThresholds(data.thresholds.map((t) => t.threshold));
			// An address that is no longer eligible would fail every save.
			setRecipients(
				data.recipients.filter((r) => data.eligibleRecipients.includes(r)),
			);
		}
	}, [data]);

	if (!selectedOrganization || isLoading || !data) {
		return null;
	}

	const { limits } = data;
	const draftDecimal = parseAmount(draft);
	const draftValue = draftDecimal?.toNumber() ?? Number.NaN;
	const draftAmount = draftDecimal?.toFixed(2) ?? "";
	const staleRecipients = data.recipients.filter(
		(r) => !data.eligibleRecipients.includes(r),
	);
	const draftError =
		draft === ""
			? null
			: !Number.isFinite(draftValue) ||
				  draftValue < limits.minThreshold ||
				  draftValue > limits.maxThreshold
				? `Enter an amount between ${formatUsd(limits.minThreshold)} and ${formatUsd(limits.maxThreshold)}.`
				: thresholds.includes(draftAmount)
					? "This threshold is already set."
					: null;
	const canAdd =
		draft !== "" && !draftError && thresholds.length < limits.maxThresholds;
	const balance = Number(selectedOrganization.credits);
	const history = new Map(data.thresholds.map((t) => [t.threshold, t]));

	const addThreshold = () => {
		if (!canAdd) {
			return;
		}
		setThresholds((prev) =>
			[...prev, draftAmount].sort((a, b) => new Decimal(b).comparedTo(a)),
		);
		setDraft("");
	};

	const toggleRecipient = (email: string, checked: boolean) => {
		setRecipients((prev) =>
			checked ? [...prev, email] : prev.filter((r) => r !== email),
		);
	};

	const handleSave = async () => {
		try {
			await save.mutateAsync({
				params: { path: { organizationId } },
				body: { thresholds: thresholds.map(Number), recipients },
			});
			await queryClient.invalidateQueries({ queryKey: queryOptions.queryKey });
			toast({
				title: "Settings saved",
				description: "Your credit balance alerts have been updated.",
			});
		} catch (error) {
			const message =
				error && typeof error === "object" && "message" in error
					? String(error.message)
					: "Failed to save credit balance alerts.";
			toast({ title: "Error", description: message, variant: "destructive" });
		}
	};

	return (
		<Card>
			<CardHeader>
				<CardTitle>Credit Balance Alerts</CardTitle>
				<CardDescription>
					Email the people you choose when the balance drops below an amount.
					Each threshold alerts once, and again only after the balance has gone
					back above it.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-6">
				<div className="space-y-3">
					<Label htmlFor="credit-alert-threshold">Thresholds (USD)</Label>
					{thresholds.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							No thresholds set. Add one to get an email when your balance falls
							below it.
						</p>
					) : (
						<ul className="divide-y rounded-md border">
							{thresholds.map((t) => {
								const saved = history.get(t);
								const last = saved?.lastAlertedAt;
								return (
									<li
										key={t}
										className="flex items-center justify-between gap-3 px-3 py-2"
									>
										<div className="min-w-0">
											<p className="font-medium">{formatUsd(t)}</p>
											<p className="text-xs text-muted-foreground">
												{balance < Number(t) && saved?.armed
													? "Balance is below; the alert sends with the next usage."
													: balance < Number(t)
														? "Balance is already below; alerts after it is topped up above and drops again."
														: last
															? `Last alert ${new Date(last).toLocaleDateString()}`
															: "No alert sent yet"}
											</p>
										</div>
										<Button
											variant="ghost"
											size="icon"
											aria-label={`Remove ${formatUsd(t)} threshold`}
											onClick={() =>
												setThresholds((prev) => prev.filter((x) => x !== t))
											}
										>
											<X className="h-4 w-4" />
										</Button>
									</li>
								);
							})}
						</ul>
					)}
					<div className="flex flex-wrap items-start gap-2">
						<div className="min-w-0 flex-1 space-y-1">
							<Input
								id="credit-alert-threshold"
								type="number"
								inputMode="decimal"
								min={limits.minThreshold}
								max={limits.maxThreshold}
								step="0.01"
								placeholder="e.g. 2000"
								value={draft}
								onChange={(e) => setDraft(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										addThreshold();
									}
								}}
								disabled={thresholds.length >= limits.maxThresholds}
							/>
							{draftError ? (
								<p className="text-xs text-destructive">{draftError}</p>
							) : (
								<p className="text-xs text-muted-foreground">
									Up to {limits.maxThresholds} thresholds.
								</p>
							)}
						</div>
						<Button variant="outline" onClick={addThreshold} disabled={!canAdd}>
							Add
						</Button>
					</div>
				</div>

				<div className="space-y-3">
					<Label>Recipients</Label>
					<p className="text-sm text-muted-foreground">
						The billing email and members with a verified email can receive
						alerts.{" "}
						{data.defaultRecipient
							? `With none selected, alerts go to ${data.defaultRecipient}.`
							: null}
					</p>
					{data.defaultRecipient ? null : (
						<p className="text-sm text-destructive">
							No owner of this organization has a verified email, so no alerts
							are sent until one verifies.
						</p>
					)}
					{staleRecipients.length > 0 ? (
						<p className="text-sm text-muted-foreground">
							No longer eligible and removed on save:{" "}
							{staleRecipients.join(", ")}
						</p>
					) : null}
					<div className="space-y-2">
						{data.eligibleRecipients.map((email) => (
							<div key={email} className="flex items-center gap-2">
								<Checkbox
									id={`credit-alert-recipient-${email}`}
									checked={recipients.includes(email)}
									onCheckedChange={(checked) =>
										toggleRecipient(email, checked === true)
									}
									disabled={
										!recipients.includes(email) &&
										recipients.length >= limits.maxRecipients
									}
								/>
								<Label
									htmlFor={`credit-alert-recipient-${email}`}
									className="min-w-0 truncate font-normal"
								>
									{email}
								</Label>
							</div>
						))}
					</div>
					<p className="text-xs text-muted-foreground">
						Each recipient can unsubscribe from the link in the email, and their
						Credit balance reminders preference always applies.
					</p>
				</div>

				<div className="flex justify-end">
					<Button onClick={handleSave} disabled={save.isPending}>
						{save.isPending ? "Saving..." : "Save Alerts"}
					</Button>
				</div>
			</CardContent>
		</Card>
	);
}

export { CreditBalanceAlertsSettings };
