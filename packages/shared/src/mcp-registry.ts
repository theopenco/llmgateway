import { z } from "zod";

import { assertSafeUserUrl } from "./url-safety.js";

export const MAX_MCP_SERVERS = 6;
export const mcpServerAlias = z.string().regex(/^[a-z][a-z0-9-]{0,19}$/);
export const mcpRemoteToolName = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
const id = z.string().min(1).max(128);

export const mcpToolGrants = z
	.array(
		z
			.strictObject({
				projectId: id,
				teamId: id.optional(),
				apiKeyId: id.optional(),
				tools: z.array(mcpRemoteToolName).min(1).max(24),
			})
			.refine(
				(grant) => grant.teamId !== undefined || grant.apiKeyId !== undefined,
				{
					message: "Specify a team, an API key, or both.",
				},
			),
	)
	.min(1)
	.max(24);

export type McpToolGrants = z.infer<typeof mcpToolGrants>;

export function mcpServerUrl(value: string): URL {
	const url = assertSafeUserUrl(value);
	if (
		url.username ||
		url.password ||
		url.href.includes("?") ||
		url.href.includes("#")
	) {
		throw new Error(
			"MCP server URLs cannot contain credentials, queries or fragments.",
		);
	}
	return url;
}

export function mcpCredentialScope(alias: string, url: string): string {
	return `mcp-server:${alias}:${url}`;
}
