import { HTTPException } from "hono/http-exception";

import { logAuditEvent } from "@llmgateway/audit";
import {
	and,
	cdb,
	deleteBatchCredentialsForApiKeys,
	eq,
	ne,
	shortid,
	tables,
} from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

/** A new gateway API key secret. */
export function generateApiKeyToken(): string {
	const prefix =
		process.env.NODE_ENV === "development" ? "llmgdev_" : "llmgtwy_";
	return prefix + shortid(40);
}

/**
 * Replace a key's secret in place. Name, limits, usage, IAM rules and expiry
 * are kept; the old secret stops authenticating immediately.
 */
export async function rollApiKey(
	apiKey: { id: string; description: string },
	organizationId: string,
	userId: string,
) {
	const token = generateApiKeyToken();

	// The cached client's onMutate invalidates the gateway's cached token
	// lookups (Drizzle cache + SWR mirror) for the api_key table; otherwise the
	// old secret would keep authenticating until the cache expired.
	const [updatedApiKey] = await cdb
		.update(tables.apiKey)
		.set(hashApiKeyForStorage(token))
		.where(
			and(eq(tables.apiKey.id, apiKey.id), ne(tables.apiKey.status, "deleted")),
		)
		.returning();
	if (!updatedApiKey) {
		throw new HTTPException(404, { message: "API key not found" });
	}
	// Batches hold the old secret, which no longer authenticates.
	await deleteBatchCredentialsForApiKeys([apiKey.id]);

	await logAuditEvent({
		organizationId,
		userId,
		action: "api_key.roll",
		resourceType: "api_key",
		resourceId: apiKey.id,
		metadata: { resourceName: apiKey.description },
	});

	return { apiKey: updatedApiKey, token };
}
