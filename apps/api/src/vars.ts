import type { Variables } from "./auth/config.js";
import type { Env } from "hono/types";

export interface AirsideFilingPreview {
	status: string;
	currentPricing: unknown;
	autoApprovesApiPrices: boolean;
}

export interface ServerTypes extends Env {
	Bindings: { airsideFilingPreview?: AirsideFilingPreview };
	Variables: Variables & {
		/** The organization of a verified SCIM token. */
		scimOrgId?: string;
		/** Signs the caller in again. Holds the answer if they may no longer act. */
		recheckSignIn?: () => Promise<{ refusal?: Response }>;
	};
}
