import { Chat } from "@ai-sdk/react";

import type { ChatOnFinishCallback, UIMessage } from "ai";

export type ChatFinish = Parameters<ChatOnFinishCallback<UIMessage>>[0];

/** The saved chat a reply is owed to. */
export interface ReplyTarget {
	chatId: string;
	isNewChat: boolean;
}

export interface ReplyEnd {
	result: ChatFinish;
	reply: ReplyTarget | null;
	error: Error | null;
}

/** The component showing a session. */
export interface ReplyView {
	/** A stream ended: save its reply and show the outcome. */
	onEnd: (end: ReplyEnd) => void | Promise<void>;
	/** The session no longer owes a reply. */
	onIdle: () => void;
}

export interface LoungeSession {
	readonly chat: Chat<UIMessage>;
	/** Hands the session to the view showing it; it outlives its views. */
	bind: (view: ReplyView) => void;
	/**
	 * Names the saved chat a reply is owed to, from before its prompt is saved
	 * until the reply itself is, or clears it. With a user, that user can
	 * resume the reply.
	 */
	track: (reply: ReplyTarget | null, userId?: string) => void;
	replying: () => boolean;
}

// Sessions that owe a reply, by chat id. They live outside React so a reply
// keeps generating after its page unmounts, and the page that reopens the chat
// can show it again.
const replies = new Map<string, { session: LoungeSession; userId: string }>();

export function createLoungeSession(): LoungeSession {
	let reply: ReplyTarget | null = null;
	let error: Error | null = null;
	let view: ReplyView | undefined;
	const session: LoungeSession = {
		chat: new Chat<UIMessage>({
			onError: (failure) => {
				error = failure;
			},
			onFinish: async (result) => {
				const end = { result, reply, error };
				error = null;
				try {
					await view?.onEnd(end);
				} finally {
					if (reply === end.reply) {
						session.track(null);
					}
				}
			},
		}),
		bind: (next) => {
			view = next;
		},
		track: (next, userId) => {
			const owed = reply;
			if (owed && replies.get(owed.chatId)?.session === session) {
				replies.delete(owed.chatId);
			}
			reply = next;
			if (next && userId) {
				replies.set(next.chatId, { session, userId });
			}
			if (owed && !next) {
				view?.onIdle();
			}
		},
		replying: () => reply !== null,
	};
	return session;
}

/** The session that owes this user a reply in the chat, if this tab has one. */
export function findLiveReply(
	chatId: string | null | undefined,
	userId: string | null | undefined,
): LoungeSession | undefined {
	const live = chatId ? replies.get(chatId) : undefined;
	return live && live.userId === userId ? live.session : undefined;
}

/** Stops the reply of a chat that is gone, leaving nothing to save. */
export function discardReply(chatId: string) {
	const live = replies.get(chatId);
	if (live) {
		live.session.track(null);
		void live.session.chat.stop();
	}
}

export function discardReplies() {
	for (const chatId of Array.from(replies.keys())) {
		discardReply(chatId);
	}
}
