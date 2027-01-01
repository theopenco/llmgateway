"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";

import { CostByModelChart } from "@/components/cost-by-model-chart";
import { useUsageMode } from "@/components/usage-mode-selector";
import { useHistoryClient } from "@/lib/history-client";

import { useModelView } from "@llmgateway/shared/model-view-client";

import type { GlobalStatsModelView } from "@/lib/types";

const VALID_MODEL_VIEWS: GlobalStatsModelView[] = [
	"mapping",
	"canonical",
	"provider",
];

function parseModelView(
	value: string | null,
	preferred: GlobalStatsModelView,
): GlobalStatsModelView {
	return VALID_MODEL_VIEWS.includes(value as GlobalStatsModelView)
		? (value as GlobalStatsModelView)
		: preferred;
}

export function DashboardCostByModel({
	from,
	to,
}: {
	from?: string;
	to?: string;
}) {
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const { view, setView } = useModelView();
	const modelView = parseModelView(searchParams.get("modelView"), view);
	const history = useHistoryClient();
	const usageMode = useUsageMode();

	const setModelView = useCallback(
		(value: GlobalStatsModelView) => {
			if (value !== "provider") {
				setView(value);
			}
			const params = new URLSearchParams(searchParams.toString());
			params.set("modelView", value);
			router.replace(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[router, pathname, searchParams, setView],
	);

	const fetchDataRange = useCallback(
		async (
			rangeFrom: string | undefined,
			rangeTo: string | undefined,
			view: GlobalStatsModelView,
		) => {
			return await history.globalCostByModel(
				rangeFrom,
				rangeTo,
				view,
				usageMode,
			);
		},
		[history, usageMode],
	);

	return (
		<CostByModelChart
			title="Cost by Model"
			description="Top 20 by cost across all organizations"
			fetchDataRange={fetchDataRange}
			forceRange
			showModelView
			modelView={modelView}
			onModelViewChange={setModelView}
			from={from}
			to={to}
		/>
	);
}
