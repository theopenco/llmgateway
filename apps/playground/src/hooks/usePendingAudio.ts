import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createStore, keys, set, get, promisifyRequest } from "idb-keyval";
import { useCallback, useMemo } from "react";
import { toast } from "sonner";

import { useSaveAudioHistory } from "@/hooks/usePlaygroundHistory";

import type { AudioGalleryItem } from "@/lib/audio-gen";

const writing = new Set<string>();
const clips = createStore("lounge-unsaved-audio", "clips");
interface PendingClip {
	item: AudioGalleryItem;
	stored: boolean;
	saving: boolean;
	mayBeActive?: boolean;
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
							async (locked) => {
								const item = await get<AudioGalleryItem>(key, clips);
								if (
									!item ||
									item.organizationId !== organizationId ||
									writing.has(item.id)
								) {
									return undefined;
								}
								return recoveredClip(item, locked);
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
		async (item: AudioGalleryItem, stored: boolean) => {
			const id = item.id;
			let retained: AudioGalleryItem | undefined;
			if (
				stored ||
				(await get<AudioGalleryItem>([scope, id], clips).catch(() => undefined))
			) {
				retained = await clips("readwrite", async (store) => {
					const key = [scope, id];
					const current = await promisifyRequest<AudioGalleryItem | undefined>(
						store.get(key),
					);
					if (
						current?.models.some(
							(model, index) => model.audio && !item.models[index]?.audio,
						)
					) {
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
		async (item: AudioGalleryItem) => {
			if (!ownerId || item.organizationId !== organizationId) {
				return false;
			}
			try {
				await set([scope, item.id], item, clips);
				return true;
			} catch {
				return false;
			}
		},
		[ownerId, organizationId, scope],
	);
	const save = useCallback(
		async (item: AudioGalleryItem, stored = false) => {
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
				if (!persisted) {
					persisted = await backup(item);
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
				await cache.cancelQueries({ queryKey: key });
				update(id, { ...previous, item, stored: persisted, saving: false });
				return;
			} finally {
				writing.delete(id);
			}
		},
		[cache, key, backup, ownerId, organizationId, update, forget, mutateAsync],
	);
	const discard = async (entry: PendingClip) => {
		if (
			entry.saving ||
			entry.mayBeActive ||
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

export async function withAudioLock<T>(
	id: string,
	task: (locked: boolean) => Promise<T>,
	ifAvailable = false,
) {
	let acquired = false;
	try {
		if (navigator.locks) {
			return await navigator.locks.request(
				"lounge-audio:" + id,
				{ ifAvailable },
				(lock) => {
					acquired = true;
					return lock ? task(true) : undefined;
				},
			);
		}
	} catch (error) {
		if (acquired) {
			throw error;
		}
	}
	return await task(false);
}

function recoveredClip(item: AudioGalleryItem, locked = false): PendingClip {
	const models = item.models.map((model) =>
		model.isLoading
			? {
					...model,
					isLoading: false,
					error: locked
						? "No audio was received before leaving the page."
						: "This clip has not arrived yet.",
				}
			: model,
	);
	return {
		item: { ...item, models },
		stored: true,
		saving: false,
		mayBeActive: !locked && item.models.some((model) => model.isLoading),
	};
}
