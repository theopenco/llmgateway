import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	createStore,
	keys,
	set,
	get,
	promisifyRequest,
	del,
	getMany,
} from "idb-keyval";
import { useCallback, useMemo } from "react";
import { toast } from "sonner";

import { useSaveAudioHistory } from "@/hooks/usePlaygroundHistory";

import type { AudioGalleryItem } from "@/lib/audio-gen";

const writing = new Set<string>();
const clips = createStore("lounge-unsaved-audio", "clips");
export type AudioBackup = "memory" | "partial" | "complete" | "reclaimed";
interface PendingClip {
	item: AudioGalleryItem;
	stored: AudioBackup;
	saving: boolean;
	leaseUntil?: number;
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
		refetchInterval: (query) => {
			const next = query.state.data?.reduce(
				(when, entry) => Math.min(when, entry.leaseUntil ?? Infinity),
				Infinity,
			);
			return next && Number.isFinite(next)
				? Math.max(500, next - Date.now())
				: false;
		},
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
								const [item, lease] = await getMany<AudioGalleryItem | number>(
									[key, leaseKey(key[1])],
									clips,
								);
								if (
									!item ||
									typeof item === "number" ||
									item.organizationId !== organizationId ||
									writing.has(item.id)
								) {
									return undefined;
								}
								const clip = recoveredClip(item);
								if (
									typeof lease === "number" &&
									lease > Date.now() &&
									!(await releaseAfterReload(item.id))
								) {
									clip.leaseUntil = lease;
								}
								return clip;
							},
							true,
						),
					),
			);
			const memory =
				cache
					.getQueryData<PendingClip[]>(key)
					?.filter((entry) => entry.saving || entry.stored !== "complete") ??
				[];
			return [
				...memory,
				...records.filter(
					(clip): clip is PendingClip =>
						!!clip && !memory.some((entry) => entry.item.id === clip.item.id),
				),
			];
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
			if (stored !== "memory" && stored !== "reclaimed") {
				retained = await clips("readwrite", async (store) => {
					const key = [scope, id];
					const lease = await promisifyRequest<number | undefined>(
						store.get(leaseKey(id)),
					);
					if (!leasedRuns.has(id) && lease && lease > Date.now()) {
						throw new Error("This recording is still active.");
					}
					const current = await promisifyRequest<AudioGalleryItem | undefined>(
						store.get(key),
					);
					if (current && containsMoreAudio(current, item)) {
						return current;
					}
					store.delete(leaseKey(id));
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
			if (previous === "reclaimed") {
				return previous;
			}
			try {
				if (leasedRuns.has(item.id)) {
					return await clips(
						"readwrite",
						async (store): Promise<AudioBackup> => {
							const key = leaseKey(item.id);
							if (
								previous !== "memory" &&
								!(await promisifyRequest<number | undefined>(store.get(key)))
							) {
								return "reclaimed";
							}
							store.put(Date.now() + leaseTime, key);
							store.put(item, [scope, item.id]);
							await promisifyRequest(store.transaction);
							return "complete";
						},
					);
				}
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
				if (
					persisted === "reclaimed" ||
					(persisted !== "memory" &&
						!(await claimAudioSave(id, scope, legacyScope)))
				) {
					update(id, { item, stored: "reclaimed", saving: false });
					return;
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
			legacyScope,
			update,
			forget,
			mutateAsync,
		],
	);
	const discard = async (entry: PendingClip) => {
		if (
			entry.saving ||
			entry.leaseUntil ||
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
	return {
		save,
		backup,
		discard,
		pending: pending.filter((entry) => !entry.leaseUntil),
	};
}

const leasedRuns = new Set<string>();
const leaseTime = 120_000;
function leaseKey(id: string) {
	return ["producer", id];
}
async function runWithLease<T>(id: string, task: () => Promise<T>) {
	leasedRuns.add(id);
	const key = leaseKey(id);
	const timer = window.setInterval(() => {
		void renewAudioLease(id).catch(() =>
			toast.warning(
				"Browser storage is unavailable. Download your audio before reloading.",
			),
		);
	}, 30_000);
	const releaseOnExit = (event: PageTransitionEvent) => {
		if (!event.persisted) {
			try {
				sessionStorage.setItem("lounge-audio:released:" + id, "1");
			} catch {}
		}
	};
	window.addEventListener("pagehide", releaseOnExit);
	try {
		return await task();
	} finally {
		window.clearInterval(timer);
		window.removeEventListener("pagehide", releaseOnExit);
		leasedRuns.delete(id);
		await del(key, clips).catch(() =>
			toast.warning("Browser recovery may take up to two minutes."),
		);
	}
}
export async function withAudioLock<T>(
	id: string,
	task: () => Promise<T>,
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

async function releaseAfterReload(id: string) {
	const key = "lounge-audio:released:" + id;
	try {
		if (!sessionStorage.getItem(key)) {
			return false;
		}
		await del(leaseKey(id), clips);
		sessionStorage.removeItem(key);
		return true;
	} catch {
		return false;
	}
}

async function renewAudioLease(id: string) {
	return await clips("readwrite", async (store) => {
		const key = leaseKey(id);
		if (!(await promisifyRequest<number | undefined>(store.get(key)))) {
			return false;
		}
		store.put(Date.now() + leaseTime, key);
		await promisifyRequest(store.transaction);
		return true;
	});
}
async function claimAudioSave(id: string, scope: string, legacyScope: string) {
	if (leasedRuns.has(id)) {
		return await renewAudioLease(id);
	}
	return await clips("readwrite", async (store) => {
		const key = leaseKey(id);
		const lease = await promisifyRequest<number | undefined>(store.get(key));
		if (lease && lease > Date.now()) {
			return false;
		}
		if (
			!(await promisifyRequest(store.getKey([scope, id]))) &&
			!(await promisifyRequest(store.getKey([legacyScope, id])))
		) {
			return false;
		}
		store.delete(key);
		await promisifyRequest(store.transaction);
		return true;
	});
}
