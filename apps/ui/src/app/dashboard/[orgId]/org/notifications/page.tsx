"use client";

import {
	useMutation,
	useMutationState,
	useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { useUser } from "@/hooks/useUser";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Skeleton } from "@/lib/components/skeleton";
import { Switch } from "@/lib/components/switch";
import { useApi, useFetchClient } from "@/lib/fetch-client";

import { PriceChangeScope } from "./price-change-scope";
import { ProviderIssueSettings } from "./provider-issue-settings";

import type { paths } from "@/lib/api/v1";
import type { EmailCategory } from "@llmgateway/shared/email-unsubscribe";

const DESCRIPTIONS: Record<
	EmailCategory,
	{ title: string; description: string }
> = {
	budget: {
		title: "API key budgets",
		description:
			"Get a warning as a key approaches its total or recurring limit.",
	},
	model_retirement: {
		title: "Model retirements",
		description:
			"Plan ahead when a model you use is due to be deprecated or deactivated within 30 days.",
	},
	provider_issue: {
		title: "Provider issues",
		description:
			"Hear when a model you recently used has a high error rate on its provider.",
	},
	model_available: {
		title: "Compliance: models available",
		description:
			"When you are a compliance alert recipient, hear when a watched model becomes available under your organization's policy.",
	},
	compliance_downgrade: {
		title: "Compliance: downgrades",
		description:
			"When you are a compliance alert recipient, hear when a provider or watched model stops meeting your organization's policy.",
	},
	org_limit: {
		title: "Organization limits",
		description:
			"As an owner or admin, hear when a seat or API key limit blocks directory sync, SSO sign-in, an invite, or a new key.",
	},
	data_stream: {
		title: "Data streams",
		description:
			"As an owner or admin, hear when a data stream is paused after repeated delivery failures.",
	},
	model_price_change: {
		title: "Model price changes",
		description:
			"Hear when a provider changes the base token, image input, request or web search price of a model.",
	},
	provider_key_errors: {
		title: "Provider key errors",
		description:
			"As an owner or admin, hear when a provider key your organization relies on fails above the error rate set in organization preferences.",
	},
	marketing: {
		title: "Product tips and offers",
		description:
			"Onboarding nudges, feature announcements and occasional campaigns.",
	},
	credit_alerts: {
		title: "Credit balance reminders",
		description:
			"Emails when your balance runs low or your credits have not been topped up in a while.",
	},
};

const THRESHOLDS = [50, 60, 70, 80, 90, 95, 100];

type Data =
	paths["/notifications/preferences"]["get"]["responses"][200]["content"]["application/json"];
type Preference = Data["preferences"][number];
interface Change {
	category: Preference["category"];
	changes: Partial<Omit<Preference, "category">>;
}

// Null fields keep the saved value, so they never overwrite one.
function applyChange(preference: Preference, change: Change): Preference {
	if (preference.category !== change.category) {
		return preference;
	}
	const set = Object.entries(change.changes).filter(([, v]) => v !== null);
	return { ...preference, ...Object.fromEntries(set) };
}

