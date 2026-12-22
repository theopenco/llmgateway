import { HTTPException } from "hono/http-exception";

import {
	assertOrganizationBlockDetails,
	OrganizationBlockDetailsError,
} from "@llmgateway/db";

import type { OrganizationBlockDetails } from "@llmgateway/db";

/** The internal category and comment of a block, or HTTP 400. */
export function requireBlockDetails(details: {
	category?: string | null;
	internalComment?: string | null;
}): OrganizationBlockDetails {
	try {
		return assertOrganizationBlockDetails(details);
	} catch (error) {
		if (error instanceof OrganizationBlockDetailsError) {
			throw new HTTPException(400, { message: error.message });
		}
		throw error;
	}
}
