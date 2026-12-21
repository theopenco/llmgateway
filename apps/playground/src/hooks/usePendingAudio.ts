import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createStore, del, getMany, keys, set } from "idb-keyval";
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
}

export function usePendingAudio(
	ownerId: string | undefined,
	organizationId: string | undefined,
) {
	const cache = useQueryClient();
	const scope = JSON.stringify([ownerId, organizationId]);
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
			const items = await getMany<AudioGalleryItem>(
				all.filter(([owner]) => owner === scope),
				clips,
			);
			return items.flatMap((item) =>
				item && item.organizationId === organizationId && !writing.has(item.id)
					? [{ item, stored: true, saving: false }]
					: [],
			);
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
		async (id: string, stored: boolean) => {
			if (stored) {
				await del([scope, id], clips);
			}
			await cache.cancelQueries({ queryKey: key });
			update(id);
		},
		[cache, key, scope, update],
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
			if (
				cache
					.getQueryData<PendingClip[]>(key)
					?.some((entry) => entry.item.id === id)
			) {
				update(id, { item, saving: true, stored });
			}
			let persisted = stored;
			try {
				if (!persisted) {
					try {
						await set([scope, id], item, clips);
						persisted = true;
					} catch {
						persisted = false;
					}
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
					await forget(id, persisted);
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
						await forget(id, persisted);
						toast.info("This recording was deleted from history.");
						return;
					} catch {
						toast.error("Discard the browser copy of this deleted recording.");
					}
				}
				await cache.cancelQueries({ queryKey: key });
				update(id, { item, stored: persisted, saving: false });
				return;
			} finally {
				writing.delete(id);
			}
		},
		[cache, key, scope, ownerId, organizationId, update, forget, mutateAsync],
	);
	const discard = async (entry: PendingClip) => {
		if (
			entry.saving ||
			!window.confirm("Discard this unsaved recording from this browser?")
		) {
			return;
		}
		try {
			await forget(entry.item.id, entry.stored);
		} catch {
			toast.error("Could not remove this browser copy.");
		}
	};
	return { save, discard, pending };
}
