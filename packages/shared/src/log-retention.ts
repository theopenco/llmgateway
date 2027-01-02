export const LOG_RETENTION_DAYS = 30;

/** Replaces the error text of a log whose payloads were cleared. */
export const EXPIRED_ERROR_TEXT =
	"Error details were cleared after the retention period.";

export function getLogRetentionCutoff(now = new Date()): Date {
	const retentionMs = LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
	return new Date(now.getTime() - retentionMs);
}

export function isRoutingMetadataExpired(
	log: { createdAt: string | Date; routingMetadata?: unknown },
	now = new Date(),
): boolean {
	return (
		log.routingMetadata === null &&
		new Date(log.createdAt) < getLogRetentionCutoff(now)
	);
}
