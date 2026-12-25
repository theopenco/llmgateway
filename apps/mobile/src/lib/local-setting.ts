import { useSyncExternalStore } from "react";
import { Settings } from "react-native";

/** A value kept in the app's own defaults on this device. */
export function createLocalSetting<T>(
	key: string,
	parse: (value: unknown) => T,
) {
	const listeners = new Set<() => void>();
	let cached: { raw: unknown; value: T } | undefined;
	const get = () => {
		const raw: unknown = Settings.get(key);
		if (!cached || cached.raw !== raw) {
			cached = { raw, value: parse(raw) };
		}
		return cached.value;
	};
	const set = (value: T) => {
		const raw = JSON.stringify(value);
		Settings.set({ [key]: raw });
		cached = { raw, value };
		for (const listener of listeners) {
			listener();
		}
	};
	const subscribe = (listener: () => void) => {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	};
	return { get, set, use: () => useSyncExternalStore(subscribe, get) };
}

export function parseJson(value: unknown): unknown {
	if (typeof value !== "string") {
		return undefined;
	}
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}
