import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createStore, keys, set, get, promisifyRequest } from "idb-keyval";
import { useCallback, useMemo } from "react";
import { toast } from "sonner";

import { useSaveAudioHistory } from "@/hooks/usePlaygroundHistory";

import type { AudioGalleryItem } from "@/lib/audio-gen";

const writing = new Set<string>();
const clips = createStore("lounge-unsaved-audio", "clips");
export type AudioBackup = "memory" | "partial" | "complete";
interface PendingClip {
	item: AudioGalleryItem;
	stored: AudioBackup;
	saving: boolean;
}

export function usePendingAudio(
	ownerId: string | undefined,
	organizationId: string | undefined,
) {
	const cache = useQueryClient();
	const legacyScope = JSON.stringify([ownerId, organizationId]);
	const scope = "incremental:" + legacyScope;
	const key = useMemo(() => ["unsaved-audio", scope] as const, [scope]);
	const { mutateAsync } = useSaveAudioHistory();
	const { data: pending = [] } = useQuery({
		queryKey: key,
		enabled: !!ownerId,
		networkMode: "always",
		staleTime: Infinity,
		retry: false,
		queryFn: async (): Promise<PendingClip[]> => {
			const all = await keys<[string, string]>(clips);
			const records = await Promise.all(
				all
					.filter(([owner]) => owner === scope || owner === legacyScope)
					.map((key) =>
						withAudioLock(
							key[1],
							async () => {
								const item = await get<AudioGalleryItem>(key, clips);
								if (
									!item ||
									item.organizationId !== organizationId ||
									writing.has(item.id)
								) {
									return undefined;
								}
								return recoveredClip(item);
							},
							true,
						),
					),
			);
			return records.filter((clip): clip is PendingClip => !!clip);
		},
	});
	const update = useCallback(
		(id: string, entry?: PendingClip) => {
			cache.setQueryData<PendingClip[]>(key, (current = []) => {
				const others = current.filter((clip) => clip.item.id !== id);
				return entry ? [...others, entry] : others;
			});
		},
		[cache, key],
	);
	const forget = useCallback(
		async (item: AudioGalleryItem, stored: AudioBackup) => {
			const id = item.id;
			let retained: AudioGalleryItem | undefined;
			if (stored !== "memory") {
				retained = await clips("readwrite", async (store) => {
					const key = [scope, id];
					const current = await promisifyRequest<AudioGalleryItem | undefined>(
						store.get(key),
					);
					if (current && containsMoreAudio(current, item)) {
						return current;
					}
					store.delete(key);
					store.delete([legacyScope, id]);
					await promisifyRequest(store.transaction);
					return undefined;
				});
			}
			await cache.cancelQueries({ queryKey: key });
			update(id, retained ? recoveredClip(retained) : undefined);
		},
		[cache, key, scope, legacyScope, update],
	);
	const backup = useCallback(
		async (
			item: AudioGalleryItem,
			previous: AudioBackup,
		): Promise<AudioBackup> => {
			if (!ownerId || item.organizationId !== organizationId) {
				return "memory";
			}
			try {
				await set([scope, item.id], item, clips);
				return "complete";
			} catch {
				return previous === "memory" ? "memory" : "partial";
			}
		},
		[ownerId, organizationId, scope],
	);
	const save = useCallback(
		async (item: AudioGalleryItem, stored: AudioBackup) => {
			if (
				!ownerId ||
				item.organizationId !== organizationId ||
				writing.has(item.id)
			) {
				return;
			}
			writing.add(item.id);
			const id = item.id;
			const previous = cache
				.getQueryData<PendingClip[]>(key)
				?.find((entry) => entry.item.id === id);
			if (previous) {
				update(id, { ...previous, saving: true });
			}
			let persisted = stored;
			try {
				if (persisted !== "complete") {
					persisted = await backup(item, persisted);
				}
				const result = await mutateAsync({
					body: {
						id,
						ownerId,
						prompt: item.prompt,
						organizationId: item.organizationId,
						voice: item.voice,
						models: item.models.map(
							({ modelId, modelName, audio, cost, voice, error }) => ({
								modelId,
								modelName,
								audio,
								cost,
								voice,
								error,
							}),
						),
					},
				});
				try {
					await forget(item, persisted);
				} catch {
					update(id);
					toast.warning("Saved, but the browser copy could not be removed.");
				}
				return result.item.id;
			} catch (error) {
				if (
					error &&
					typeof error === "object" &&
					"code" in error &&
					error.code === "audio_deleted"
				) {
					try {
						await forget(item, persisted);
						toast.info("This recording was deleted from history.");
						return;
					} catch {
						toast.error("Discard the browser copy of this deleted recording.");
					}
				}
				const current = await get<AudioGalleryItem>([scope, id], clips).catch(
					() => undefined,
				);
				await cache.cancelQueries({ queryKey: key });
				const newer =
					current &&
					containsMoreAudio(current, item) &&
					!containsMoreAudio(item, current);
				update(
					id,
					newer
						? recoveredClip(current)
						: { item, stored: persisted, saving: false },
				);
				return;
			} finally {
				writing.delete(id);
			}
		},
		[
			cache,
			key,
			backup,
			ownerId,
			organizationId,
			scope,
			update,
			forget,
			mutateAsync,
		],
	);
	const discard = async (entry: PendingClip) => {
		if (
			entry.saving ||
			audioRunActive(entry.item.id) ||
			!window.confirm("Discard this unsaved recording from this browser?")
		) {
			return;
		}
		try {
			await forget(entry.item, entry.stored);
		} catch {
			toast.error("Could not remove this browser copy.");
		}
	};
	return { save, backup, discard, pending };
}

function audioRunActive(id: string) {
	try {
		return Number(localStorage.getItem("lounge-audio:" + id)) > Date.now();
	} catch {
		return false;
	}
}
async function runWithLease<T>(id: string, task: () => Promise<T>) {
	const key = "lounge-audio:" + id;
	const renew = () => {
		try {
			localStorage.setItem(key, String(Date.now() + 120_000));
		} catch {}
	};
	renew();
	const timer = window.setInterval(renew, 30_000);
	const release = () => {
		window.clearInterval(timer);
		window.removeEventListener("pagehide", release);
		try {
			localStorage.removeItem(key);
		} catch {}
	};
	window.addEventListener("pagehide", release);
	try {
		return await task();
	} finally {
		release();
	}
}
export async function withAudioLock<T>(
	id: string,
	task: () => Promise<T>,
	ifAvailable = false,
) {
	if (audioRunActive(id)) {
		return;
	}
	let acquired = false;
	try {
		if (navigator.locks) {
			return await navigator.locks.request(
				"lounge-audio:" + id,
				{ ifAvailable },
				(lock) => {
					acquired = true;
					return lock ? task() : undefined;
				},
			);
		}
	} catch (error) {
		if (acquired) {
			throw error;
		}
	}
	return ifAvailable ? await task() : await runWithLease(id, task);
}

function recoveredClip(item: AudioGalleryItem): PendingClip {
	const models = item.models.map((model) =>
		model.isLoading
			? {
					...model,
					isLoading: false,
					error: "No audio was received before leaving the page.",
				}
			: model,
	);
	return { item: { ...item, models }, stored: "complete", saving: false };
}
function containsMoreAudio(source: AudioGalleryItem, other: AudioGalleryItem) {
	return source.models.some(
		(model, index) => model.audio && !other.models[index]?.audio,
	);
}
