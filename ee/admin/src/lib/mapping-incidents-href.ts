import {
	UNSTABLE_ERROR_SCOPE_DEFAULT,
	type UnstableErrorScope,
} from "./unstable-mappings-params";

/** One mapping's incidents page, showing the same traffic and error classes. */
export function mappingIncidentsHref(
	model: { providerId: string; usedModel: string },
	{
		includeByok,
		errorScope,
	}: { includeByok: boolean; errorScope: UnstableErrorScope },
): string {
	const params = new URLSearchParams({ mapping: model.usedModel });
	if (includeByok) {
		params.set("includeByok", "true");
	}
	if (errorScope !== UNSTABLE_ERROR_SCOPE_DEFAULT) {
		params.set("errorScope", errorScope);
	}
	return `/providers/${encodeURIComponent(model.providerId)}/incidents?${params}`;
}
