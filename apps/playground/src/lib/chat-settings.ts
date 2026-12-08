export interface ChatSettings {
	model: string;
	webSearch: boolean;
}

export interface StoredChatSettings {
	model?: string | null;
	webSearch?: boolean | null;
}

// Settings a saved chat must be patched with so reopening it restores the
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