export default function NotificationsPage() {
	const api = useApi();
	const { user } = useUser();
	const queryClient = useQueryClient();
	const preferences = api.useQuery("get", "/notifications/preferences", {});
	const queryKey = api.queryOptions(
		"get",
		"/notifications/preferences",
		{},
	).queryKey;
	const fetchClient = useFetchClient();
	const mutationKey = ["put", "/notifications/preferences"];
	const save = useMutation({
		mutationKey,
		// Saves run in order, each on top of the last confirmed row, so a failed
		// or reordered save never persists another save's value.
		scope: { id: "notification-preferences" },
		mutationFn: async ({ category, changes }: Change) => {
			const saved = queryClient
				.getQueryData<Data>(queryKey)
				?.preferences.find((p) => p.category === category);
			if (!saved) {
				throw new Error("Notification preferences are not loaded");
			}
			const { error } = await fetchClient.PUT("/notifications/preferences", {
				body: { ...saved, ...changes },
			});
			if (error) {
				throw new Error("Could not save notification preference");
			}
		},
		onSuccess: async (_data, change) => {
			// A refetch that started before this save commits would undo it.
			await queryClient.cancelQueries({ queryKey });
			queryClient.setQueryData<Data>(
				queryKey,
				(data) =>
					data && {
						...data,
						preferences: data.preferences.map((p) => applyChange(p, change)),
					},
			);
			toast.success("Notification preference saved");
		},
		onError: () => toast.error("Could not save your notification preference"),
		onSettled: () => {
			// Reconcile with the server once the last queued save settles.
			if (queryClient.isMutating({ mutationKey }) === 1) {
				void queryClient.invalidateQueries({ queryKey });
			}
		},
	});
	// Show queued saves on top of the confirmed rows; a failed one drops out.
	const pending = useMutationState({
		filters: { mutationKey, status: "pending" },
		select: (mutation) => mutation.state.variables as Change,
	});
	const shown = preferences.data?.preferences.map((preference) =>
		pending.reduce(applyChange, preference),
	);

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="space-y-6">
					<div className="space-y-1">
						<h2 className="text-3xl font-bold tracking-tight">Notifications</h2>
						<p className="text-muted-foreground text-sm">
							Choose how you hear about changes that affect your usage. These
							preferences are yours and apply across every organization you
							belong to.
						</p>
					</div>
					<Card>
						<CardHeader>
							<CardTitle>Delivery</CardTitle>
						</CardHeader>
						<CardContent>
							{preferences.isLoading ? (
								<Skeleton className="h-64 w-full" />
							) : preferences.isError ? (
								<p role="alert" className="text-sm">
									Could not load preferences.
								</p>
							) : (
								<div className="divide-y">
									<div className="text-muted-foreground grid grid-cols-[minmax(0,1fr)_52px_52px] gap-2 pb-3 sm:grid-cols-[minmax(0,1fr)_60px_60px] sm:gap-3 text-center text-xs">
										<span />
										<span>In-app</span>
										<span>Email</span>
									</div>
									{shown?.map((preference) => {
										const copy = DESCRIPTIONS[preference.category];
										// A bundle older than the API has no copy for new categories.
										if (!copy) {
											return null;
										}
										return (
											<div
												key={preference.category}
												className="grid grid-cols-[minmax(0,1fr)_52px_52px] items-start gap-2 py-4 sm:grid-cols-[minmax(0,1fr)_60px_60px] sm:gap-3"
											>
												<div className="space-y-1">
													<p className="text-sm font-medium">{copy.title}</p>
													<p className="text-muted-foreground text-xs leading-relaxed">
														{copy.description}
													</p>
													{preference.budgetThreshold !== null && (
														<label className="flex items-center gap-2 pt-2 text-xs">
															Alert at
															<select
																aria-label="Budget alert threshold"
																className="bg-background rounded-md border px-2 py-1"
																value={preference.budgetThreshold}
																onChange={(e) =>
																	save.mutate({
																		category: preference.category,
																		changes: {
																			budgetThreshold: Number(e.target.value),
																		},
																	})
																}
															>
																{THRESHOLDS.map((value) => (
																	<option key={value} value={value}>
																		{value}%
																	</option>
																))}
															</select>
														</label>
													)}
													{typeof preference.issueWindowMinutes === "number" &&
														typeof preference.issueErrorRatePercent ===
															"number" &&
														typeof preference.issueUsageHours === "number" && (
															<ProviderIssueSettings
																value={{
																	issueWindowMinutes:
																		preference.issueWindowMinutes,
																	issueErrorRatePercent:
																		preference.issueErrorRatePercent,
																	issueUsageHours: preference.issueUsageHours,
																}}
																onSave={(value) =>
																	save.mutate({
																		category: preference.category,
																		// Send only the edited setting; null keeps the saved one.
																		changes: {
																			issueWindowMinutes: null,
																			issueErrorRatePercent: null,
																			issueUsageHours: null,
																			...value,
																		},
																	})
																}
															/>
														)}
													{preference.modelScope && (
														<PriceChangeScope
															scope={preference.modelScope}
															modelIds={preference.modelIds ?? []}
															onSave={(value) =>
																save.mutate({
																	category: preference.category,
																	changes: value,
																})
															}
														/>
													)}
												</div>
												<div className="flex justify-center">
													{preference.inApp === null ? (
														<span
															className="text-muted-foreground text-xs"
															aria-label="Not available in the notification feed"
														>
															—
														</span>
													) : (
														<Switch
															aria-label={`${copy.title} in-app`}
															checked={preference.inApp}
															onCheckedChange={(inApp) =>
																save.mutate({
																	category: preference.category,
																	changes: { inApp },
																})
															}
														/>
													)}
												</div>
												<div className="flex justify-center">
													<Switch
														aria-label={`${copy.title} email`}
														checked={preference.email}
														disabled={!user?.emailVerified}
														onCheckedChange={(email) =>
															save.mutate({
																category: preference.category,
																changes: { email },
															})
														}
													/>
												</div>
											</div>
										);
									})}
								</div>
							)}
						</CardContent>
					</Card>
					{!user?.emailVerified && (
						<p className="text-muted-foreground text-xs">
							Verify your email address to enable email alerts.
						</p>
					)}
					{preferences.data?.email && (
						<p className="text-muted-foreground text-xs">
							Email preferences apply to {preferences.data.email}. Invoices,
							security notices and other account email are always sent.
						</p>
					)}
				</div>
			</div>
		</div>
	);
}
