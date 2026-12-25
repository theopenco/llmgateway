import type { paths } from "@/lib/api/v1";

const NOTES_PATH: keyof paths = "/admin/organizations/{orgId}/notes";

/**
 * Prefix of every organization's notes query. Refreshed as a whole after a
 * block or re-enable, because a block can also block other organizations.
 */
export const ORG_NOTES_QUERY_KEY = ["get", NOTES_PATH];
