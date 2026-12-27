import type {
	ListAppendResult,
	ListEntry,
	ListGuard,
	ListReserveResult,
	ResponsesStorage,
} from "@/responses/tools/response-storage.js";

/** In-memory Responses storage for unit tests (TTLs are ignored). */
export class MemoryResponsesStorage implements ResponsesStorage {
	public store = new Map<string, string>();
	public buffers = new Map<string, Buffer>();
	/** Last TTL written per buffer, touches included. */
	public bufferTtls = new Map<string, number>();
	public lists = new Map<string, string[]>();
	/** Reservation sets: member to expiry ms. */
	public reservations = new Map<string, Map<string, number>>();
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

	public async setBuffer(
		key: string,
		value: Buffer,
		ttlSeconds: number,
	): Promise<void> {
		this.buffers.set(key, value);
		this.bufferTtls.set(key, ttlSeconds);
	}

	public async setBufferIfAbsent(
		key: string,
		value: Buffer,
		ttlSeconds: number,
	): Promise<void> {
		if (!this.buffers.has(key)) {
			await this.setBuffer(key, value, ttlSeconds);
		}
	}

	public async getBuffer(key: string): Promise<Buffer | null> {
		return this.buffers.get(key) ?? null;
	}

	public async getMany(keys: string[]): Promise<(string | null)[]> {
		return keys.map((key) => this.store.get(key) ?? null);
	}

	public async delete(keys: string[]): Promise<void> {
		for (const key of keys) {
			this.store.delete(key);
			this.buffers.delete(key);
			this.lists.delete(key);
			this.reservations.delete(key);
		}
	}

	public async touch(keys: string[], ttlSeconds: number): Promise<void> {
		for (const key of keys) {
			this.touched.add(key);
			if (this.buffers.has(key)) {
				this.bufferTtls.set(key, ttlSeconds);
			}
		}
	}

	public async setManyUnlessDifferent(
		entries: { key: string; value: string }[],
	): Promise<boolean[]> {
		const results: boolean[] = [];
		for (const entry of entries) {
			const current = this.store.get(entry.key);
			if (current === undefined) {
				await this.set(entry.key, entry.value);
			}
			results.push(current === undefined || current === entry.value);
		}
		return results;
	}

	/** Live reservation slots other than `own`, dropping expired ones. */
	private reservedSlots(options: ListGuard, own: string): number {
		const set = this.reservations.get(options.reservationsKey);
		let total = 0;
		for (const [member, expiresAtMs] of set ?? []) {
			if (expiresAtMs <= options.nowMs) {
				set!.delete(member);
			} else if (member !== own) {
				total += Number(member.slice(member.lastIndexOf(":") + 1));
			}
		}
		return total;
	}

	// Synchronous between check and push, so it is atomic like the Redis script.
	public async appendToList(
		key: string,
		entries: ListEntry[],
		options: ListGuard & { reservation?: string },
	): Promise<{ result: ListAppendResult; ids: string[] }> {
		const own = options.reservation ?? "";
		const set = this.reservations.get(options.reservationsKey);
		if (!this.store.has(options.guardKey)) {
			set?.delete(own);
			return { result: "missing", ids: [] };
		}
		const list = this.lists.get(key) ?? [];
		const others = this.reservedSlots(options, own);
		// Only a live reservation exempts the append; expired ones are gone.
		const reserved = own !== "" && (set?.has(own) ?? false);
		if (
			!reserved &&
			list.length + others + entries.length > options.maxLength
		) {
			return { result: "full", ids: [] };
		}
		set?.delete(own);
		const taken = new Set(
			list.map((raw) => (JSON.parse(raw) as { id: string }).id),
		);
		const ids: string[] = [];
		const values: string[] = [];
		for (const entry of entries) {
			const fresh = !taken.has(entry.id);
			const id = fresh ? entry.id : entry.fallbackId;
			taken.add(id);
			ids.push(id);
			values.push(fresh ? entry.value : entry.fallbackValue);
		}
		this.lists.set(key, [...list, ...values]);
		return { result: "appended", ids };
	}

	public async reserveListSpace(
		key: string,
		reservation: { member: string; count: number; expiresAtMs: number },
		options: ListGuard,
	): Promise<ListReserveResult> {
		if (!this.store.has(options.guardKey)) {
			return "missing";
		}
		const length = this.lists.get(key)?.length ?? 0;
		const others = this.reservedSlots(options, reservation.member);
		if (length + others + reservation.count > options.maxLength) {
			return "full";
		}
		const set = this.reservations.get(options.reservationsKey) ?? new Map();
		set.set(reservation.member, reservation.expiresAtMs);
		this.reservations.set(options.reservationsKey, set);
		return "reserved";
	}

	public async releaseListReservation(
		reservationsKey: string,
		member: string,
	): Promise<void> {
		this.reservations.get(reservationsKey)?.delete(member);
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
