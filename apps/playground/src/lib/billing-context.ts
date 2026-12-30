import { CHAT_CONTEXT_COOKIE } from "@/lib/constants";

/**
 * Records an explicit billing choice: the Chat plan, or a dashboard
 * organization. Pages opened without ?orgId follow it (see `proxy.ts`), and
 * the chat page's funded-organization fallback respects a Chat plan choice.
 */
export function rememberChatPlanChoice(chatPlan: boolean): void {
	document.cookie = chatPlan
		? `${CHAT_CONTEXT_COOKIE}=1; path=/; max-age=31536000; samesite=lax`
		: `${CHAT_CONTEXT_COOKIE}=; path=/; max-age=0; samesite=lax`;
}
