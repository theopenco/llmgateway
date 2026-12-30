import { useQueryClient } from "@tanstack/react-query";

import { useRefreshCredits } from "@/hooks/useRefreshCredits";
import { useApi } from "@/lib/fetch-client";

import type { paths } from "@/lib/api/v1";

type RealtimeHistoryDetail =
	paths["/playground/realtime-history/{id}"]["get"]["responses"][200]["content"]["application/json"];

export function useImageHistory(enabled = true, organizationId?: string) {
	const api = useApi();
	return api.useQuery(
		"get",
		"/playground/image-history",
		{ params: { query: organizationId ? { organizationId } : {} } },
		{ enabled },
	);
}

// A run is saved once it has been generated, and so billed: each save hook
// below also refreshes the balances in the sidebar, whether the save worked.
export function useSaveImageHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	const refreshCredits = useRefreshCredits();
	return api.useMutation("post", "/playground/image-history/owned", {
		retry: 2,
		retryDelay: (attempt) => (attempt === 0 ? 1000 : 3000),
		onSettled: refreshCredits,
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/image-history").queryKey,
			});
		},
	});
}

export function useRenameImageHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	return api.useMutation("patch", "/playground/image-history/{id}", {
		onSuccess: (_data, variables) => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/image-history").queryKey,
			});
			const id = variables.params?.path?.id;
			if (id) {
				void queryClient.invalidateQueries({
					queryKey: api.queryOptions("get", "/playground/image-history/{id}", {
						params: { path: { id } },
					}).queryKey,
				});
			}
		},
	});
}

export function useDeleteImageHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	return api.useMutation("delete", "/playground/image-history/{id}", {
		onSuccess: (_data, variables) => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/image-history").queryKey,
			});
			const id = variables.params?.path?.id;
			if (id) {
				queryClient.removeQueries({
					queryKey: api.queryOptions("get", "/playground/image-history/{id}", {
						params: { path: { id } },
					}).queryKey,
				});
			}
		},
	});
}

export function useAudioHistory(enabled = true, organizationId?: string) {
	const api = useApi();
	return api.useQuery(
		"get",
		"/playground/audio-history",
		{ params: { query: organizationId ? { organizationId } : {} } },
		{ enabled },
	);
}

export function useSaveAudioHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	const refreshCredits = useRefreshCredits();
	return api.useMutation("post", "/playground/audio-history", {
		networkMode: "always",
		retry: (count, error: unknown) =>
			count === 0 &&
			!(
				error &&
				typeof error === "object" &&
				"code" in error &&
				error.code === "audio_deleted"
			) &&
			(!(error instanceof Error && "status" in error) ||
				Number(error.status) >= 500 ||
				Number(error.status) === 429),
		retryDelay: 1000,
		onSettled: refreshCredits,
		onSuccess: ({ item }, { body }) => {
			const key = api.queryOptions("get", "/playground/audio-history", {
				params: {
					query: body.organizationId
						? { organizationId: body.organizationId }
						: {},
				},
			}).queryKey;
			const owner = queryClient.getQueryData<{ user: { id: string } }>(
				api.queryOptions("get", "/user/me", {}).queryKey,
			)?.user?.id;
			if (owner && owner === body.ownerId) {
				queryClient.setQueryData<{ items: (typeof item)[] }>(
					key,
					(previous) => ({
						items: [
							item,
							...(previous?.items ?? []).filter((row) => row.id !== item.id),
						],
					}),
				);
			}
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/audio-history").queryKey,
			});
		},
	});
}

export function useRenameAudioHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	return api.useMutation("patch", "/playground/audio-history/{id}", {
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/audio-history").queryKey,
			});
		},
	});
}

export function useDeleteAudioHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	return api.useMutation("delete", "/playground/audio-history/{id}", {
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/audio-history").queryKey,
			});
		},
	});
}

export function useDecisionHistory(enabled = true, organizationId?: string) {
	const api = useApi();
	return api.useQuery(
		"get",
		"/playground/decision-history",
		{ params: { query: organizationId ? { organizationId } : {} } },
		{ enabled },
	);
}

// Full run including its input images, fetched only when a run with images
// is opened. Rows never change apart from renames, which invalidate this.
export function useDecisionHistoryItem(id: string | null) {
	const api = useApi();
	return api.useQuery(
		"get",
		"/playground/decision-history/{id}",
		{ params: { path: { id: id ?? "" } } },
		{ enabled: !!id, staleTime: Infinity },
	);
}

export function useSaveDecisionHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	const refreshCredits = useRefreshCredits();
	return api.useMutation("post", "/playground/decision-history", {
		onSettled: refreshCredits,
		onSuccess: (data) => {
			// Seed the detail cache so opening the run that just finished does
			// not download its input images again.
			queryClient.setQueryData(
				api.queryOptions("get", "/playground/decision-history/{id}", {
					params: { path: { id: data.item.id } },
				}).queryKey,
				data,
			);
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/decision-history")
					.queryKey,
			});
		},
	});
}

