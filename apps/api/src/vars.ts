import type { Variables } from "./auth/config.js";
import type { Env } from "hono/types";

export interface ServerTypes extends Env {
	Variables: Variables & {
		/** The organization of a verified SCIM token. */
		scimOrgId?: string;
	};
}
