import { findOrganizationCachedById } from "@/lib/cached-queries.js";
import { getLicensedOrganizationEnvVariant } from "@/lib/enterprise.js";
import { isEuGatewayMode } from "@/lib/eu-mode.js";

import { contentFilterChecksSkippedTotal } from "@llmgateway/instrumentation/metrics";
import { logger, toError } from "@llmgateway/logger";

import type { EnvVarVariant } from "@llmgateway/models";
import type { ContentFilterClassifier } from "@llmgateway/shared";

interface SkippedContentCheck {
	classifier: ContentFilterClassifier;
	/** The deciding classifier, or the images it delegates to OpenAI. */
	check: "deciding" | "images";
	organizationId: string;
}

/** One log line per kind and check in this time; the counter has them all. */
const LOG_INTERVAL_MS = 60_000;
const lastLoggedAt = new Map<string, number>();

/** Test hook: log the next skipped check again. */
export function resetSkippedContentCheckLog(): void {
	lastLoggedAt.clear();
}

async function findOrganizationKind(
	organizationId: string,
): Promise<"default" | EnvVarVariant | "unknown"> {
	try {
		return (
			getLicensedOrganizationEnvVariant(
				await findOrganizationCachedById(organizationId),
			) ?? "default"
		);
	} catch (error) {
		logger.warn("Organization kind of a skipped content check unknown", {
			organizationId,
			error: toError(error).message,
		});
		return "unknown";
	}
}

/**
 * Count and log a content check that does not run because its classifier has no
 * credential for the organization. Only observes: the request goes on
 * unchecked, as it does without this call, and never waits for it.
 */
export function reportSkippedContentCheck({
	classifier,
	check,
	organizationId,
}: SkippedContentCheck): void {
	// OpenAI and Jev are off in EU mode by design, not for lack of a credential.
	if (isEuGatewayMode() && classifier !== "internal") {
		return;
	}
	void findOrganizationKind(organizationId).then((kind) => {
		contentFilterChecksSkippedTotal.inc({
			classifier,
			check,
			organization_kind: kind,
		});
		const key = [classifier, check, kind].join();
		const now = Date.now();
		if (now - (lastLoggedAt.get(key) ?? -Infinity) < LOG_INTERVAL_MS) {
			return;
		}
		lastLoggedAt.set(key, now);
		logger.warn("Content check skipped: no credential", {
			classifier,
			check,
			organizationKind: kind,
			organizationId,
		});
	});
}
