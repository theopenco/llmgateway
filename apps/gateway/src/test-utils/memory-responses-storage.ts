import type { ResponsesStorage } from "@/responses/tools/response-storage.js";

/** In-memory Responses storage for unit tests (TTLs are ignored). */
export class MemoryResponsesStorage implements ResponsesStorage {
	public store = new Map<string, string>();
	public writes = 0;

	public async set(key: string, value: string): Promise<void> {
		this.writes++;
		this.store.set(key, value);
	}

	public async setIfAbsent(key: string, value: string): Promise<boolean> {
		if (this.store.has(key)) {
			return false;
		}
		await this.set(key, value);
		return true;
	}

	public async setMany(
		entries: { key: string; value: string }[],
	): Promise<void> {
		for (const entry of entries) {
			await this.set(entry.key, entry.value);
		}
	}

	public async get(key: string): Promise<string | null> {
		return this.store.get(key) ?? null;
	}

	public async getMany(keys: string[]): Promise<(string | null)[]> {
		return keys.map((key) => this.store.get(key) ?? null);
	}
}
