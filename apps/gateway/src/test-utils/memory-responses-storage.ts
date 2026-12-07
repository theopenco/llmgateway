import type {
	ListAppendResult,
	ResponsesStorage,
} from "@/responses/tools/response-storage.js";

/** In-memory Responses storage for unit tests (TTLs are ignored). */
export class MemoryResponsesStorage implements ResponsesStorage {
	public store = new Map<string, string>();
	public lists = new Map<string, string[]>();
	public touched = new Set<string>();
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

	public async setIfPresent(key: string, value: string): Promise<boolean> {
		if (!this.store.has(key)) {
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

	public async delete(keys: string[]): Promise<void> {
		for (const key of keys) {
			this.store.delete(key);
			this.lists.delete(key);
		}
	}

	public async touch(keys: string[]): Promise<void> {
		for (const key of keys) {
			this.touched.add(key);
		}
	}

	// Synchronous between check and push, so it is atomic like the Redis script.
	public async appendToList(
		key: string,
		values: string[],
		options: { guardKey: string; maxLength: number },
	): Promise<ListAppendResult> {
		if (!this.store.has(options.guardKey)) {
			return "missing";
		}
		const list = this.lists.get(key) ?? [];
		if (list.length + values.length > options.maxLength) {
			return "full";
		}
		this.lists.set(key, [...list, ...values]);
		return "appended";
	}

	public async getList(key: string): Promise<string[]> {
		return [...(this.lists.get(key) ?? [])];
	}

	public async removeFromList(key: string, value: string): Promise<boolean> {
		const list = this.lists.get(key) ?? [];
		const index = list.indexOf(value);
		if (index === -1) {
			return false;
		}
		list.splice(index, 1);
		return true;
	}
}
