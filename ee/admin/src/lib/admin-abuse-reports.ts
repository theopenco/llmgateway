import { createServerApiClient } from "./server-api";

import type {
	AbuseReportCategory,
	AbuseReportStatus,
} from "@llmgateway/shared/abuse-report";

export type AbuseReportStatusFilter = AbuseReportStatus | "open" | "all";

export async function getAbuseReports(query: {
	status: AbuseReportStatusFilter;
	category?: AbuseReportCategory;
	limit: number;
	offset: number;
}) {
	const $api = await createServerApiClient();
	const { data, response } = await $api.GET("/admin/abuse-reports", {
		params: { query },
	});
	return { data: data ?? null, status: response.status };
}

export async function getAbuseReport(id: string) {
	const $api = await createServerApiClient();
	const { data, response } = await $api.GET("/admin/abuse-reports/{id}", {
		params: { path: { id } },
	});
	return { data: data ?? null, status: response.status };
}
