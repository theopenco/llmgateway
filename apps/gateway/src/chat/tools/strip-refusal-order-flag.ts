/**
 * Drops the internal `refusal_before_content` flag from a chat reply going to
 * an external caller. The flag lets `/v1/responses` and `/v1/messages` keep
 * the model's order; cached entries keep it for them.
 */
export function stripRefusalOrderFlag<T>(response: T): T {
	const choices = (response as { choices?: unknown } | null)?.choices;
	if (!Array.isArray(choices)) {
		return response;
	}
	const flagged = (choice: unknown): boolean => {
		const message = (choice as { message?: unknown } | null)?.message;
		return (
			typeof message === "object" &&
			message !== null &&
			"refusal_before_content" in message
		);
	};
	if (!choices.some(flagged)) {
		return response;
	}
	return {
		...response,
		choices: choices.map((choice: { message?: Record<string, unknown> }) => {
			if (!flagged(choice)) {
				return choice;
			}
			const message = { ...choice.message };
			delete message.refusal_before_content;
			return { ...choice, message };
		}),
	};
}
