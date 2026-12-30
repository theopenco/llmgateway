"use client";

import { useChat } from "@ai-sdk/react";
import { X } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, useRef } from "react";

import { ModelSelector } from "@/components/model-selector";
import { AuthDialog } from "@/components/playground/auth-dialog";
import { ChatSidebar } from "@/components/playground/chat-sidebar";
import { GroupChatUI } from "@/components/playground/group-chat-ui";
import { SidebarProvider } from "@/components/ui/sidebar";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { useRefreshCredits } from "@/hooks/useRefreshCredits";
import { useRefusalText } from "@/hooks/useRefusalText";
import { useUser } from "@/hooks/useUser";
import { playgroundProjectHeaders } from "@/lib/constants";
import { readCouncil } from "@/lib/council-session";
import { requestEnsuredKey } from "@/lib/ensure-key-request";
import { mapModels } from "@/lib/mapmodels";
import { isGroupChatModel } from "@/lib/model-studio";
import { shouldDisableFallback } from "@/lib/no-fallback";
import { getErrorMessage } from "@/lib/utils";

import { getProviderIcon } from "@llmgateway/shared/components";
import { councilInstruction } from "@llmgateway/shared/council";
import { usePostHog } from "@llmgateway/shared/posthog-lazy";
import { reportRefusalMessage } from "@llmgateway/shared/unverified-accounts-client";

import type { GroupMessage } from "@/lib/council-session";
import type { ApiModel, ApiProvider } from "@/lib/fetch-models";
import type { ComboboxModel, Organization, Project } from "@/lib/types";

interface GroupChatClientProps {
	models: ApiModel[];
	providers: ApiProvider[];
	organizations: Organization[];
	selectedOrganization: Organization | null;
	projects: Project[];
	selectedProject: Project | null;
}

export default function GroupChatClient(props: GroupChatClientProps) {
	const { user, isLoading } = useUser();
	const storageKey =
		user && props.selectedProject
			? JSON.stringify([
					"lounge-council",
					user.id,
					props.selectedOrganization?.id,
					props.selectedProject.id,
				])
			: undefined;
	return (
		<Council
			key={storageKey ?? "guest"}
			{...props}
			storageKey={storageKey}
			isAuthenticated={!isLoading && !!user}
			showAuthDialog={!isLoading && !user}
		/>
	);
}

