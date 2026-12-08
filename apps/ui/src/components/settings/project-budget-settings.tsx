"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Decimal } from "decimal.js";
import { useEffect, useState } from "react";

import {
	ApiKeyLimitFields,
	buildApiKeyLimitPayload,
	createApiKeyLimitFormValue,
	formatCurrencyAmount,
	formatPeriodWindowLabel,
	type ApiKeyLimitFormValue,
} from "@/components/api-keys/api-key-limit-fields";
import { Button } from "@/lib/components/button";
import { Skeleton } from "@/lib/components/skeleton";
import { useToast } from "@/lib/components/use-toast";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";

function errorMessage(error: unknown): string {
	if (error && typeof error === "object" && "message" in error) {
		const { message } = error as { message: unknown };
		if (typeof message === "string" && message) {
			return message;
		}
	}
	return "Failed to save the project budget.";
}

function UsageRow({
	label,
	used,
	limit,
}: {
	label: string;
	used: string;
	limit: string;
}) {
	const usedAmount = new Decimal(used);
	const limitAmount = new Decimal(limit);
	const ratio = limitAmount.gt(0) ? usedAmount.div(limitAmount).toNumber() : 1;
	const percent = Math.min(100, Math.max(0, ratio * 100));
	const reached = usedAmount.gte(limitAmount);

	return (
		<div className="space-y-1.5">
			<div className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
				<span className="text-muted-foreground">{label}</span>
				<span className={reached ? "font-medium text-destructive" : ""}>
					{formatCurrencyAmount(used)} / {formatCurrencyAmount(limit)}
				</span>
			</div>
			<div className="h-2 overflow-hidden rounded-full bg-muted">
				<div
					className={`h-full ${reached ? "bg-destructive" : "bg-primary"}`}
					style={{ width: `${percent}%` }}
				/>
			</div>
		</div>
	);
}

export function ProjectBudgetSettings({ projectId }: { projectId: string }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const { toast } = useToast();
	const { selectedOrganization } = useDashboardContext();
	// The API rejects budget changes from anyone else, e.g. project admins.
	const canEdit = isOrganizationAdmin(selectedOrganization?.role);

	const queryOptions = api.queryOptions("get", "/projects/{id}", {
		params: { path: { id: projectId } },
	});
	const { data, isError, refetch, isRefetching } = api.useQuery(
		"get",
		"/projects/{id}",
		{ params: { path: { id: projectId } } },
		// Spend aggregates refresh about once a minute.
		{ refetchInterval: 60_000 },
	);
	const project = data?.project;

	const [value, setValue] = useState<ApiKeyLimitFormValue>(() =>
		createApiKeyLimitFormValue(),
	);
	// Resync the form only when the saved limits change, so a spend refresh
	// does not overwrite unsaved edits.
	const savedLimits = project
		? {
				usageLimit: project.usageLimit,
				periodUsageLimit: project.periodUsageLimit,
				periodUsageDurationValue: project.periodUsageDurationValue,
				periodUsageDurationUnit: project.periodUsageDurationUnit,
			}
		: null;
	const savedLimitsKey = JSON.stringify(savedLimits);
	useEffect(() => {
		const limits = JSON.parse(savedLimitsKey) as typeof savedLimits;
		if (limits) {
			setValue(createApiKeyLimitFormValue(limits));
		}
	}, [savedLimitsKey]);

	// Returning the refetch keeps the mutation pending until the saved values
	// are back, so the fields stay locked and no draft is overwritten.
	const updateProject = api.useMutation("patch", "/projects/{id}", {
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: queryOptions.queryKey }),
	});

	if (!project) {
		if (isError) {
			return (
				<div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-4 text-sm">
					<span className="text-muted-foreground">
						Could not load the project budget.
					</span>
					<Button
						variant="outline"
						onClick={() => void refetch()}
						disabled={isRefetching}
					>
						Retry
					</Button>
				</div>
			);
		}
		return <Skeleton className="h-32 w-full" />;
	}

	const onSave = async () => {
		const { error, payload } = buildApiKeyLimitPayload(value);
		if (error) {
			toast({
				title: "Invalid budget",
				description: error,
				variant: "destructive",
			});
			return;
		}
		try {
			await updateProject.mutateAsync({
				params: { path: { id: projectId } },
				body: payload,
			});
			toast({
				title: "Budget saved",
				description: "The project budget applies to new requests right away.",
			});
		} catch (error) {
			toast({
				title: "Error",
				description: errorMessage(error),
				variant: "destructive",
			});
		}
	};

	const period =
		project.periodUsageLimit !== null &&
		project.periodUsageDurationValue !== null &&
		project.periodUsageDurationUnit !== null
			? {
					limit: project.periodUsageLimit,
					label: `Last ${formatPeriodWindowLabel(
						project.periodUsageDurationValue,
						project.periodUsageDurationUnit,
					)}`,
				}
			: null;

	return (
		<div className="space-y-6">
			<div className="space-y-4 rounded-md border p-4">
				{project.usage !== null && (
					<div className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
						<span className="text-muted-foreground">All-time spend</span>
						<span className="font-medium">
							{formatCurrencyAmount(project.usage)}
						</span>
					</div>
				)}
				{project.usage !== null && project.usageLimit !== null && (
					<UsageRow
						label="All-time limit"
						used={project.usage}
						limit={project.usageLimit}
					/>
				)}
				{period && project.currentPeriodUsage !== null && (
					<UsageRow
						label={period.label}
						used={project.currentPeriodUsage}
						limit={period.limit}
					/>
				)}
				<p className="text-muted-foreground text-xs">
					Spend is summed from the project&apos;s API keys and refreshes within
					a few minutes. Once a limit is reached, requests fail with{" "}
					<code>project_usage_limit_exceeded</code>.
				</p>
			</div>

			<fieldset
				disabled={updateProject.isPending || !canEdit}
				className="min-w-0"
			>
				<ApiKeyLimitFields
					idPrefix="project-budget"
					value={value}
					onChange={setValue}
				/>
			</fieldset>

			{canEdit ? (
				<div className="flex justify-end">
					<Button onClick={onSave} disabled={updateProject.isPending}>
						{updateProject.isPending ? "Saving..." : "Save Budget"}
					</Button>
				</div>
			) : (
				<p className="text-muted-foreground text-sm">
					Only organization owners and admins can change the budget.
				</p>
			)}
		</div>
	);
}
