export const LOG_RETENTION_DAYS = 30;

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

export interface ZdrCompliancePolicy {
	enabled?: boolean;
	zeroDataRetention?: boolean;
}

export function isZeroDataRetentionEnabled(
	source:
		| { providerCompliancePolicy?: ZdrCompliancePolicy | null }
		| null
		| undefined,
) {
	const policy = source?.providerCompliancePolicy;
	return policy?.enabled === true && policy.zeroDataRetention === true;
}
