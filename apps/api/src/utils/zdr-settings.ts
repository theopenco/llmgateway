export {
	isZeroDataRetentionEnabled,
	type ZdrCompliancePolicy,
} from "@llmgateway/shared/log-retention";
export const zdrCachingConflictMessage =
	"Zero data retention requires response caching to be disabled for every project. Disable project caching before enabling ZDR, or disable ZDR before enabling project caching.";

export const zdrSharedSessionsConflictMessage =
	"Zero data retention requires shared sessions to be off in every project. Turn shared sessions off before enabling ZDR, or disable ZDR before turning shared sessions on.";

export const zdrProviderCachingConflictMessage =
	"Provider prompt caching cannot be enabled while zero data retention is active. Disable ZDR before changing this setting.";
