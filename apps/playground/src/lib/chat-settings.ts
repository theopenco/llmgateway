export interface ChatSettings {
	model: string;
	webSearch: boolean;
}

export interface StoredChatSettings {
	model?: string | null;
	webSearch?: boolean | null;
}

// Settings a saved chat must be patched with so reopening it restores the

export type PersistChatSettings = (
	chatId: string,
	stored: StoredChatSettings | null | undefined,
	current: ChatSettings,
) => void;

// Saves each chat's settings one PATCH at a time, diffing against the last
// write so a switch made while an earlier PATCH is in flight is still saved.
export function createChatSettingsPersister(
	patch: (chatId: string, update: Partial<ChatSettings>) => Promise<unknown>,
): PersistChatSettings {
	const written = new Map<string, StoredChatSettings>();
	const queues = new Map<string, Promise<void>>();

	return (chatId, stored, current) => {
		const base = written.get(chatId) ?? stored;
		const update = getChatSettingsUpdate(base, current);
		if (!update) {
			return;
		}

		written.set(chatId, { ...base, ...update });
		const previous = queues.get(chatId) ?? Promise.resolve();
		queues.set(
			chatId,
			previous.then(() =>
				patch(chatId, update).then(
					() => undefined,
					() => {
						// The mutation's onError reports the failure; diff the next
						// send against the stored chat again so it retries.
						written.delete(chatId);
					},
				),
			),
		);
	};
}

// current selection; null when nothing changed or the stored chat is unknown.
export function getChatSettingsUpdate(
	stored: StoredChatSettings | null | undefined,
	current: ChatSettings,
): Partial<ChatSettings> | null {
	if (!stored) {
		return null;
	}

	const update: Partial<ChatSettings> = {};
	if (current.model && current.model !== stored.model) {
		update.model = current.model;
	}
	if (current.webSearch !== (stored.webSearch ?? false)) {
		update.webSearch = current.webSearch;
	}

	return Object.keys(update).length > 0 ? update : null;
}