export function useRenameDecisionHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	return api.useMutation("patch", "/playground/decision-history/{id}", {
		onSuccess: (_data, variables) => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/decision-history")
					.queryKey,
			});
			const id = variables.params?.path?.id;
			if (id) {
				void queryClient.invalidateQueries({
					queryKey: api.queryOptions(
						"get",
						"/playground/decision-history/{id}",
						{ params: { path: { id } } },
					).queryKey,
				});
			}
		},
	});
}

export function useDeleteDecisionHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	return api.useMutation("delete", "/playground/decision-history/{id}", {
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/decision-history")
					.queryKey,
			});
		},
	});
}

export function useRealtimeHistory(enabled = true, organizationId?: string) {
	const api = useApi();
	return api.useQuery(
		"get",
		"/playground/realtime-history",
		{ params: { query: organizationId ? { organizationId } : {} } },
		{ enabled },
	);
}

// Full call including its transcript, fetched only when a call is opened. The
// only writes are title renames and continued-call appends, both of which
// invalidate this query, so the data never goes stale.
export function useRealtimeHistoryItem(id: string | null) {
	const api = useApi();
	return api.useQuery(
		"get",
		"/playground/realtime-history/{id}",
		{ params: { path: { id: id ?? "" } } },
		{ enabled: !!id, staleTime: Infinity },
	);
}

export function useSaveRealtimeHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	const refreshCredits = useRefreshCredits();
	return api.useMutation("post", "/playground/realtime-history", {
		onSettled: refreshCredits,
		onSuccess: (data, variables) => {
			// Seed the detail cache from the request body so opening the call
			// that just ended doesn't round-trip for a transcript we already have.
			if (variables?.body) {
				queryClient.setQueryData(
					api.queryOptions("get", "/playground/realtime-history/{id}", {
						params: { path: { id: data.item.id } },
					}).queryKey,
					{
						item: {
							...data.item,
							transcript: variables.body.transcript,
							usage: variables.body.usage ?? null,
						},
					},
				);
			}
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/realtime-history")
					.queryKey,
			});
		},
	});
}

// Renames a call and/or appends the turns of a continued session to it. Both
// change the detail payload, so it is invalidated alongside the list.
export function useUpdateRealtimeHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	const refreshCredits = useRefreshCredits();
	return api.useMutation("patch", "/playground/realtime-history/{id}", {
		onSettled: (_data, _error, variables) => {
			// A rename costs nothing; a continued call does.
			if (variables.body?.appendTranscript?.length) {
				refreshCredits();
			}
		},
		onSuccess: (data, variables) => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/realtime-history")
					.queryKey,
			});
			const id = variables.params?.path?.id;
			if (!id) {
				return;
			}
			const detailKey = api.queryOptions(
				"get",
				"/playground/realtime-history/{id}",
				{ params: { path: { id } } },
			).queryKey;
			const appended = variables.body?.appendTranscript;
			// Fold the appended turns into the cached detail up front, so a call
			// that just ended reads complete the instant it is opened rather than
			// showing its pre-continuation transcript until the refetch lands.
			// The cache key is tagged as `{}` by openapi-react-query, so the shape
			// has to be reapplied on read.
			const previous = queryClient.getQueryData(detailKey) as
				RealtimeHistoryDetail | undefined;
			if (appended?.length && previous) {
				queryClient.setQueryData(detailKey, {
					item: {
						...previous.item,
						...data.item,
						transcript: [...previous.item.transcript, ...appended],
					},
				});
			}
			void queryClient.invalidateQueries({ queryKey: detailKey });
		},
	});
}

export function useDeleteRealtimeHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	return api.useMutation("delete", "/playground/realtime-history/{id}", {
		onSuccess: (_data, variables) => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/realtime-history")
					.queryKey,
			});
			const id = variables.params?.path?.id;
			if (id) {
				queryClient.removeQueries({
					queryKey: api.queryOptions(
						"get",
						"/playground/realtime-history/{id}",
						{ params: { path: { id } } },
					).queryKey,
				});
			}
		},
	});
}

export function useVideoHistory(enabled = true, organizationId?: string) {
	const api = useApi();
	return api.useQuery(
		"get",
		"/playground/video-history",
		{ params: { query: organizationId ? { organizationId } : {} } },
		{ enabled },
	);
}

export function useSaveVideoHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	const refreshCredits = useRefreshCredits();
	return api.useMutation("post", "/playground/video-history", {
		onSettled: refreshCredits,
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/video-history").queryKey,
			});
		},
	});
}

export function useUpdateVideoHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	const refreshCredits = useRefreshCredits();
	return api.useMutation("patch", "/playground/video-history/{id}", {
		onSettled: (_data, _error, variables) => {
			// A rename costs nothing; a finished video does.
			if (variables.body?.models) {
				refreshCredits();
			}
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/video-history").queryKey,
			});
		},
	});
}

export function useDeleteVideoHistory() {
	const queryClient = useQueryClient();
	const api = useApi();
	return api.useMutation("delete", "/playground/video-history/{id}", {
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/playground/video-history").queryKey,
			});
		},
	});
}
