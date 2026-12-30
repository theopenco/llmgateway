import { HTTPException } from "hono/http-exception";

import {
	getLiveConsumerVersions,
	LOG_QUEUE,
	QUEUE_CONSUMER_VERSION,
} from "@llmgateway/cache";
import {
	ERROR_ALERT_EXCLUSION_LEAD_MS,
	withErrorAlertExclusion,
} from "@llmgateway/shared";

import type { ErrorAlertExclusionState } from "@llmgateway/shared";

/**
 * Refuses to exclude a credential while a worker that ignores exclusions may be
 * running: it would store requests without recording them, and alert on them.
 * `ERROR_ALERT_EXCLUSIONS_ENABLED` is the operator's word that every worker in
 * every region is on this release; one on another Redis is not visible here. An
 * older one that is visible, during a rollout or after a rollback, refuses too.
 * See docs/error-alert-exclusions.md for turning it on and rolling back.
 */
async function assertWorkersRecordExclusions(): Promise<void> {
	if (process.env.ERROR_ALERT_EXCLUSIONS_ENABLED !== "true") {
		throw new HTTPException(409, {
			message:
				"Excluding credentials from error alerts is off. Set ERROR_ALERT_EXCLUSIONS_ENABLED=true on the API once every worker runs this release.",
		});
	}
	const versions = await getLiveConsumerVersions(LOG_QUEUE);
	if (
		versions.length === 0 ||
		versions.some((version) => version !== QUEUE_CONSUMER_VERSION)
	) {
		throw new HTTPException(409, {
			message:
				versions.length === 0
					? "No worker is running, so the exclusion from error alerts would not be recorded. Try again once one is."
					: "A worker of another release is still running and ignores exclusions from error alerts. Try again once it has stopped.",
		});
	}
}

/**
 * The columns for turning a credential's exclusion on or off. Call it in the
 * transaction that writes them, and `assertInTime` right before the commit.
 */
export async function changeErrorAlertExclusion(
	current: ErrorAlertExclusionState,
	exclude: boolean,
) {
	if (exclude && !current.excludeFromErrorAlerts) {
		await assertWorkersRecordExclusions();
	}
	const at = new Date(Date.now() + ERROR_ALERT_EXCLUSION_LEAD_MS);
	const changes = current.excludeFromErrorAlerts !== exclude;
	return {
		columns: withErrorAlertExclusion(current, exclude, at),
		/** Consumers need the rest of the lead to learn about the change. */
		assertInTime() {
			const left = at.getTime() - Date.now();
			if (changes && left < ERROR_ALERT_EXCLUSION_LEAD_MS / 2) {
				throw new HTTPException(503, {
					message: "Saving took too long. Try again.",
				});
			}
		},
	};
}
