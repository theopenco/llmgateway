/**
 * `system_setting` row: when enabled, gateways with a
 * `RESPONSES_STORAGE_GCS_BUCKET` keep stored responses in Cloud Storage and
 * only the most recent ones in Redis. Off (or missing) keeps them in Redis.
 */
export const RESPONSES_ARCHIVE_SETTING_ID = "responses_archive";

/** Folder of a project's stored responses in the bucket, slash included. */
export function responsesArchivePrefix(projectId: string): string {
	return `responses/v1/${projectId}/`;
}
