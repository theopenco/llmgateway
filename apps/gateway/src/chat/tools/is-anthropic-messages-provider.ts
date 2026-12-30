/**
 * Providers that speak Anthropic's Messages API wire format (request body,
 * streaming events and response shape), whether first-party or fronted by a
 * cloud vendor.
 */
export function isAnthropicMessagesProvider(provider: string): boolean {
	return (
		provider === "anthropic" ||
		provider === "vertex-anthropic" ||
		provider === "azure-anthropic"
	);
}
