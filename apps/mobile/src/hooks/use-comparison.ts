import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Alert, Keyboard } from "react-native";

import { refreshChatHistory } from "@/api/chat-history";
import { client, queryClient } from "@/api/client";
import {
	completeComparisonPanel,
	createComparison,
	loadComparison,
} from "@/api/comparison";
import { continueComparison } from "@/api/comparison-tools";
import { ApiError } from "@/api/errors";
import { saveReply } from "@/api/reply";
import { pendingTool, ToolClaimRejectedError } from "@/api/tool-parts";
import { useModels } from "@/hooks/use-models";
import { turnAbilities } from "@/lib/models";
import {
	defaultChatSettings,
	fitChatSettings,
	usePreferences,
} from "@/lib/preferences";

import type { ActiveSkill } from "@/api/chat-context";
import type { Attachment, ChatMessage } from "@/api/chat-messages";
import type { ComparisonPanel } from "@/api/comparison";
import type { ComparisonToolAnswer } from "@/api/comparison-tools";
import type { Reply } from "@/api/reply";
import type { ChatSettings, TurnSettings } from "@/lib/preferences";

/** One question answered by up to three models, each in its own chat. */
export function useComparison({
	chatId,
	organizationId,
	projectId,
	onOpenChat,
	onDraftChange,
	onTurn,
}: {
	chatId?: string;
	organizationId: string;
	projectId: string;
	onOpenChat: (id: string, exit?: boolean) => void;
	onDraftChange?: (pending: boolean) => void;
	/** Called when a turn starts, so the lists can follow the replies. */
	onTurn: () => void;
}) {
	const preferences = usePreferences();
	const catalog = useModels();
	const [id, setId] = useState(chatId);
	const [models, setModels] = useState(["auto", "auto"]);
	const [configuring, setConfiguring] = useState(!chatId);
	const [created, setCreated] = useState<ComparisonPanel[]>();
	const [active, setActive] = useState(0);
	const [prompt, setPrompt] = useState("");
	const [attachments, setAttachments] = useState<Attachment[]>([]);
	const [overrides, setOverrides] = useState<Partial<TurnSettings>>({});
	const [fast, setFast] = useState(false);
	const [skills, setSkills] = useState<ActiveSkill[]>([]);
	const [drafts, setDrafts] = useState<Record<string, Reply>>({});
	const [errors, setErrors] = useState<Record<string, Error>>({});
	const [unsaved, setUnsaved] = useState<string[]>([]);
	const [toolMessages, setToolMessages] = useState<Record<string, ChatMessage>>(
		{},
	);
	const [continuingId, setContinuingId] = useState<string>();
	const abortRef = useRef<AbortController | null>(null);
	useEffect(() => () => abortRef.current?.abort(), []);
	const snapshot = useQuery({
		queryKey: ["comparison-session", id],
		queryFn: () => loadComparison(id!),
		enabled: !!id,
		refetchOnMount: "always",
	});
	const panels =
		created ??
		snapshot.data?.map((item) => ({
			id: item.chat.id,
			model: item.chat.model,
		})) ??
		[];
	const panel = panels[active] ?? panels[0];
	const primaryMessages =
		snapshot.data?.[0]?.messages.map(
			(message) => toolMessages[message.id] ?? message,
		) ?? [];
	const primaryPending = primaryMessages.some((message) =>
		message.toolParts?.some(pendingTool),
	);
	const describe = (panelId: string) => {
		const history = snapshot.data?.find((item) => item.chat.id === panelId);
		const error = errors[panelId];
		const primary = panelId === panels[0]?.id;
		const messages =
			history?.messages.map((message) => toolMessages[message.id] ?? message) ??
			[];
		const last = messages.at(-1);
		const writing = drafts[panelId];
		// The saved reply loads a moment before its draft is cleared.
		const saved =
			!continuingId &&
			!!writing?.content &&
			last?.role === "assistant" &&
			last.content === writing.content;
		const draft = saved ? undefined : writing;
		return {
			primary,
			draft,
			/** The id the draft gets, or keeps, once it is saved. */
			draftId:
				writing?.replyId ?? (primary ? continuingId : undefined) ?? "writing",
			error,
			unsaved: unsaved.includes(panelId),
			messages: messages.filter(
				(message) => !(draft && message.id === continuingId),
			),
			conflict:
				error instanceof ApiError &&
				error.status === 409 &&
				(!continuingId ||
					!primary ||
					!history ||
					!matchesContinuation(
						history.messages,
						continuingId,
						draft?.replyToId,
					)),
			canRetry: messages.some((message) => message.role === "user"),
			canContinue:
				primary &&
				!primaryPending &&
				messages.at(-1)?.metadata?.toolContinuation === true,
		};
	};
	const baseSettings = preferences.data?.chat ?? defaultChatSettings;
	const settings: ChatSettings = {
		...baseSettings,
		webSearch:
			snapshot.data?.some((item) => item.chat.webSearch) ??
			baseSettings.webSearch,
		...overrides,
	};
	const abilitiesOf = (model: string) =>
		turnAbilities(catalog.data?.models, model);
	/** What a model gets with the question, as far as it can use it. */
	const turnFor = (model: string) => ({
		settings: fitChatSettings(settings, abilitiesOf(model)),
		options: { fast: fast && abilitiesOf(model).fast },
		skills,
	});
	const each = (configuring ? models : panels.map((item) => item.model)).map(
		abilitiesOf,
	);
	const abilities = {
		// Every model gets the same files.
		vision: each.every((item) => item.vision),
		audio: each.every((item) => item.audio),
		document: each.every((item) => item.document),
		webSearch: each.some((item) => item.webSearch),
		reasoning: each.some((item) => item.reasoning),
		fast: each.some((item) => item.fast),
		efforts: [...new Set(each.flatMap((item) => item.efforts))],
	};
	const refresh = async (rootId = id) => {
		await queryClient.invalidateQueries({
			queryKey: ["comparison-session", rootId],
		});
		await queryClient.invalidateQueries({ queryKey: ["get", "/chats/{id}"] });
		await refreshChatHistory();
	};
	const send = useMutation({
		mutationFn: async (retryId?: string) => {
			const retry = !!retryId;
			if (primaryPending && (!retry || retryId === panels[0]?.id)) {
				throw new Error("Review the requests in Model 1 before continuing.");
			}
			toolAction.reset();
			Keyboard.dismiss();
			const controller = new AbortController();
			abortRef.current = controller;
			onTurn();
			let current = panels;
			let latest: Awaited<ReturnType<typeof loadComparison>> | undefined;
			if (configuring) {
				current = await createComparison({
					models,
					panels: created ?? [],
					organizationId,
					title: prompt.trim() || attachments[0]?.name || "Model comparison",
					onCreated: (items) => {
						setId(items[0].id);
						setCreated(items);
					},
				});
				setConfiguring(false);
			} else {
				latest = (await snapshot.refetch({ throwOnError: true })).data;
				if (
					!latest?.[0]?.chat.comparisonEnabled ||
					latest.length !== current.length ||
					latest.some((item, index) => item.chat.id !== current[index].id)
				) {
					await queryClient.invalidateQueries({
						queryKey: ["get", "/chats/{id}"],
					});
					throw new Error(
						"Comparison changed. Reopen this chat before sending.",
					);
				}
			}
			if (controller.signal.aborted) {
				await refresh(current[0]?.id);
				return;
			}
			const targets = retry
				? current.filter((item) => item.id === retryId)
				: current;
			const responses: Record<string, Reply> = {};
			const persisted = new Set<string>();
			const asked = new Set<string>();
			const failures: Record<string, Error> = {};
			setErrors((value) =>
				retry
					? Object.fromEntries(
							Object.entries(value).filter(
								([key]) => !targets.some((target) => target.id === key),
							),
						)
					: {},
			);
			setDrafts({});
			const results = await Promise.allSettled(
				targets.map(async (target) => {
					await completeComparisonPanel({
						panel: target,
						snapshot: latest?.find((item) => item.chat.id === target.id),
						primary: target.id === current[0].id,
						projectId,
						prompt,
						attachments,
						...turnFor(target.model),
						signal: controller.signal,
						retry,
						onAsked: () => {
							asked.add(target.id);
						},
						onReply: (reply) => {
							if (reply.replyToId) {
								responses[target.id] = reply;
							}
							setDrafts((value) => ({ ...value, [target.id]: reply }));
						},
						onSaved: () => {
							persisted.add(target.id);
						},
					});
				}),
			);
			results.forEach((result, index) => {
				if (result.status === "rejected") {
					failures[targets[index].id] =
						result.reason instanceof Error
							? result.reason
							: new Error("This model could not respond.");
				}
			});
			setErrors((value) => (retry ? { ...value, ...failures } : failures));
			const pendingSaves = Object.keys(responses).filter(
				(key) => !persisted.has(key),
			);
			setUnsaved(pendingSaves);
			if (pendingSaves.length) {
				setCreated(current);
			}
			await refresh(current[0]?.id);
			setToolMessages({});
			if (!pendingSaves.length) {
				setCreated(undefined);
			}
			setDrafts(
				Object.fromEntries(pendingSaves.map((key) => [key, responses[key]])),
			);
			if (!retry && asked.size) {
				setPrompt("");
				setAttachments([]);
			}
		},
	});
	const toolAction = useMutation({
		mutationFn: async (answer?: ComparisonToolAnswer) => {
			const rootId = panels[0]?.id;
			if (!rootId) {
				throw new Error("Reload this comparison before continuing.");
			}
			const controller = new AbortController();
			abortRef.current = controller;
			let pendingReply: Reply | undefined;
			onTurn();
			try {
				await continueComparison({
					chatId: rootId,
					projectId,
					...turnFor(panels[0].model),
					answer,
					signal: controller.signal,
					onStored: (message) => {
						pendingReply = undefined;
						setToolMessages((current) => ({
							...current,
							[message.id]: message,
						}));
					},
					onReply: (reply, messageId) => {
						pendingReply = reply;
						setContinuingId(messageId);
						setDrafts((current) => ({ ...current, [rootId]: reply }));
					},
				});
			} catch (error) {
				if (pendingReply && error instanceof Error) {
					setErrors((current) => ({ ...current, [rootId]: error }));
				}
				if (error instanceof ToolClaimRejectedError && answer?.messageId) {
					setToolMessages((current) =>
						Object.fromEntries(
							Object.entries(current).filter(
								([key]) => key !== answer.messageId,
							),
						),
					);
				}
				throw error;
			} finally {
				if (pendingReply) {
					setUnsaved((current) => [...new Set([...current, rootId])]);
				} else {
					setContinuingId(undefined);
					setDrafts((current) =>
						Object.fromEntries(
							Object.entries(current).filter(([key]) => key !== rootId),
						),
					);
				}
				await refresh(rootId);
			}
		},
	});
	const changeModel = useMutation({
		mutationFn: async (change: { panelId: string; model: string }) => {
			await client.PATCH("/chats/{id}", {
				params: { path: { id: change.panelId } },
				body: { model: change.model },
			});
			await refresh();
			setCreated(undefined);
		},
	});
	const clearDraft = (panelId: string) => {
		if (unsaved.length === 1) {
			setCreated(undefined);
		}
		if (panelId === panels[0]?.id) {
			setToolMessages({});
			setContinuingId(undefined);
			toolAction.reset();
		}
		setUnsaved((items) => items.filter((key) => key !== panelId));
		setDrafts((items) =>
			Object.fromEntries(
				Object.entries(items).filter(([key]) => key !== panelId),
			),
		);
		setErrors((items) =>
			Object.fromEntries(
				Object.entries(items).filter(([key]) => key !== panelId),
			),
		);
	};
	const save = useMutation({
		mutationFn: async (panelId: string) => {
			const reply = drafts[panelId];
			if (!reply) {
				return;
			}
			if (continuingId && panelId === panels[0]?.id) {
				const current = (await snapshot.refetch({ throwOnError: true }))
					.data?.[0];
				if (
					!current ||
					current.chat.id !== panelId ||
					!matchesContinuation(current.messages, continuingId, reply.replyToId)
				) {
					throw new ApiError(
						"The conversation changed before the reply was saved.",
						409,
					);
				}
				if (!current.messages.at(-1)?.metadata?.toolContinuation) {
					throw new Error(
						"This response is not ready to continue. Try saving again after the connector finishes.",
					);
				}
			}
			await saveReply(
				panelId,
				reply,
				reply.replyId ?? (panelId === panels[0]?.id ? continuingId : undefined),
				reply.replyToId,
			);
			clearDraft(panelId);
			await refresh();
		},
		onError: (error, panelId) =>
			setErrors((current) => ({ ...current, [panelId]: error })),
	});
	const discard = (panelId: string) =>
		Alert.alert(
			"Discard this response?",
			"Only this unsaved response will be removed. Saved messages will stay in history.",
			[
				{ text: "Cancel", style: "cancel" },
				{
					text: "Discard",
					style: "destructive",
					onPress: () => {
						clearDraft(panelId);
						void refresh();
					},
				},
			],
		);
	const exitComparison = useMutation({
		mutationFn: async () => {
			const root = panels[0]?.id;
			if (!root) {
				throw new Error("Reload this comparison before exiting.");
			}
			const result = await client.PATCH("/chats/{id}", {
				params: { path: { id: root } },
				body: { comparisonEnabled: false },
			});
			if (
				result.data?.chat.id !== root ||
				result.data.chat.comparisonEnabled !== false
			) {
				throw new Error("Could not turn off comparison. Please try again.");
			}
			return root;
		},
		onSuccess: (root) => {
			onOpenChat(root, true);
			void refresh(root);
		},
	});
	const busy =
		exitComparison.isPending ||
		send.isPending ||
		save.isPending ||
		changeModel.isPending ||
		toolAction.isPending;
	const hasDraft = send.isPending || toolAction.isPending || unsaved.length > 0;
	useEffect(() => {
		onDraftChange?.(hasDraft);
	}, [hasDraft, onDraftChange]);
	const archived = snapshot.data?.[0]?.chat.status === "archived";
	return {
		id,
		title: snapshot.data?.[0]?.chat.title,
		models,
		setModels,
		configuring,
		created,
		panels,
		panel,
		describe,
		setActive,
		prompt,
		setPrompt,
		attachments,
		setAttachments,
		abilities,
		settings,
		changeSettings: (change: Partial<TurnSettings>) =>
			setOverrides((current) => ({ ...current, ...change })),
		fast: fast && abilities.fast,
		setFast,
		skills,
		setSkills,
		unsaved,
		failed: Object.keys(errors).length > 0,
		primaryPending,
		archived,
		busy,
		loading: !configuring && snapshot.isPending,
		ready: !preferences.isPending && !preferences.isError,
		answering: send.isPending || toolAction.isPending,
		continuing: toolAction.isPending,
		error:
			exitComparison.error ??
			send.error ??
			toolAction.error ??
			snapshot.error ??
			changeModel.error ??
			preferences.error,
		send,
		save,
		toolAction,
		changeModel,
		exitComparison,
		discard,
		stop: () => abortRef.current?.abort(),
	};
}
function matchesContinuation(
	messages: ChatMessage[],
	id: string | undefined,
	prompt: string | undefined,
) {
	return (
		!!id &&
		!!prompt &&
		messages.at(-1)?.id === id &&
		[...messages].reverse().find((message) => message.role === "user")?.id ===
			prompt
	);
}
