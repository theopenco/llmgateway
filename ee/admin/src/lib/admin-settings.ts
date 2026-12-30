import { apiErrorMessage, isSessionRejected } from "./api-error";
import { createServerApiClient } from "./server-api";

import type {
	ContentFilterAdditionalBlockGroup,
	SystemBannerSeverity,
} from "@llmgateway/shared";

export async function getCreditPurchaseBlock() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/settings/credit-purchase-block");
	return data ?? null;
}

export async function getDailyVerificationScope() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/settings/daily-verification-scope");
	return data ?? null;
}

export async function getResponsesArchive() {
	const $api = await createServerApiClient();
	const { data, error, response } = await $api.GET(
		"/admin/settings/responses-archive",
	);
	if (isSessionRejected(response)) {
		return null;
	}
	if (!response.ok || !data) {
		throw new Error(
			apiErrorMessage(
				error,
				"Failed to load the stored responses setting",
				response,
			),
		);
	}
	return data;
}

export async function getBlockedSignupCountries() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/settings/blocked-signup-countries");
	return data ?? null;
}

export type ForceThreeDSecureMode = "off" | "any" | "challenge";

export async function getSignInProtection() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/settings/sign-in-protection");
	return data ?? null;
}

export type SignInProtection = NonNullable<
	Awaited<ReturnType<typeof getSignInProtection>>
>;

export async function getForceThreeDSecure() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/settings/force-3ds");
	return data ?? null;
}

export interface SystemBannerSettingInput {
	enabled: boolean;
	message: string;
	severity: SystemBannerSeverity;
	linkUrl: string | null;
	linkLabel: string | null;
}

export async function getSystemBanner() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/settings/banner");
	return data ?? null;
}

export interface ContentFilterSettingsInput {
	enabled: boolean;
	providerIds: string[];
	sampleRatePercent: number;
	enforce: boolean;
	enforceProviderIds: string[];
	devPassEnforceProviderIds: string[];
	enforceSampleRatePercent: number;
	enforceEnterprise: boolean;
	classifier: "openai" | "jev" | "internal";
	shadowClassifiers: ("openai" | "jev" | "internal")[];
	decidingFailureFallback?: "off" | "monitor" | "enforce";
	decidingFailureFallbackGroups?: ("csam" | "sexual" | "cyber")[];
	internalScope: "full" | "latest_turn";
	openaiScope: "full" | "latest_turn";
	spreadModerationKeys?: boolean;
	moderateImages: boolean;
	moderateEmbeddings: boolean;
	blockGroups: ("csam" | "sexual" | "cyber")[] | null;
	additionalBlockGroups?: ContentFilterAdditionalBlockGroup[];
	csamScoreThreshold: number;
	csamBlockScoreThreshold?: number | null;
	lowTrustImageMinorsThreshold?: number | null;
	preserveFlaggedPayloads: boolean;
	preserveFlaggedPayloadsEnterprise: boolean;
	preserveFlaggedGroups: ("csam" | "sexual" | "cyber")[];
	preserveFlaggedImages: boolean;
	preserveImagesMinorsThreshold: number;
	hashFlaggedPayloadImages: boolean;
	storeImageHashes?: boolean;
	storeVideoHashes?: boolean;
	imageSafety: {
		enabled: boolean;
		enforce: boolean;
		sendImages: boolean;
		timeoutMs: number;
		failMode: "open" | "closed_low_trust" | "closed";
		allowInEu: boolean;
	};
	videoSafety: {
		enabled: boolean;
		enforce: boolean;
		sendVideos: boolean;
		timeoutMs: number;
		failMode: "open" | "closed_low_trust" | "closed";
		allowInEu: boolean;
	};
}

export async function getContentFilterSettings() {
	const $api = await createServerApiClient();
	const { data, error, response } = await $api.GET(
		"/admin/settings/content-filter",
	);
	if (isSessionRejected(response)) {
		return null;
	}
	if (!response.ok || !data) {
		throw new Error(
			apiErrorMessage(
				error,
				"Failed to load content filter settings",
				response,
			),
		);
	}
	return data;
}

export async function getEuContentFilterSettings() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/settings/content-filter/eu");
	return data ?? null;
}

export async function getBlockedSignupEmailDomains() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET(
		"/admin/settings/blocked-signup-email-domains",
	);
	return data ?? null;
}

export async function getModelErrorRateAlerts() {
	const $api = await createServerApiClient();
	const { data } = await $api.GET("/admin/settings/model-error-rate-alerts");
	return data ?? null;
}
