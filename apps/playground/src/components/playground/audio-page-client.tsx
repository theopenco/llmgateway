"use client";

import dynamic from "next/dynamic";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { AudioControls } from "@/components/playground/audio-controls";
import { AudioGallery } from "@/components/playground/audio-gallery";
import { AudioHeader } from "@/components/playground/audio-header";
import { AudioSidebar } from "@/components/playground/audio-sidebar";
import { AuthDialog } from "@/components/playground/auth-dialog";
import { ChatPlanUpsell } from "@/components/pricing/chat-plan-upsell";
import { Button } from "@/components/ui/button";
import { SidebarProvider } from "@/components/ui/sidebar";
import { useChatPlanStatus } from "@/hooks/useChatPlanStatus";
import { useLiveOrganization } from "@/hooks/useOrganization";
import { usePendingAudio, withAudioLock } from "@/hooks/usePendingAudio";
import { useAudioHistory } from "@/hooks/usePlaygroundHistory";
import { useRefusalText } from "@/hooks/useRefusalText";
import {
	useStudioSelection,
	replaceStudioItem,
} from "@/hooks/useStudioModelUrl";
import { useUser } from "@/hooks/useUser";
import { getModelAudioConfig } from "@/lib/audio-gen";
import {
	initialAudioModels,
	matchVoice,
	voiceForModel,
} from "@/lib/audio-models";
import { playgroundProjectHeaders } from "@/lib/constants";
import {
	chatPlanCreditErrorMessage,
	isInsufficientCreditsError,
	organizationCreditErrorMessage,
} from "@/lib/credit-error";
import { requestEnsuredKey } from "@/lib/ensure-key-request";
import { mapModels } from "@/lib/mapmodels";
import {
	AUDIO_MODEL_COOKIE,
	getModelPreferenceCookie,
	setModelPreferenceCookie,
} from "@/lib/model-preferences";
import { shouldDisableFallback } from "@/lib/no-fallback";
import { estimateAudioCost } from "@/lib/studio-rate";

import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";
import { usePostHog } from "@llmgateway/shared/posthog-lazy";
import { reportEmailNotVerified } from "@llmgateway/shared/unverified-accounts-client";

import type { AudioBackup } from "@/hooks/usePendingAudio";
import type { AudioFormat, AudioGalleryItem } from "@/lib/audio-gen";
import type { ApiModel, ApiProvider } from "@/lib/fetch-models";
import type { Organization, Project } from "@/lib/types";

// Opened on demand only; lazy loading keeps the Stripe top-up dialog and
// @stripe/react-stripe-js out of the page's initial bundle. It renders
// nothing until opened, so there is no SSR output to lose.
const TopUpCreditsDialog = dynamic(
	() =>
		import("@/components/credits/top-up-credits-dialog").then(
			(m) => m.TopUpCreditsDialog,
		),
	{ ssr: false },
);

interface AudioPageClientProps {
	models: ApiModel[];
	providers: ApiProvider[];
	organizations: Organization[];
	selectedOrganization: Organization | null;
	projects: Project[];
	selectedProject: Project | null;
	initialModelPreference?: string | null;
}

