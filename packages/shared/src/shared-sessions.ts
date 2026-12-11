import { z } from "zod";

// Browser-safe settings for shared coding-agent sessions. Capture, storage and
// rendering live in `ee/shared-sessions`.

/**
 * `member` shares a developer's sessions across the keys they created in the
 * project. `project` shares every session with every key in the project.
 */
export const SHARED_SESSION_SCOPES = ["member", "project"] as const;

export type SharedSessionScope = (typeof SHARED_SESSION_SCOPES)[number];

/** Upper bound: session content lives in the 30-day storage Redis. */
export const SHARED_SESSION_MAX_RETENTION_DAYS = 30;

export const SHARED_SESSION_RETENTION_PRESETS = [1, 7, 14, 30] as const;

export const sharedSessionsConfigSchema = z.object({
	enabled: z.boolean(),
	scope: z.enum(SHARED_SESSION_SCOPES),
	// Whether the gateway adds earlier sessions to a new session's system
	// prompt. Off keeps them reachable through the MCP tools only.
	injectContext: z.boolean(),
	retentionDays: z.number().int().min(1).max(SHARED_SESSION_MAX_RETENTION_DAYS),
});

export type SharedSessionsConfig = z.infer<typeof sharedSessionsConfigSchema>;

export const DEFAULT_SHARED_SESSIONS_CONFIG: SharedSessionsConfig = {
	enabled: false,
	scope: "member",
	injectContext: true,
	retentionDays: SHARED_SESSION_MAX_RETENTION_DAYS,
};

/** The stored column is null until an admin saves the settings once. */
export function resolveSharedSessionsConfig(
	stored: SharedSessionsConfig | null | undefined,
): SharedSessionsConfig {
	const parsed = sharedSessionsConfigSchema.safeParse(stored);
	return parsed.success ? parsed.data : DEFAULT_SHARED_SESSIONS_CONFIG;
}

/** HTTP header the gateway sets when it added shared sessions to a request. */
export const SHARED_SESSIONS_RESPONSE_HEADER = "x-llmgateway-shared-sessions";
