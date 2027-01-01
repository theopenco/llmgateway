import type { Variables } from "./auth/config.js";
import type { CatalogueTransaction } from "@llmgateway/actions";
import type { Env } from "hono/types";

export const AIRSIDE_IMAGE_LIMIT_TEST_HEADER = "X-Airside-Image-Limit-Test";

export interface AirsidePreviewStates {
	prices: {
		status: string;
		currentPricing: unknown;
		autoApprovesApiPrices: boolean;
	};
	fees: {
		currentFees: { landingFee: number; trafficDiscount: number } | null;
		autoApprovesApiPrices: boolean;
	};
	delete: { status: string | null };
	metadata: { status: string };
	pause: { status: string; pausedAt: string | null };
	withdraw: { requestedAt: string | null };
	region: { status: string; regionPricing: unknown };
	image: {
		status: string;
		currentLimit: number | null;
		testId: string | null;
		test: { value: number; status: string } | null;
	};
}

export type AirsideFilingPreview = {
	[K in keyof AirsidePreviewStates]: { type: K } & AirsidePreviewStates[K];
}[keyof AirsidePreviewStates];
export type AirsidePreviewCheck<K extends keyof AirsidePreviewStates> = (
	tx: CatalogueTransaction,
	current: AirsidePreviewStates[K],
) => Promise<void>;

export interface ServerTypes extends Env {
	Bindings: {
		airsideFilingPreview?: AirsideFilingPreview;
		airsideMcp?: boolean;
	};
	Variables: Variables & {
		/** The organization of a verified SCIM token. */
		scimOrgId?: string;
		/** Signs the caller in again. Holds the answer if they may no longer act. */
		recheckSignIn?: () => Promise<{ refusal?: Response }>;
	};
}
