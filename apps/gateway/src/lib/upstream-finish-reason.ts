export function isUpstreamFailure(reason: unknown): boolean {
	return (
		reason === "abort" ||
		reason === "error" ||
		reason === "network_error" ||
		reason === "timeout" ||
		reason === "upstream_error"
	);
}

export function failedChoiceReason(
	choices: unknown,
	failedIndices?: Set<number>,
): string | null {
	if (!Array.isArray(choices)) {
		return null;
	}
	let failure: string | null = null;
	for (let position = 0; position < choices.length; position++) {
		const choice = choices[position];
		const reason: unknown = choice?.finish_reason;
		if (typeof reason === "string" && isUpstreamFailure(reason)) {
			failure ??= reason;
			failedIndices?.add(choice.index ?? position);
		}
	}
	return failure;
}
