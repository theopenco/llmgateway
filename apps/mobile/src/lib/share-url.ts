import { config } from "@/config";

/** Where a snapshot opens: for anyone, or for one workspace. */
export function shareUrl(id: string, organizationId?: string) {
	return new URL(
		organizationId ? `/org/${organizationId}/chat/${id}` : `/share/${id}`,
		config.webUrl,
	).href;
}
