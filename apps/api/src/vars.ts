import type { Variables } from "./auth/config.js";
import type { Env } from "hono/types";

export type AirsideFilingPreview =
	| {
			type: "prices";
			status: string;
			currentPricing: unknown;
			autoApprovesApiPrices: boolean;
	  }
	| {
			type: "fees";
			currentFees: { landingFee: number; trafficDiscount: number } | null;
			autoApprovesApiPrices: boolean;
	  }
	| { type: "delete"; status: string | null };

export interface ServerTypes extends Env {
	Bindings: { airsideFilingPreview?: AirsideFilingPreview };
	Variables: Variables & {
		/** The organization of a verified SCIM token. */
		scimOrgId?: string;
		/** Signs the caller in again. Holds the answer if they may no longer act. */
		recheckSignIn?: () => Promise<{ refusal?: Response }>;
	};
}
