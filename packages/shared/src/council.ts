/** What a council member is asked: open the discussion, or answer it. */
export function councilInstruction(
	currentModel: string,
	topic: string,
	previous: string,
) {
	return previous
		? `You are ${currentModel}, a member of an AI council discussing: "${topic}". Read the discussion so far and challenge the previous argument. Add a concrete counterargument or an overlooked tradeoff. Keep your contribution concise. Previous argument: "${previous}"`
		: `You are ${currentModel}, opening an AI council discussion on: "${topic}". Take a clear stance and present a concise argument with a concrete reason. Other models will challenge your position.`;
}
