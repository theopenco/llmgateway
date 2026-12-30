// Unsaved chats share a null database ID, but each New Chat gets its own session.
export function dictationKey(
	sessionId: string,
	chatId: string | null,
	temporary: boolean,
) {
	return JSON.stringify([sessionId, chatId, temporary]);
}

export function bindDictation<T>(
	recognition: { onresult: ((event: T) => void) | null; stop: () => void },
	append: (event: T) => void,
) {
	const handleResult = (event: T) => {
		// A queued callback can outlive the handler it captured.
		if (recognition.onresult === handleResult) {
			append(event);
		}
	};
	recognition.onresult = handleResult;
	return () => {
		recognition.onresult = null;
		recognition.stop();
	};
}
