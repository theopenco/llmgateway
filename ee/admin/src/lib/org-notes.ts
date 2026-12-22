import type { useApi } from "@/lib/fetch-client";

/** Query key of an organization's notes, refreshed after a block or unblock. */
export function notesQueryKey($api: ReturnType<typeof useApi>, orgId: string) {
	return $api.queryOptions("get", "/admin/organizations/{orgId}/notes", {
		params: { path: { orgId } },
	}).queryKey;
}
