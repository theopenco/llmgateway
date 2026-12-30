import { apiErrorMessage, isSessionRejected } from "./api-error";
import { MIN_SAMPLED_FOR_RATE } from "./content-filter-ranking";
import { createServerApiClient } from "./server-api";

import type {
	ContentFilterViolationsSort,
	ContentFilterViolationsWindow,
} from "./content-filter-ranking";

export async function getContentFilterViolations(
	window: ContentFilterViolationsWindow,
	sort: ContentFilterViolationsSort = "violations",
) {
	const $api = await createServerApiClient();
	const { data, error, response } = await $api.GET(
		"/admin/content-filter/violations",
		{
			params: {
				query: {
					window,
					sort,
					minSampled: sort === "rate" ? MIN_SAMPLED_FOR_RATE : 0,
				},
			},
		},
	);
	if (isSessionRejected(response)) {
		return null;
	}
	if (!response.ok || !data) {
		throw new Error(
			apiErrorMessage(error, "Failed to load content filter data", response),
		);
	}
	return data;
}

export async function getContentFilterClassifiers(
	window: ContentFilterViolationsWindow,
) {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/content-filter/classifiers", {
		params: { query: { window } },
	});
	return data ?? null;
}

export async function getContentFilterScores(
	window: ContentFilterViolationsWindow,
) {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/content-filter/scores", {
		params: { query: { window } },
	});
	return data ?? null;
}

export type ContentFilterErrorKind =
	| "upstream_4xx"
	| "upstream_5xx"
	| "timeout"
	| "network"
	| "bad_response"
	| "unexpected";

export async function getContentFilterErrors(
	window: ContentFilterViolationsWindow,
	kind?: ContentFilterErrorKind,
) {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/content-filter/errors", {
		params: { query: { window, kind } },
	});
	return data ?? null;
}

export async function getFlaggedPayloads(query: {
	organizationId?: string;
	reported?: "true" | "false";
	group?: "csam" | "sexual" | "cyber";
	provider?: string;
	model?: string;
	source?: "text_only" | "image_attached" | "image" | "not_recorded";
	limit: number;
	offset: number;
}) {
	const $api = await createServerApiClient();
	const { data, response } = await $api.GET(
		"/admin/content-filter/flagged-payloads",
		{ params: { query } },
	);
	return { data: data ?? null, status: response.status };
}

export async function getFlaggedPayload(id: string) {
	const $api = await createServerApiClient();
	const { data, response } = await $api.GET(
		"/admin/content-filter/flagged-payloads/{id}",
		{ params: { path: { id } } },
	);
	return { data: data ?? null, status: response.status };
}

export type ChildSafetyReviewStatus =
	"open" | "suspended" | "dismissed" | "restored" | "all";

export async function getChildSafetyReviewCases(query: {
	status: ChildSafetyReviewStatus;
	limit: number;
	offset: number;
}) {
	const $api = await createServerApiClient();
	const { data, response } = await $api.GET(
		"/admin/content-filter/child-safety-review",
		{ params: { query } },
	);
	return { data: data ?? null, status: response.status };
}

export async function getChildSafetyReviewCase(id: string) {
	const $api = await createServerApiClient();
	const { data, response } = await $api.GET(
		"/admin/content-filter/child-safety-review/{id}",
		{ params: { path: { id } } },
	);
	return { data: data ?? null, status: response.status };
}

export async function getContentFilterFocusOrganizations(
	window: ContentFilterViolationsWindow,
	usedProvider: string,
	usedModel?: string,
	sort: ContentFilterViolationsSort = "rate",
) {
	const $api = await createServerApiClient();
	const { data, error, response } = await $api.GET(
		"/admin/content-filter/violations/organizations",
		{
			params: {
				query: {
					window,
					usedProvider,
					usedModel,
					// This table has no ranking by violation count.
					sort: sort === "violations" ? "rate" : sort,
				},
			},
		},
	);
	if (isSessionRejected(response)) {
		return null;
	}
	if (!response.ok || !data) {
		throw new Error(
			apiErrorMessage(error, "Failed to load content filter data", response),
		);
	}
	return data;
}
