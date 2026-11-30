"use client";

import { useQueryClient } from "@tanstack/react-query";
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
import { useApi } from "@/lib/fetch-client";

import { PriceChangeScope } from "./price-change-scope";
import { ProviderIssueSettings } from "./provider-issue-settings";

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
	const save = api.useMutation("put", "/notifications/preferences", {
		onMutate: async ({ body }) => {
			await queryClient.cancelQueries({ queryKey });
			// A null field keeps the saved value, so only apply set ones.
			const changes = Object.fromEntries(
				Object.entries(body).filter(([, value]) => value !== null),
			);
			queryClient.setQueryData<NonNullable<typeof preferences.data>>(
				queryKey,
				(data) =>
					data && {
						...data,
						preferences: data.preferences.map((preference) =>
							preference.category === body.category
								? { ...preference, ...changes }
								: preference,
						),
					},
			);
		},
		onSuccess: () => toast.success("Notification preference saved"),
		// The settled refetch restores the saved value.
		onError: () => toast.error("Could not save your notification preference"),
		onSettled: () => {
			// Refetch once the last in-flight save settles, so it can't
			// overwrite a newer optimistic value.
			if (
				queryClient.isMutating({
					mutationKey: ["put", "/notifications/preferences"],
				}) === 1
			) {
				void queryClient.invalidateQueries({ queryKey });
			}
		},
	});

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
									<div className="text-muted-foreground grid grid-cols-[1fr_60px_60px] gap-3 pb-3 text-center text-xs">
										<span />
										<span>In-app</span>
										<span>Email</span>
									</div>
									{preferences.data?.preferences.map((preference) => {
										const copy = DESCRIPTIONS[preference.category];
										// A bundle older than the API has no copy for new categories.
										if (!copy) {
											return null;
										}
										return (
											<div
												key={preference.category}
												className="grid grid-cols-[1fr_60px_60px] items-start gap-3 py-4"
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
																		body: {
																			...preference,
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
																		// Send only the edited setting; null keeps the saved one.
																		body: {
																			...preference,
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
															key={preference.modelIds?.join(",")}
															scope={preference.modelScope}
															modelIds={preference.modelIds ?? []}
															onSave={(value) =>
																save.mutate({
																	body: { ...preference, ...value },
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
																save.mutate({ body: { ...preference, inApp } })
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
															save.mutate({ body: { ...preference, email } })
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
