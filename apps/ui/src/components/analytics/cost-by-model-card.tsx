"use client";

import { useMemo } from "react";

import { useModelView } from "@llmgateway/shared/model-view-client";

import { type ActivityRow, toModelDimensionRows } from "./chart-helpers";
import { DimensionUsageCard } from "./dimension-usage-card";

interface CostByModelCardProps {
	activity: ActivityRow[];
	loading?: boolean;
	description?: string;
}

export function CostByModelCard({
	activity,
	loading = false,
	description = "Top 20 for the selected period",
}: CostByModelCardProps) {
	const { view } = useModelView();
	const rows = useMemo(
		() => toModelDimensionRows(activity, view),
		[activity, view],
	);

	return (
		<DimensionUsageCard
			rows={rows}
			loading={loading}
			title={view === "mapping" ? "Cost by Model Mapping" : "Cost by Model"}
			description={description}
		/>
	);
}