function Council({
	models,
	providers,
	organizations,
	selectedOrganization,
	projects,
	selectedProject,
	storageKey,
	isAuthenticated,
	showAuthDialog,
}: GroupChatClientProps & {
	storageKey?: string;
	isAuthenticated: boolean;
	showAuthDialog: boolean;
}) {
	const refreshCredits = useRefreshCredits();
	const posthog = usePostHog();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();

	const chatModels = useMemo(() => models.filter(isGroupChatModel), [models]);

	const mapped = useMemo(
		() => mapModels(chatModels, providers),
		[chatModels, providers],
	);
	const availableModels: ComboboxModel[] = mapped;
	// Indexed once: the selected-model chips otherwise rescan the ~1k-entry
	// catalogue on every stream-driven re-render.
	const modelById = useMemo(
		() => new Map(availableModels.map((m) => [m.id, m])),
		[availableModels],
	);
	const providerById = useMemo(
		() => new Map(providers.map((p) => [p.id, p])),
		[providers],
	);

	const [restored] = useState(() => readCouncil(storageKey));
	const [selectedModels, setSelectedModels] = useState<string[]>(
		() =>
			restored?.models.filter((id) => modelById.has(id.split(":")[0])) ?? [],
	);
	const [messages, setMessages] = useState<GroupMessage[]>(
		restored?.messages ?? [],
	);
	const [storageFailed, setStorageFailed] = useState(false);
	const [isStreaming, setIsStreaming] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const refusalText = useRefusalText();
	const [initialPrompt, setInitialPrompt] = useState(restored?.topic ?? "");
	const turnsPerRound = 5;
	const turnCounterRef = useRef(Math.max(0, messages.length - 1));
	const tempMessageIdRef = useRef<string | null>(null);
	const lastAssistantTextRef = useRef(restored?.previous ?? "");
	const stoppedRef = useRef<boolean>(false);

	const written = useRef(0);
	useEffect(() => {
		if (!storageKey) {
			return;
		}
		const count = isStreaming ? messages.length - 1 : messages.length;
		if (isStreaming && count <= written.current) {
			return;
		}
		written.current = count;
		try {
			if (count > 0) {
				sessionStorage.setItem(
					storageKey,
					JSON.stringify({
						models: selectedModels,
						messages: messages.slice(0, count),
					}),
				);
			} else {
				sessionStorage.removeItem(storageKey);
			}
			setStorageFailed(false);
		} catch {
			setStorageFailed(true);
		}
	}, [storageKey, messages, selectedModels, isStreaming]);

	const returnUrl = useMemo(() => {
		const search = searchParams.toString();
		return search ? `${pathname}?${search}` : pathname;
	}, [pathname, searchParams]);

	const addModel = (modelId: string) => {
		if (selectedModels.length < 5 && !selectedModels.includes(modelId)) {
			setSelectedModels([...selectedModels, modelId]);
		}
	};

	const removeModel = (modelId: string) => {
		setSelectedModels(selectedModels.filter((m) => m !== modelId));
	};

	// AI SDK chat hook (we'll drive turns manually and map streaming into our UI)
	const {
		messages: aiMessages,
		setMessages: setAiMessages,
		sendMessage,
		stop,
	} = useChat({
		messages: restored?.history,
		// Batch stream chunks: unthrottled, every chunk re-renders the page.
		throttle: 50,
		onError: (e) => {
			// A refusal before the reply arrives as the route's JSON answer.
			const message = getErrorMessage(e);
			setError(refusalText(message));
			reportRefusalMessage(message);
			stoppedRef.current = true;
		},
		onFinish: ({ message, isAbort }) => {
			// Capture final assistant text for chaining to next turn
			const textContent = message.parts
				.filter((p) => p.type === "text")
				.map((p) => p.text)
				.join("");
			lastAssistantTextRef.current = textContent;
			const finishedMessageId = tempMessageIdRef.current;
			setMessages((prev) =>
				prev.map((entry) =>
					entry.id === finishedMessageId
						? {
								...entry,
								content: isAbort
									? `${textContent || entry.content}\n\n[Stopped]`
									: textContent,
							}
						: entry,
				),
			);
			refreshCredits();
		},
	});

	// Reflect AI SDK streaming into the temporary assistant message for current turn
	useEffect(() => {
		const messageId = tempMessageIdRef.current;
		const turn = aiMessages.findLast((message) => message.role === "user");
		if (!messageId || turn?.id !== messageId) {
			return;
		}
		// Find latest assistant message text
		const last = aiMessages.at(-1);
		if (!last || last.role !== "assistant") {
			return;
		}
		const text = (last.parts || [])
			.filter((p) => p.type === "text")
			.map((p) => p.text)
			.join("");
		setMessages((prev) =>
			prev.map((msg) =>
				msg.id === messageId ? { ...msg, content: text } : msg,
			),
		);
	}, [aiMessages]);

	useEffect(
		() => () => {
			stoppedRef.current = true;
			void stop();
		},
		[stop],
	);

	const startConversation = async () => {
		if (
			isStreaming ||
			!selectedProject ||
			!initialPrompt.trim() ||
			selectedModels.length < 2
		) {
			return;
		}
		setError(null);
		setIsStreaming(true);
		stoppedRef.current = false;
		posthog.capture("playground_group_chat_started", {
			models: selectedModels,
			model_count: selectedModels.length,
		});

		try {
			// Refreshes this project's key when another browser rotated it; the
			// server keeps the key and every seat below names the project.
			const ensured = await requestEnsuredKey(selectedProject.id);
			if (!ensured.ok) {
				throw new Error(
					"Could not prepare this organization for chat. Please try again.",
				);
			}
			if (stoppedRef.current) {
				return;
			}
			if (messages.length === 0) {
				setAiMessages([]);
				turnCounterRef.current = 0;
				lastAssistantTextRef.current = "";
				setMessages([
					{
						id: crypto.randomUUID(),
						role: "user",
						content: initialPrompt,
						timestamp: Date.now(),
					},
				]);
			}

			const roundEnd = turnCounterRef.current + turnsPerRound;
			while (!stoppedRef.current && turnCounterRef.current < roundEnd) {
				const currentModel =
					selectedModels[turnCounterRef.current % selectedModels.length]!;
				const messageId = crypto.randomUUID();
				tempMessageIdRef.current = messageId;
				setMessages((prev) => [
					...prev,
					{
						id: messageId,
						role: "assistant",
						content: "",
						model: currentModel,
						timestamp: Date.now(),
					},
				]);
				const instruction = councilInstruction(
					currentModel,
					initialPrompt,
					lastAssistantTextRef.current,
				);
				await sendMessage(
					{
						id: messageId,
						role: "user",
						parts: [{ type: "text", text: instruction }],
					},
					{
						headers: {
							...playgroundProjectHeaders(selectedProject.id),
							...(shouldDisableFallback(currentModel)
								? { "x-no-fallback": "true" }
								: {}),
						},
						body: { model: currentModel },
					},
				);
				turnCounterRef.current += 1;
			}
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: "The discussion could not continue.",
			);
		} finally {
			const unfinishedId = tempMessageIdRef.current;
			setMessages((previous) =>
				previous.filter(
					(message) =>
						message.id !== unfinishedId || message.content.trim().length > 0,
				),
			);
			tempMessageIdRef.current = null;
			setIsStreaming(false);
		}
	};

	const stopConversation = () => {
		stoppedRef.current = true;
		void stop();
	};

	const clearConversation = () => {
		setMessages([]);
		setAiMessages([]);
		setInitialPrompt("");
		turnCounterRef.current = 0;
		setError(null);
		stoppedRef.current = false;
		lastAssistantTextRef.current = "";
	};

	const handleSelectOrganization = (org: Organization | null) => {
		const params = new URLSearchParams(Array.from(searchParams.entries()));
		if (org?.id) {
			params.set("orgId", org.id);
		} else {
			params.delete("orgId");
		}
		params.delete("projectId");
		router.push(params.toString() ? `/group?${params.toString()}` : "/group");
	};

	const handleOrganizationCreated = (org: Organization) => {
		const params = new URLSearchParams(Array.from(searchParams.entries()));
		params.set("orgId", org.id);
		params.delete("projectId");
		router.push(params.toString() ? `/group?${params.toString()}` : "/group");
	};

	const handleSelectProject = (project: Project | null) => {
		if (!project) {
			return;
		}
		const params = new URLSearchParams(Array.from(searchParams.entries()));
		params.set("orgId", project.organizationId);
		params.set("projectId", project.id);
		router.push(params.toString() ? `/group?${params.toString()}` : "/group");
	};

	const handleProjectCreated = (project: Project) => {
		const params = new URLSearchParams(Array.from(searchParams.entries()));
		params.set("orgId", project.organizationId);
		params.set("projectId", project.id);
		router.push(params.toString() ? `/group?${params.toString()}` : "/group");
	};

	return (
		<SidebarProvider>
			<div className="flex h-svh bg-background w-full overflow-hidden">
				<ChatSidebar
					onNewChat={clearConversation}
					onChatSelect={(id) => {
						const params = new URLSearchParams(
							Array.from(searchParams.entries()),
						);
						params.set("id", id);
						router.push(`/?${params.toString()}`);
					}}
					isLoading={isStreaming}
					organizations={organizations}
					selectedOrganization={selectedOrganization}
					onSelectOrganization={handleSelectOrganization}
					onOrganizationCreated={handleOrganizationCreated}
					projects={projects}
					selectedProject={selectedProject}
					onSelectProject={handleSelectProject}
					onProjectCreated={handleProjectCreated}
				/>
				<div className="flex flex-1 flex-col w-full min-h-0 overflow-hidden">
					<header className="shrink-0 flex items-center p-4 border-b bg-background">
						<div className="flex items-center gap-3 min-w-0 flex-1">
							<SidebarTrigger />
							<div className="flex items-center gap-2 flex-1 min-w-0">
								<h2 className="text-lg font-semibold whitespace-nowrap">
									Group Chat · Council
								</h2>
							</div>
						</div>
					</header>

					<div className="flex-1 flex flex-col min-h-0 w-full max-w-4xl mx-auto overflow-hidden">
						{/* Model Selection Panel */}
						<div className="shrink-0 p-4 border-b bg-muted/30">
							<div className="space-y-3">
								<div>
									<h2 className="text-sm font-medium mb-4">
										Your council ({selectedModels.length}/5)
									</h2>
									{selectedModels.length < 5 && (
										<fieldset disabled={!isAuthenticated || isStreaming}>
											<ModelSelector
												models={chatModels}
												providers={providers}
												value=""
												onValueChange={(value) => {
													if (value) {
														addModel(value);
													}
												}}
												placeholder="Invite a model…"
												showRegionalVariants
											/>
										</fieldset>
									)}
								</div>

								{selectedModels.length > 0 && (
									<div className="flex flex-wrap gap-2">
										{selectedModels.map((modelId) => {
											const model = modelById.get(modelId);
											const providerDef = model?.providerId
												? providerById.get(model.providerId)
												: undefined;
											const ProviderIcon = providerDef
												? getProviderIcon(providerDef.id)
												: null;
											const bgTint = providerDef?.color
												? `${providerDef.color}15`
												: undefined;
											const borderTint = providerDef?.color
												? `${providerDef.color}30`
												: undefined;
											return (
												<div
													key={modelId}
													className="flex items-center gap-2 pl-2 pr-1 py-1.5 border rounded-full text-sm"
													style={{
														backgroundColor: bgTint,
														borderColor: borderTint,
													}}
												>
													{ProviderIcon ? (
														<ProviderIcon
															className="h-3.5 w-3.5"
															style={{ color: providerDef?.color ?? undefined }}
														/>
													) : null}
													<span className="max-w-[220px] truncate">
														{model?.name ?? modelId}
													</span>
													<button
														type="button"
														onClick={() => removeModel(modelId)}
														disabled={isStreaming}
														className="rounded-full hover:bg-foreground/10 transition-colors p-1"
														aria-label={`Remove ${model?.name ?? modelId}`}
													>
														<X className="size-3" />
													</button>
												</div>
											);
										})}
									</div>
								)}

								{selectedModels.length === 0 && (
									<p className="text-sm text-muted-foreground">
										Choose 2–5 models. Each gets a turn at the table.
									</p>
								)}
							</div>
						</div>

						<GroupChatUI
							storageFailed={storageFailed}
							messages={messages}
							isStreaming={isStreaming}
							error={error}
							initialPrompt={initialPrompt}
							setInitialPrompt={setInitialPrompt}
							onStart={startConversation}
							onStop={stopConversation}
							onClear={clearConversation}
							selectedModels={selectedModels}
							availableModels={availableModels}
							canStart={
								isAuthenticated &&
								!!selectedProject &&
								selectedModels.length >= 2 &&
								!isStreaming
							}
						/>
					</div>
				</div>
			</div>
			<AuthDialog open={showAuthDialog} returnUrl={returnUrl} />
		</SidebarProvider>
	);
}