export default function AudioPageClient({
	models,
	providers,
	organizations,
	selectedOrganization,
	projects: _projects,
	selectedProject,
	initialModelPreference,
}: AudioPageClientProps) {
	const { user, isLoading: isUserLoading } = useUser();
	const refusalText = useRefusalText();

	const posthog = usePostHog();
	const pathname = usePathname();
	const router = useRouter();
	const searchParams = useSearchParams();

	const audioGenModels = useMemo(
		() =>
			models.slice().sort((a, b) => {
				const dateA = a.releasedAt
					? new Date(a.releasedAt).getTime()
					: a.createdAt
						? new Date(a.createdAt).getTime()
						: 0;
				const dateB = b.releasedAt
					? new Date(b.releasedAt).getTime()
					: b.createdAt
						? new Date(b.createdAt).getTime()
						: 0;
				return dateB - dateA;
			}),
		[models],
	);

	const availableModels = useMemo(
		() => mapModels(audioGenModels, providers),
		[audioGenModels, providers],
	);

	const {
		selectedModels,
		comparisonMode,
		handleModelChange,
		handleAddModel,
		handleRemoveModel,
		handleComparisonModeChange,
		restoreModels,
		resetComparison,
	} = useStudioSelection(
		() =>
			initialAudioModels(
				[
					searchParams.get("model"),
					getModelPreferenceCookie(AUDIO_MODEL_COOKIE) ??
						initialModelPreference,
				],
				availableModels,
			),
		audioGenModels,
	);
	const [prompt, setPrompt] = useState("");
	const [runs, setActiveItems] = useState<
		(AudioGalleryItem & { ownerId: string })[]
	>([]);
	const activeItems = useMemo(
		() => runs.filter((item) => item.ownerId === user?.id),
		[runs, user?.id],
	);
	const audioIdFromUrl = searchParams.get("id");
	const [selectedItemId, setSelectedItemId] = useState<string | null>(
		audioIdFromUrl,
	);
	const [isGenerating, setIsGenerating] = useState(false);
	const [showTopUp, setShowTopUp] = useState(false);
	// Mounted on first open and kept mounted, so the Stripe chunk is only
	// fetched when the dialog is actually used (see credits-display.tsx).
	const [topUpMounted, setTopUpMounted] = useState(false);

	const configFor = useCallback(
		(selection: string) => {
			const [provider, id] = selection.includes("/")
				? selection.split("/")
				: [undefined, selection];
			const mapping = audioGenModels
				.find((model) => model.id === id)
				?.mappings.find((m) => !provider || m.providerId === provider);
			const config = getModelAudioConfig(selection);
			const voices = mapping?.supportedVoices;
			if (!voices?.length) {
				return config;
			}
			return {
				...config,
				voices,
				defaultVoice: voices.includes(config.defaultVoice)
					? config.defaultVoice
					: voices[0],
			};
		},
		[audioGenModels],
	);
	const primaryConfig = useMemo(
		() => configFor(selectedModels[0] ?? ""),
		[selectedModels, configFor],
	);
	const [voice, setVoice] = useState(primaryConfig.defaultVoice);
	const [audioFormat, setAudioFormat] = useState<AudioFormat>(
		primaryConfig.defaultFormat,
	);
	const [speed, setSpeed] = useState<number>(1);
	const [instructions, setInstructions] = useState("");

	// Auth
	const isAuthenticated = !isUserLoading && !!user;
	const showAuthDialog = !isAuthenticated && !isUserLoading && !user;

	// DB-persisted history
	const { data: historyData, isLoading: isHistoryLoading } = useAudioHistory(
		isAuthenticated,
		selectedOrganization?.id,
	);
	const {
		save: saveAudio,
		backup,
		discard,
		pending,
	} = usePendingAudio(user?.id, selectedOrganization?.id);

	const focusedClip = useRef<string | null>(null);
	const lastRestoredId = useRef<string | null>(null);
	useEffect(
		() => () => {
			focusedClip.current = null;
		},
		[user?.id],
	);

	const galleryItems = useMemo<AudioGalleryItem[]>(() => {
		const historical: AudioGalleryItem[] = (historyData?.items ?? []).map(
			(item) => ({
				id: item.id,
				prompt: item.prompt,
				timestamp: new Date(item.createdAt).getTime(),
				voice: item.voice ?? undefined,
				models: item.models.map((m) => ({ ...m, isLoading: false })),
			}),
		);
		return [
			...activeItems,
			...historical.filter(
				(item) => !activeItems.some((active) => active.id === item.id),
			),
		];
	}, [activeItems, historyData]);

	const displayItems = useMemo<AudioGalleryItem[]>(() => {
		if (activeItems.length > 0) {
			return activeItems;
		}
		if (selectedItemId) {
			const item = galleryItems.find((i) => i.id === selectedItemId);
			return item ? [item] : [];
		}
		return [];
	}, [activeItems, selectedItemId, galleryItems]);

	const persistClip = useCallback(
		async (item: AudioGalleryItem, stored: AudioBackup) => {
			const savedId = await saveAudio(item, stored);
			if (savedId && focusedClip.current === item.id) {
				lastRestoredId.current = savedId;
				setSelectedItemId(savedId);
				replaceStudioItem(pathname, savedId);
			} else if (savedId) {
				toast.success("Audio saved to history");
			}
			setActiveItems((current) =>
				current.filter((clip) => clip.id !== item.id),
			);
		},
		[saveAudio, pathname],
	);

	const returnUrl = useMemo(() => {
		const search = searchParams.toString();
		return search ? `${pathname}?${search}` : pathname;
	}, [pathname, searchParams]);

	const generationIdRef = useRef(0);
	const ensuredProjectRef = useRef<string | null>(null);
	useEffect(() => {
		if (!isAuthenticated || !selectedProject) {
			ensuredProjectRef.current = null;
			return;
		}
		const ensureKey = async () => {
			if (!selectedOrganization) {
				return;
			}
			const projectId = selectedProject.id;
			if (ensuredProjectRef.current === projectId) {
				return;
			}
			try {
				const response = await requestEnsuredKey(projectId, {
					background: true,
				});
				if (response.ok && selectedProject.id === projectId) {
					ensuredProjectRef.current = projectId;
				}
			} catch {
				// ignore
			}
		};
		void ensureKey();
	}, [isAuthenticated, selectedOrganization, selectedProject]);

	useEffect(() => {
		if (selectedModels.length > 0) {
			setModelPreferenceCookie(AUDIO_MODEL_COOKIE, selectedModels.join(","));
		}
	}, [selectedModels]);

	// Sync URL → state for back/forward navigation
	useEffect(() => {
		if (audioIdFromUrl !== selectedItemId) {
			setSelectedItemId(audioIdFromUrl);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [audioIdFromUrl]);

	const restoreSelection = useCallback(
		(item: AudioGalleryItem, open = false) => {
			const music = !!getModelAudioConfig(item.models[0]?.modelId ?? "").music;
			const matchesKind = (id: string) =>
				!!getModelAudioConfig(id).music === music;
			const restored = initialAudioModels(
				[
					item.models.map((model) => model.modelId).join(","),
					selectedModels[0] && matchesKind(selectedModels[0])
						? selectedModels[0]
						: undefined,
					availableModels.find((model) => matchesKind(model.id))?.id,
				],
				availableModels,
			);
			lastRestoredId.current = item.id;
			const selection = restoreModels(restored, open ? item.id : undefined);
			const savedVoice =
				item.models.find((m) => m.modelId === selection[0])?.voice ??
				item.voice;
			const restoredVoice =
				savedVoice &&
				selection[0] &&
				matchVoice(savedVoice, configFor(selection[0]).voices);
			if (restoredVoice) {
				setVoice(restoredVoice);
			}
		},
		[availableModels, selectedModels, configFor, restoreModels],
	);
	// Reset voice/format/speed when the selected model changes and the current
	// value isn't valid for the new model. Including the values themselves in
	// deps would clobber the user's explicit selection on every re-render.
	useEffect(() => {
		const config = primaryConfig;
		setVoice((current) => voiceForModel(current, config));
		if (!config.availableFormats.includes(audioFormat)) {
			setAudioFormat(config.defaultFormat);
		}
		if (config.supportsSpeed && !config.availableSpeeds.includes(speed)) {
			setSpeed(1);
		}
		if (!config.supportsInstructions) {
			setInstructions("");
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [primaryConfig]);

	useEffect(() => {
		if (!selectedItemId) {
			lastRestoredId.current = null;
			return;
		}
		if (activeItems.length || lastRestoredId.current === selectedItemId) {
			return;
		}
		const item = galleryItems.find((i) => i.id === selectedItemId);
		if (item) {
			restoreSelection(item);
		}
	}, [selectedItemId, activeItems.length, galleryItems, restoreSelection]);

	const getModelName = useCallback(
		(modelId: string) => {
			const model = availableModels.find((m) => m.id === modelId);
			return model?.name ?? modelId;
		},
		[availableModels],
	);

	// In the Chat plan context the plan status endpoint is the source of truth
	// for remaining credits; the org row passed from the server can be stale.
	const isChatPlanContext = Boolean(selectedOrganization?.kind === "chat");
	const { data: chatPlanStatus } = useChatPlanStatus(
		isChatPlanContext && !!user,
	);
	const chatPlanSubscribed = Boolean(
		chatPlanStatus && chatPlanStatus.chatPlan !== "none",
	);

	const generateAudio = useCallback(
		async (overridePrompt?: string | unknown) => {
			const effectivePrompt =
				typeof overridePrompt === "string" ? overridePrompt : prompt;
			if (
				!user?.id ||
				!effectivePrompt.trim() ||
				selectedModels.length === 0 ||
				isGenerating
			) {
				return;
			}

			const modelsToGenerate = comparisonMode
				? selectedModels
				: selectedModels.slice(0, 1);
			if (
				modelsToGenerate.some(
					(id) => !availableModels.some((model) => model.id === id),
				)
			) {
				toast.error("Select an available audio model before generating.");
				return;
			}
			const currentPrompt = effectivePrompt.trim();
			setIsGenerating(true);
			posthog.capture("playground_audio_generated", {
				models: selectedModels,
				model_count: selectedModels.length,
				comparison_mode: comparisonMode,
				voice,
				response_format: audioFormat,
				speed,
				has_instructions: instructions.trim().length > 0,
			});

			const itemId = crypto.randomUUID();
			focusedClip.current = itemId;

			// Create placeholder gallery item
			const placeholderItem: AudioGalleryItem & { ownerId: string } = {
				ownerId: user.id,
				id: itemId,
				prompt: currentPrompt,
				timestamp: Date.now(),
				organizationId: selectedOrganization?.id,
				voice,
				models: modelsToGenerate.map((modelId) => ({
					modelId,
					modelName: getModelName(modelId),
					audio: null,
					isLoading: true,
				})),
			};

			setActiveItems((prev) => [placeholderItem, ...prev]);
			setSelectedItemId(null);
			setPrompt("");

			// Fire requests independently — each updates gallery as audio arrives.
			const generationId = ++generationIdRef.current;
			await withAudioLock(itemId, async () => {
				const received = placeholderItem.models.slice();
				let backedUp = Promise.resolve<AudioBackup>("memory");
				const results = await Promise.all(
					modelsToGenerate.map(async (modelId, slot) => {
						const result = {
							...placeholderItem.models[slot],
							isLoading: false,
						};
						const noFallback = shouldDisableFallback(modelId);
						// Models from different families support different voices, formats
						// and speeds; fall back to each model's defaults when the shared
						// selection isn't valid for it (relevant in comparison mode).
						const config = configFor(modelId);
						const modelVoice = voiceForModel(voice, config);
						const modelFormat = config.availableFormats.includes(audioFormat)
							? audioFormat
							: config.defaultFormat;
						try {
							const response = await fetch("/api/audio", {
								method: "POST",
								headers: {
									"Content-Type": "application/json",
									...playgroundProjectHeaders(selectedProject?.id),
									...(noFallback ? { "x-no-fallback": "true" } : {}),
								},
								body: JSON.stringify({
									model: modelId,
									input: currentPrompt,
									voice: modelVoice,
									response_format: modelFormat,
									...(config.supportsSpeed &&
									config.availableSpeeds.includes(speed) &&
									speed !== 1
										? { speed }
										: {}),
									...(config.supportsInstructions && instructions.trim()
										? { instructions: instructions.trim() }
										: {}),
								}),
							});
							await reportEmailNotVerified(response);

							if (!response.ok) {
								const errorData = await response.json().catch(() => null);
								const rawMessage =
									errorData?.error ??
									`HTTP ${response.status}: ${response.statusText}`;
								throw new Error(
									isChatPlanContext &&
										isInsufficientCreditsError(response.status, rawMessage)
										? chatPlanCreditErrorMessage(chatPlanSubscribed, "audio")
										: organizationCreditErrorMessage(
												rawMessage,
												selectedOrganization?.role,
												response.status,
											),
								);
							}

							const data = await response.json();
							const generatedAudio = data.audio as
								{ base64: string; mediaType: string } | undefined;

							if (!generatedAudio?.base64) {
								throw new Error(
									"The model did not generate any audio. Try a different model.",
								);
							}
							result.audio = generatedAudio;
							result.voice = modelVoice || undefined;
							result.cost = data.cost;
						} catch (error) {
							result.error =
								error instanceof Error
									? error.message
									: "Audio generation failed";
							if (focusedClip.current === itemId) {
								toast.error(refusalText(result.error));
							}
						}
						received[slot] = result;
						const snapshot = { ...placeholderItem, models: received.slice() };
						if (received.some((model) => model.audio)) {
							backedUp = backedUp.then((previous) =>
								backup(snapshot, previous),
							);
							if (
								(await backedUp) !== "complete" &&
								(await backedUp) !== "reclaimed" &&
								snapshot.models.some((model) => model.isLoading)
							) {
								toast.warning(
									"Browser storage is unavailable. Download your audio before reloading.",
								);
							}
						}
						setActiveItems((current) =>
							current.map((item) => (item.id === itemId ? snapshot : item)),
						);
						return result;
					}),
				);
				const delivered = results.some((m) => m.audio);
				if (generationIdRef.current === generationId) {
					setIsGenerating(false);
					if (!delivered) {
						setPrompt((current) => current || currentPrompt);
					}
				}
				if (delivered) {
					await persistClip(
						{ ...placeholderItem, models: results },
						await backedUp,
					);
				} else {
					setActiveItems((current) =>
						current.filter((item) => item.id !== itemId),
					);
				}
			});
		},
		[
			comparisonMode,
			user?.id,
			persistClip,
			backup,
			prompt,
			selectedModels,
			isGenerating,
			availableModels,
			configFor,
			getModelName,
			voice,
			audioFormat,
			speed,
			instructions,
			posthog,
			selectedOrganization,
			selectedProject?.id,
			refusalText,
			isChatPlanContext,
			chatPlanSubscribed,
		],
	);

	const handleSuggestionClick = useCallback(
		(suggestion: string) => {
			setPrompt(suggestion);
			void generateAudio(suggestion);
		},
		[generateAudio],
	);

	const handleNewChat = useCallback(() => {
		focusedClip.current = null;
		setActiveItems([]);
		setSelectedItemId(null);
		setPrompt("");
		setInstructions("");
		setIsGenerating(false);
		resetComparison();
		generationIdRef.current++;
	}, [resetComparison]);

	const handleItemClick = useCallback(
		(itemId: string) => {
			if (
				activeItems.some((item) => item.models.some((model) => model.isLoading))
			) {
				return;
			}
			focusedClip.current = null;
			setSelectedItemId(itemId);
			const item = galleryItems.find((i) => i.id === itemId);
			if (item) {
				restoreSelection(item, true);
			}
		},
		[activeItems, galleryItems, restoreSelection],
	);

	const chatPlanCreditsRemaining =
		chatPlanStatus && chatPlanStatus.chatPlan !== "none"
			? Number(chatPlanStatus.chatPlanCreditsRemaining)
			: 0;
	const billingOrganization = useLiveOrganization(selectedOrganization);
	const isLowCredits =
		!!billingOrganization && Number(billingOrganization.credits) < 1;
	const planExhausted =
		isChatPlanContext &&
		!!chatPlanStatus &&
		Number(chatPlanStatus.regularCredits) + chatPlanCreditsRemaining <= 0;
	const showPlanUpsell = planExhausted && displayItems.length === 0;
	const explainPlanRequired = () => {
		toast.error(chatPlanCreditErrorMessage(chatPlanSubscribed, "audio"));
	};

	const handleSelectOrganization = useCallback(
		(org: Organization | null) => {
			const params = new URLSearchParams(Array.from(searchParams.entries()));
			if (org?.id) {
				params.set("orgId", org.id);
			} else {
				params.delete("orgId");
			}
			params.delete("projectId");
			router.push(params.toString() ? `/audio?${params.toString()}` : "/audio");
		},
		[router, searchParams],
	);

	return (
		<SidebarProvider>
			<div className="flex h-dvh w-full">
				<AudioSidebar
					galleryItems={galleryItems}
					isHistoryLoading={isHistoryLoading}
					onNewChat={handleNewChat}
					onItemClick={handleItemClick}
					organizations={organizations}
					selectedOrganization={selectedOrganization}
					onSelectOrganization={handleSelectOrganization}
					currentItemId={selectedItemId}
				/>
				<div className="flex flex-1 flex-col min-w-0">
					<AudioHeader
						models={audioGenModels}
						providers={providers}
						selectedModels={selectedModels}
						onModelChange={handleModelChange}
						onAddModel={handleAddModel}
						onRemoveModel={handleRemoveModel}
						comparisonMode={comparisonMode}
						onComparisonModeChange={handleComparisonModeChange}
						comparisonDisabled={isGenerating}
					/>
					{isLowCredits &&
						!isChatPlanContext &&
						isOrganizationAdmin(selectedOrganization?.role) && (
							<div className="bg-yellow-50 dark:bg-yellow-900/20 border-b px-4 py-2 flex items-center justify-between">
								<p className="text-sm text-yellow-800 dark:text-yellow-200">
									Low credits remaining. Top up to continue generating audio.
								</p>
								<Button
									variant="outline"
									size="sm"
									onClick={() => {
										setTopUpMounted(true);
										setShowTopUp(true);
									}}
									onMouseEnter={() => setTopUpMounted(true)}
									onFocus={() => setTopUpMounted(true)}
								>
									Top Up
								</Button>
							</div>
						)}
					<fieldset
						disabled={!isAuthenticated}
						className="min-w-0"
						aria-label="Audio generation"
					>
						<AudioControls
							config={primaryConfig}
							balance={
								selectedOrganization?.kind === "chat"
									? "Chat plan"
									: selectedOrganization?.name
							}
							rate={estimateAudioCost(
								audioGenModels,
								comparisonMode ? selectedModels : selectedModels.slice(0, 1),
								prompt,
								speed,
								instructions,
							)}
							prompt={prompt}
							setPrompt={setPrompt}
							selectedModels={selectedModels}
							voice={voice}
							setVoice={setVoice}
							audioFormat={audioFormat}
							setAudioFormat={setAudioFormat}
							speed={speed}
							setSpeed={setSpeed}
							instructions={instructions}
							setInstructions={setInstructions}
							isGenerating={isGenerating}
							onGenerate={planExhausted ? explainPlanRequired : generateAudio}
						/>
					</fieldset>
					<div className="flex-1 overflow-y-auto p-4">
						{pending.map((entry) => (
							<section
								key={entry.item.id}
								className="mx-auto mb-5 max-w-6xl space-y-3 rounded-lg border p-4"
								aria-label="Unsaved audio"
							>
								<div className="flex flex-wrap items-center gap-2">
									<div className="min-w-0 flex-1 basis-52">
										<p role="status" className="text-sm font-medium">
											Audio not saved to history
										</p>
										<p className="text-xs text-muted-foreground">
											{entry.stored === "reclaimed" ? (
												"Another tab recovered this recording. Download any clips you want to keep before leaving."
											) : (
												<>
													{entry.stored === "complete"
														? "A copy is in this browser."
														: "Download before reloading. The full recording could not be stored in this browser."}{" "}
													Retrying won’t generate or charge again.
												</>
											)}
										</p>
									</div>
									{entry.stored !== "reclaimed" && (
										<Button
											size="sm"
											disabled={entry.saving}
											onClick={() => void persistClip(entry.item, entry.stored)}
										>
											{entry.saving ? "Saving…" : "Retry saving audio"}
										</Button>
									)}
									<Button
										size="sm"
										variant="outline"
										disabled={entry.saving}
										onClick={() => void discard(entry)}
									>
										Discard
									</Button>
								</div>
								<AudioGallery
									items={[entry.item]}
									onSuggestionClick={handleSuggestionClick}
								/>
							</section>
						))}
						{showPlanUpsell ? (
							<ChatPlanUpsell
								noun="audio"
								isAuthenticated={!!user}
								subscribed={chatPlanSubscribed}
							/>
						) : (
							<div className="max-w-6xl mx-auto">
								{(!pending.length || displayItems.length > 0) && (
									<AudioGallery
										music={primaryConfig.music}
										items={displayItems}
										onSuggestionClick={handleSuggestionClick}
									/>
								)}
							</div>
						)}
					</div>
				</div>
			</div>
			<AuthDialog open={showAuthDialog} returnUrl={returnUrl} />
			{topUpMounted && (
				<TopUpCreditsDialog
					open={showTopUp}
					onOpenChange={setShowTopUp}
					organizationId={selectedOrganization?.id}
				/>
			)}
		</SidebarProvider>
	);
}
