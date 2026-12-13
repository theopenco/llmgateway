export function isUpstreamFailure(reason: unknown): boolean {
	return (
		reason === "abort" ||
		reason === "error" ||
		reason === "network_error" ||
		reason === "timeout" ||
		reason === "upstream_error"
	);
}

export function failedChoiceReason(choices: unknown): string | null {
	if (Array.isArray(choices)) {
		for (const choice of choices) {
			const reason: unknown = choice?.finish_reason;
			if (typeof reason === "string" && isUpstreamFailure(reason)) {
				return reason;
			}
		}
	}
	return null;
}
