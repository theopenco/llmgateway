"use client";

import dynamic from "next/dynamic";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { AuthDialog } from "@/components/playground/auth-dialog";
import {
	ImageControls,
	type ImageOutputFormat,
	type ImageServiceTier,
} from "@/components/playground/image-controls";
import { ImageGallery } from "@/components/playground/image-gallery";
import { ImageHeader } from "@/components/playground/image-header";
import { ImageSidebar } from "@/components/playground/image-sidebar";
import { ChatPlanUpsell } from "@/components/pricing/chat-plan-upsell";
import { Button } from "@/components/ui/button";
import { SidebarProvider } from "@/components/ui/sidebar";
import { useChatPlanStatus } from "@/hooks/useChatPlanStatus";
import { useLiveOrganization } from "@/hooks/useOrganization";
import {
	useImageHistory,
	useSaveImageHistory,
} from "@/hooks/usePlaygroundHistory";
import { useUser } from "@/hooks/useUser";
import { useAppConfig } from "@/lib/config";
import { playgroundProjectHeaders } from "@/lib/constants";
import {
	chatPlanCreditErrorMessage,
	isInsufficientCreditsError,
	organizationCreditErrorMessage,
} from "@/lib/credit-error";
import { toGeneratedImage } from "@/lib/image-download";
import {
	getModelImageConfig,
	historyImage,
	historyInputImage,
	ImageGenerationError,
	inlineImage,
	inlineImageFromDataUrl,
	isSvgMediaType,
	readImageGenerationResponse,
	toDataUrl,
	selectionSupportsSvgOutput,
} from "@/lib/image-gen";
import { mapModels } from "@/lib/mapmodels";
import {
	getModelPreferenceCookie,
	IMAGE_MODEL_COOKIE,
	IMAGE_SERVICE_TIER_COOKIE,
	setModelPreferenceCookie,
} from "@/lib/model-preferences";
import { shouldDisableFallback } from "@/lib/no-fallback";
import { studioRate } from "@/lib/studio-rate";

import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";
import { usePostHog } from "@llmgateway/shared/posthog-lazy";

import type { ApiModel, ApiProvider } from "@/lib/fetch-models";
import type { AspectRatio, GalleryImage, GalleryItem } from "@/lib/image-gen";
import type { ComboboxModel, Organization, Project } from "@/lib/types";

const HISTORY_SAVE_RETRY_DELAYS_MS = [1000, 3000];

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

interface ImagePageClientProps {
	models: ApiModel[];
	providers: ApiProvider[];
	organizations: Organization[];
	selectedOrganization: Organization | null;
	projects: Project[];
	selectedProject: Project | null;
	initialModelPreference?: string | null;
	initialServiceTierPreference?: string | null;
}

export default function ImagePageClient({
	models,
	providers,
	organizations,
	selectedOrganization,
	projects: _projects,
	selectedProject,
	initialModelPreference,
	initialServiceTierPreference,
}: ImagePageClientProps) {
	const { user, isLoading: isUserLoading } = useUser();

	const posthog = usePostHog();
	const config = useAppConfig();
	const pathname = usePathname();
	const router = useRouter();
	const searchParams = useSearchParams();

	// Filter models to image-gen only (includes image-edit models), sorted
	// newest-first by releasedAt with createdAt as fallback. releasedAt comes
	// from the static model definition so the order is stable regardless of
	// when each row was inserted into the gateway DB.
	const imageGenModels = useMemo(
		() =>
			models
				.filter((m) => m.output?.includes("image"))
				.slice()
				.sort((a, b) => {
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

	const mapped = useMemo(
		() => mapModels(imageGenModels, providers),
		[imageGenModels, providers],
	);
	const [availableModels] = useState<ComboboxModel[]>(mapped);

	// State — initialize from URL params, then cookie, then default
	const [selectedModels, setSelectedModels] = useState<string[]>(() => {
		const modelParam = searchParams.get("model");
		if (modelParam) {
			const models = modelParam.split(",").filter(Boolean);
			if (models.length > 0) {
				return models;
			}
		}
		const stored =
			getModelPreferenceCookie(IMAGE_MODEL_COOKIE) ?? initialModelPreference;
		if (stored) {
			const models = stored.split(",").filter(Boolean);
			if (models.length > 0) {
				return models;
			}
		}
		const first = imageGenModels[0];
		return first ? [first.id] : [];
	});
	const [comparisonMode, setComparisonMode] = useState(
		() => searchParams.get("compare") === "1",
	);
	const [prompt, setPrompt] = useState("");
	const [activeItems, setActiveItems] = useState<GalleryItem[]>([]);
	const imageIdFromUrl = searchParams.get("id");
	const [selectedItemId, setSelectedItemId] = useState<string | null>(
		imageIdFromUrl,
	);
	// Bumped on every selection the user drives, so a history save that
	// finishes later only selects its item when the user has not moved on.
	const selectionTokenRef = useRef(0);
	const [isGenerating, setIsGenerating] = useState(false);
	const [showTopUp, setShowTopUp] = useState(false);

	// Image config state
	const [imageAspectRatio, setImageAspectRatio] = useState<AspectRatio>("auto");
	const [imageSize, setImageSize] = useState<string>("1K");
	const [alibabaImageSize, setAlibabaImageSize] = useState<string>(() => {
		const primaryModel = selectedModels[0] ?? "";
		const config = getModelImageConfig(primaryModel);
		return config.isGptImage ? config.defaultSize : "1024x1024";
	});
	const [imageQuality, setImageQuality] = useState<string>(() => {
		const primaryModel = selectedModels[0] ?? "";
		const config = getModelImageConfig(primaryModel);
		return config.defaultQuality ?? "auto";
	});
	const [imageModeration, setImageModeration] = useState<string>(() => {
		const primaryModel = selectedModels[0] ?? "";
		const config = getModelImageConfig(primaryModel);
		return config.defaultModeration ?? "auto";
	});
	const [imageCount, setImageCount] = useState<1 | 2 | 3 | 4>(1);
	const [imageFormat, setImageFormatState] =
		useState<ImageOutputFormat>("image");
	// Read server-side from the cookie so the toggle hydrates in its saved state.
	const [imageServiceTier, setImageServiceTier] = useState<ImageServiceTier>(
		initialServiceTierPreference === "flex" ? "flex" : "default",
	);

	// Input images for image-edit models
	const [inputImages, setInputImages] = useState<
		{ dataUrl: string; mediaType: string }[]
	>([]);

	// Resolve model definitions for all selected models (handles "providerId/modelId" format)
	const selectedModelDefs = useMemo(() => {
		return selectedModels
			.map((modelId) => {
				const canonicalModelId = modelId.includes("/")
					? modelId.split("/").pop()!
					: modelId;
				return imageGenModels.find((m) => m.id === canonicalModelId) ?? null;
			})
			.filter((m): m is NonNullable<typeof m> => m !== null);
	}, [selectedModels, imageGenModels]);

	// Flex is a per-mapping capability, so a pinned "provider/model" only
	// qualifies through that provider's mapping.
	const modelSupportsFlex = useCallback(
		(modelId: string) => {
			const slash = modelId.indexOf("/");
			const providerId = slash >= 0 ? modelId.slice(0, slash) : null;
			const canonicalModelId = slash >= 0 ? modelId.slice(slash + 1) : modelId;
			const def = imageGenModels.find((m) => m.id === canonicalModelId);
			return (
				def?.mappings.some(
					(mapping) =>
						(!providerId || mapping.providerId === providerId) &&
						mapping.status === "active" &&
						mapping.serviceTiers?.includes("flex"),
				) ?? false
			);
		},
		[imageGenModels],
	);
	const supportsFlex = useMemo(
		() =>
			(comparisonMode ? selectedModels : selectedModels.slice(0, 1)).some(
				modelSupportsFlex,
			),
		[comparisonMode, selectedModels, modelSupportsFlex],
	);

	const supportsSvgOutput = useMemo(
		() => selectionSupportsSvgOutput(selectedModels, comparisonMode),
		[selectedModels, comparisonMode],
	);

	// Detect if all selected models support image input (editing)
	const isEditModel = useMemo(() => {
		return (
			selectedModelDefs.length > 0 &&
			selectedModelDefs.every((m) =>
				m.mappings.some((mapping) => mapping.vision === true),
			)
		);
	}, [selectedModelDefs]);

	// Detect if any selected model requires image input
	const requiresImageInput = useMemo(() => {
		return selectedModelDefs.some((m) => m.imageInputRequired === true);
	}, [selectedModelDefs]);

	// Auth
	const isAuthenticated = !isUserLoading && !!user;
	const showAuthDialog = !isAuthenticated && !isUserLoading && !user;

	// DB-persisted history
	const { data: historyData, isLoading: isHistoryLoading } = useImageHistory(
		isAuthenticated,
		selectedOrganization?.id,
	);
	const { mutate: saveImageHistory } = useSaveImageHistory();
	const savedItemIdsRef = useRef<Set<string>>(new Set());
	const saveAttemptsRef = useRef<Map<string, number>>(new Map());
	const [saveRetry, setSaveRetry] = useState(0);
	const saveRetryTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(
		new Set(),
	);
	const pendingSaveRef = useRef<{ localId: string; dbId: string } | null>(null);
	// Items generated this session, keyed by their saved history id. Their
	// previews are already decoded, so the gallery keeps showing them instead of
	// re-downloading the saved copies when the item moves into history.
	const [savedInlineItems, setSavedInlineItems] = useState<
		Record<string, GalleryItem>
	>({});

	// The history list carries counts only; every image is addressed by URL so
	// the page never downloads full-resolution originals up front.
	const galleryItems = useMemo<GalleryItem[]>(() => {
		const historical: GalleryItem[] = (historyData?.items ?? []).map((item) => {
			const inline = savedInlineItems[item.id];
			return {
				id: item.id,
				prompt: item.prompt,
				timestamp: new Date(item.createdAt).getTime(),
				thumbnailUrl: item.models.some((m) => m.imageCount > 0)
					? `${config.apiUrl}/playground/image-history/${item.id}/thumbnail`
					: null,
				inputImages:
					inline?.inputImages ??
					Array.from({ length: item.inputImageCount }, (_, index) =>
						historyInputImage(config.apiUrl, item.id, index),
					),
				models: item.models.map((m, modelIndex) => ({
					modelId: m.modelId,
					modelName: m.modelName,
					imageSize: m.imageSize,
					images:
						inline?.models[modelIndex]?.images ??
						Array.from({ length: m.imageCount }, (_, index) =>
							historyImage(
								config.apiUrl,
								item.id,
								modelIndex,
								index,
								m.mediaTypes[index],
							),
						),
					error: m.error,
					isLoading: false,
				})),
			};
		});
		return [...activeItems, ...historical];
	}, [activeItems, historyData, config.apiUrl, savedInlineItems]);

	const displayItems = useMemo<GalleryItem[]>(() => {
		const item = selectedItemId
			? galleryItems.find((i) => i.id === selectedItemId)
			: undefined;
		if (item) {
			return [item];
		}
		return activeItems;
	}, [activeItems, selectedItemId, galleryItems]);

	// Auto-save completed active items to DB then remove from local state
	useEffect(() => {
		const done = activeItems.filter(
			(item) =>
				item.models.length > 0 &&
				item.models.every((m) => !m.isLoading) &&
				!savedItemIdsRef.current.has(item.id),
		);
		if (done.length === 0) {
			return;
		}
		for (const item of done) {
			savedItemIdsRef.current.add(item.id);
			if (item.models.some((m) => m.images.length > 0)) {
				const selectionToken = selectionTokenRef.current;
				saveImageHistory(
					{
						body: {
							prompt: item.prompt,
							organizationId: item.organizationId,
							inputImages: item.inputImages?.flatMap((image) =>
								image.kind === "inline"
									? [{ dataUrl: toDataUrl(image), mediaType: image.mediaType }]
									: [],
							),
							models: item.models.map((m) => ({
								modelId: m.modelId,
								modelName: m.modelName,
								imageSize: m.imageSize,
								images: m.images.flatMap((image) =>
									image.kind === "inline"
										? [{ base64: image.base64, mediaType: image.mediaType }]
										: [],
								),
								error: m.error,
							})),
						},
					},
					{
						onSuccess: (data) => {
							const newId = data.item.id;
							setSavedInlineItems((prev) => ({ ...prev, [newId]: item }));
							if (selectionTokenRef.current === selectionToken) {
								setSelectedItemId(newId);
								const params = new URLSearchParams(window.location.search);
								params.set("id", newId);
								router.replace(`${pathname}?${params.toString()}`, {
									scroll: false,
								});
							}
							pendingSaveRef.current = { localId: item.id, dbId: newId };
						},
						onError: () => {
							const attempts = (saveAttemptsRef.current.get(item.id) ?? 0) + 1;
							saveAttemptsRef.current.set(item.id, attempts);
							const retryDelay = HISTORY_SAVE_RETRY_DELAYS_MS[attempts - 1];
							if (retryDelay !== undefined) {
								const timer = setTimeout(() => {
									saveRetryTimersRef.current.delete(timer);
									savedItemIdsRef.current.delete(item.id);
									setSaveRetry((n) => n + 1);
								}, retryDelay);
								saveRetryTimersRef.current.add(timer);
								return;
							}
							toast.error(
								"Images were generated but could not be saved to your history.",
							);
						},
					},
				);
			} else {
				setActiveItems((prev) => prev.filter((i) => i.id !== item.id));
			}
		}
	}, [activeItems, saveImageHistory, router, pathname, saveRetry]);

	useEffect(() => {
		const timers = saveRetryTimersRef.current;
		return () => {
			timers.forEach((timer) => clearTimeout(timer));
			timers.clear();
		};
	}, []);

	useEffect(() => {
		const pending = pendingSaveRef.current;
		if (!pending) {
			return;
		}
		const found = historyData?.items.some((i) => i.id === pending.dbId);
		if (found) {
			setActiveItems((prev) => prev.filter((i) => i.id !== pending.localId));
			pendingSaveRef.current = null;
		}
	}, [historyData]);

	const returnUrl = useMemo(() => {
		const search = searchParams.toString();
		return search ? `${pathname}?${search}` : pathname;
	}, [pathname, searchParams]);

	// Ensure playground key
	const pendingRef = useRef(0);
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
				const response = await fetch("/api/ensure-playground-key", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ projectId }),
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

	// Keep URL in sync with selected model(s)
	useEffect(() => {
		// Read current URL params directly to avoid stale searchParams closure
		// and to prevent an infinite loop where router.replace produces a new
		// searchParams reference that re-triggers this effect (each such cycle
		// causes Next.js to refetch the RSC, re-hitting /orgs forever).
		const currentParams = new URLSearchParams(window.location.search);
		if (comparisonMode) {
			currentParams.set("model", selectedModels.join(","));
			currentParams.set("compare", "1");
		} else {
			const primary = selectedModels[0];
			if (primary) {
				currentParams.set("model", primary);
			} else {
				currentParams.delete("model");
			}
			currentParams.delete("compare");
		}
		const qs = currentParams.toString();
		const nextUrl = `${pathname}${qs ? `?${qs}` : ""}`;
		const currentUrl = `${window.location.pathname}${window.location.search}`;
		if (nextUrl !== currentUrl) {
			router.replace(nextUrl, { scroll: false });
		}
	}, [comparisonMode, pathname, router, selectedModels]);

	useEffect(() => {
		if (selectedModels.length > 0) {
			setModelPreferenceCookie(IMAGE_MODEL_COOKIE, selectedModels.join(","));
		}
	}, [selectedModels]);

	// The tier only changes through this handler, so persist the cookie here
	// instead of watching the state with an effect.
	const handleServiceTierChange = useCallback((tier: ImageServiceTier) => {
		setImageServiceTier(tier);
		setModelPreferenceCookie(IMAGE_SERVICE_TIER_COOKIE, tier);
	}, []);

	// Sync URL → state for back/forward navigation
	useEffect(() => {
		if (imageIdFromUrl !== selectedItemId) {
			selectionTokenRef.current++;
			setSelectedItemId(imageIdFromUrl);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [imageIdFromUrl]);

	const restoreSelection = useCallback((item: GalleryItem) => {
		setComparisonMode(item.models.length > 1);
		setSelectedModels(item.models.map((m) => m.modelId));
		const primary = item.models[0];
		if (!primary?.imageSize) {
			return;
		}
		const config = getModelImageConfig(primary.modelId);
		if (
			(config.availableSizes as readonly string[]).includes(primary.imageSize)
		) {
			if (config.usesPixelDimensions) {
				setAlibabaImageSize(primary.imageSize);
			} else {
				setImageSize(primary.imageSize);
			}
		}
	}, []);
	const restoredItemsRef = useRef<Set<string>>(new Set());

	// Restore compare mode and selected models when loading a history item on page load.
	// Uses a ref to run only once per item ID so history re-fetches don't clobber
	// manual model changes the user makes while viewing a history item.
	useEffect(() => {
		if (!selectedItemId || activeItems.length > 0) {
			return;
		}
		if (restoredItemsRef.current.has(selectedItemId)) {
			return;
		}
		const item = galleryItems.find((i) => i.id === selectedItemId);
		if (!item) {
			return;
		}
		restoredItemsRef.current.add(selectedItemId);
		restoreSelection(item);
	}, [selectedItemId, galleryItems, activeItems.length, restoreSelection]);

	// Reset image size/quality when the selected model changes and the current
	// value isn't valid for the new model. Including the value itself in deps
	// would clobber the user's explicit selection on every re-render.
	useEffect(() => {
		const primaryModel = selectedModels[0] ?? "";
		const config = getModelImageConfig(primaryModel);
		if (config.usesPixelDimensions) {
			if (
				!(config.availableSizes as readonly string[]).includes(alibabaImageSize)
			) {
				setAlibabaImageSize(config.defaultSize);
			}
		} else if (
			!(config.availableSizes as readonly string[]).includes(imageSize)
		) {
			setImageSize(config.defaultSize);
		}
		if (
			config.supportsQuality &&
			!(config.availableQualities as readonly string[]).includes(imageQuality)
		) {
			setImageQuality(config.defaultQuality ?? "auto");
		}
		if (
			config.supportsModeration &&
			!(config.availableModerations as readonly string[]).includes(
				imageModeration,
			)
		) {
			setImageModeration(config.defaultModeration ?? "auto");
		}
		if (!isEditModel) {
			setInputImages([]);
		}

		// eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally exclude size/quality values to avoid clobbering the user's explicit selection
	}, [selectedModels, isEditModel]);

	useEffect(() => {
		if (!supportsSvgOutput) {
			setImageFormatState("image");
		}
	}, [supportsSvgOutput]);

	// SVG output returns one image and takes no reference images upstream.
	const setImageFormat = useCallback((value: ImageOutputFormat) => {
		setImageFormatState(value);
		if (value === "svg") {
			setImageCount(1);
			setInputImages([]);
		}
	}, []);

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

	const generateImages = useCallback(
		async (overridePrompt?: string | unknown) => {
			const effectivePrompt =
				typeof overridePrompt === "string" ? overridePrompt : prompt;
			if (
				!effectivePrompt.trim() ||
				selectedModels.length === 0 ||
				isGenerating
			) {
				return;
			}

			if (requiresImageInput && inputImages.length === 0) {
				toast.error(
					"This model requires an image input. Please add an image before generating.",
				);
				return;
			}

			const currentPrompt = effectivePrompt.trim();
			setIsGenerating(true);
			posthog.capture("playground_image_generated", {
				models: selectedModels,
				model_count: selectedModels.length,
				comparison_mode: comparisonMode,
				aspect_ratio: imageAspectRatio,
				image_count: imageCount,
				has_input_images: inputImages.length > 0,
				service_tier: imageServiceTier,
				output_format: imageFormat,
			});

			const itemId = crypto.randomUUID();
			const modelsToGenerate = comparisonMode
				? selectedModels
				: selectedModels.slice(0, 1);

			// Create placeholder gallery item
			const placeholderItem: GalleryItem = {
				id: itemId,
				prompt: currentPrompt,
				timestamp: Date.now(),
				organizationId: selectedOrganization?.id,
				inputImages:
					inputImages.length > 0
						? inputImages.map(inlineImageFromDataUrl)
						: undefined,
				models: modelsToGenerate.map((modelId) => ({
					modelId,
					modelName: getModelName(modelId),
					imageSize: getModelImageConfig(selectedModels[0] ?? "")
						.usesPixelDimensions
						? alibabaImageSize
						: imageSize,
					images: [],
					imageCount,
					isLoading: true,
				})),
			};

			setActiveItems((prev) => [placeholderItem, ...prev]);
			selectionTokenRef.current++;
			setSelectedItemId(null);
			setPrompt("");
			setInputImages([]);

			// Build image config
			const primaryModel = selectedModels[0] ?? "";
			const config = getModelImageConfig(primaryModel);
			// Always forward the user's quality choice (including "auto") so it
			// shows up in the activity log; the gateway / model treat "auto" the
			// same as omitting the field upstream.
			const includeQuality = config.supportsQuality && !!imageQuality;
			// "auto" is the upstream default, so only forward an explicit
			// relaxation to keep the request body minimal.
			const includeModeration =
				config.supportsModeration &&
				!!imageModeration &&
				imageModeration !== "auto";
			const imageConfigBody = config.usesPixelDimensions
				? {
						...(config.isGptImage
							? alibabaImageSize !== "auto" && {
									image_size: alibabaImageSize,
								}
							: alibabaImageSize !== "1024x1024" && {
									image_size: alibabaImageSize,
								}),
						...(includeQuality && { image_quality: imageQuality }),
						...(includeModeration && { moderation: imageModeration }),
						n: imageCount,
					}
				: {
						...(imageAspectRatio !== "auto" && {
							aspect_ratio: imageAspectRatio,
						}),
						...(imageSize !== "1K" && { image_size: imageSize }),
						...(includeQuality && { image_quality: imageQuality }),
						...(includeModeration && { moderation: imageModeration }),
						n: imageCount,
					};

			// Fire requests independently — each updates gallery as images stream in
			pendingRef.current = modelsToGenerate.length;
			const generationId = ++generationIdRef.current;
			let delivered = 0;

			for (const modelId of modelsToGenerate) {
				const noFallback = shouldDisableFallback(modelId);
				const useFlex =
					imageServiceTier === "flex" && modelSupportsFlex(modelId);
				// An edit request (reference images attached) always returns a raster.
				const useSvg =
					imageFormat === "svg" &&
					inputImages.length === 0 &&
					getModelImageConfig(modelId).supportsSvgOutput;
				void (async () => {
					try {
						const response = await fetch("/api/image", {
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								...playgroundProjectHeaders(selectedProject?.id),
								...(noFallback ? { "x-no-fallback": "true" } : {}),
							},
							body: JSON.stringify({
								prompt: currentPrompt,
								model: modelId,
								image_config: useSvg
									? { ...imageConfigBody, output_format: "svg", n: 1 }
									: imageConfigBody,
								...(useFlex ? { service_tier: "flex" } : {}),
								...(inputImages.length > 0
									? {
											input_images: inputImages.map((img) => ({
												url: img.dataUrl,
												mediaType: img.mediaType,
											})),
										}
									: {}),
							}),
						});

						let generatedImages: { base64: string; mediaType: string }[];
						try {
							generatedImages = await readImageGenerationResponse(response);
						} catch (error) {
							if (error instanceof ImageGenerationError) {
								throw new Error(
									isChatPlanContext &&
										isInsufficientCreditsError(error.status, error.message)
										? chatPlanCreditErrorMessage(chatPlanSubscribed, "images")
										: organizationCreditErrorMessage(
												error.message,
												selectedOrganization?.role,
												error.status,
											),
								);
							}
							throw error;
						}

						if (generatedImages.length === 0) {
							throw new Error(
								"The model did not generate any images. Try a different model.",
							);
						}
						delivered += 1;

						setActiveItems((prev) =>
							prev.map((item) => {
								if (item.id !== itemId) {
									return item;
								}
								return {
									...item,
									models: item.models.map((m) => {
										if (m.modelId !== modelId) {
											return m;
										}
										return {
											...m,
											images: generatedImages.map(inlineImage),
											isLoading: false,
										};
									}),
								};
							}),
						);
					} catch (error) {
						const errorMessage =
							error instanceof Error
								? error.message
								: "Image generation failed";
						toast.error(errorMessage);
						setActiveItems((prev) =>
							prev.map((item) => {
								if (item.id !== itemId) {
									return item;
								}
								return {
									...item,
									models: item.models.map((m) => {
										if (m.modelId !== modelId) {
											return m;
										}
										return {
											...m,
											isLoading: false,
											error: errorMessage,
										};
									}),
								};
							}),
						);
					} finally {
						if (generationIdRef.current === generationId) {
							pendingRef.current--;
							if (pendingRef.current === 0) {
								setIsGenerating(false);
								// Nothing came back: the prompt returns for an edit or retry.
								if (delivered === 0) {
									setPrompt((current) => current || currentPrompt);
								}
							}
						}
					}
				})();
			}
		},
		[
			comparisonMode,
			prompt,
			selectedModels,
			isGenerating,
			getModelName,
			alibabaImageSize,
			imageAspectRatio,
			imageSize,
			imageQuality,
			imageModeration,
			imageCount,
			imageFormat,
			imageServiceTier,
			modelSupportsFlex,
			inputImages,
			posthog,
			requiresImageInput,
			selectedOrganization?.id,
			selectedOrganization?.role,
			selectedProject?.id,
			isChatPlanContext,
			chatPlanSubscribed,
		],
	);

	const handleModelChange = useCallback((index: number, model: string) => {
		setSelectedModels((prev) => {
			const updated = [...prev];
			updated[index] = model;
			return updated;
		});
	}, []);

	const handleAddModel = useCallback(() => {
		if (selectedModels.length >= 3) {
			return;
		}
		const first = imageGenModels[0];
		setSelectedModels((prev) => [...prev, first?.id ?? ""]);
	}, [selectedModels.length, imageGenModels]);

	const handleRemoveModel = useCallback((index: number) => {
		setSelectedModels((prev) => prev.filter((_, i) => i !== index));
	}, []);

	const handleComparisonModeChange = useCallback(
		(enabled: boolean) => {
			setComparisonMode(enabled);
			if (enabled && selectedModels.length < 2) {
				const second = imageGenModels[1] ?? imageGenModels[0];
				if (second) {
					setSelectedModels((prev) => [...prev, second.id]);
				}
			} else if (!enabled) {
				setSelectedModels((prev) => prev.slice(0, 1));
			}
		},
		[selectedModels.length, imageGenModels],
	);

	const handleSuggestionClick = useCallback(
		(suggestion: string) => {
			setPrompt(suggestion);
			void generateImages(suggestion);
		},
		[generateImages],
	);

	const handleNewChat = useCallback(() => {
		setActiveItems([]);
		selectionTokenRef.current++;
		setSelectedItemId(null);
		setPrompt("");
		setInputImages([]);
		setIsGenerating(false);
		setComparisonMode(false);
		pendingRef.current = 0;
		generationIdRef.current++;
		const params = new URLSearchParams(window.location.search);
		params.delete("id");
		const qs = params.toString();
		router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
	}, [pathname, router]);

	const handleItemClick = useCallback(
		(itemId: string) => {
			if (activeItems.some((item) => item.models.some((m) => m.isLoading))) {
				return;
			}
			selectionTokenRef.current++;
			setSelectedItemId(itemId);
			const item = galleryItems.find((i) => i.id === itemId);
			if (item) {
				restoredItemsRef.current.add(itemId);
				restoreSelection(item);
			}
			const params = new URLSearchParams(window.location.search);
			params.set("id", itemId);
			if (item && item.models.length > 1) {
				params.set("compare", "1");
			} else {
				params.delete("compare");
			}
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[activeItems, galleryItems, pathname, router, restoreSelection],
	);

	const handleUseAsReference = useCallback(
		async (image: GalleryImage) => {
			try {
				// Saved images are fetched at full resolution on demand.
				const generated = await toGeneratedImage(image);
				if (isSvgMediaType(generated.mediaType)) {
					toast.error("SVG images can't be used as a reference image.");
					return;
				}
				handleNewChat();
				// A reference image means an edit, which returns a raster image.
				setImageFormatState("image");
				setInputImages([
					{ dataUrl: toDataUrl(generated), mediaType: generated.mediaType },
				]);
			} catch (error) {
				toast.error(
					error instanceof Error
						? error.message
						: "Failed to load the reference image",
				);
			}
		},
		[handleNewChat],
	);

	const handleInsertPrompt = useCallback(
		(prompt: string) => {
			handleNewChat();
			setPrompt(prompt);
		},
		[handleNewChat],
	);

	const chatPlanCreditsRemaining =
		chatPlanStatus && chatPlanStatus.chatPlan !== "none"
			? Number(chatPlanStatus.chatPlanCreditsRemaining)
			: 0;
	const billingOrganization = useLiveOrganization(selectedOrganization);
	const isLowCredits = billingOrganization
		? isChatPlanContext
			? !!chatPlanStatus &&
				Number(chatPlanStatus.regularCredits) + chatPlanCreditsRemaining < 1
			: Number(billingOrganization.credits) < 1
		: false;
	// In the Chat plan context an out-of-credits state upsells the plans inline
	// instead of a top-up banner.
	const showPlanUpsell = isChatPlanContext && isLowCredits;
	// With nothing left the plans replace the results, so a run would fail out
	// of sight and take the prompt with it. A low balance can still pay.
	const planExhausted =
		isChatPlanContext &&
		!!chatPlanStatus &&
		Number(chatPlanStatus.regularCredits) + chatPlanCreditsRemaining <= 0;
	const explainPlanRequired = () => {
		toast.error(chatPlanCreditErrorMessage(chatPlanSubscribed, "images"));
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
			router.push(params.toString() ? `/image?${params.toString()}` : "/image");
		},
		[router, searchParams],
	);

	return (
		<SidebarProvider>
			<div className="flex h-dvh w-full">
				<ImageSidebar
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
					<ImageHeader
						models={imageGenModels}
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
									Low credits remaining. Top up to continue generating images.
								</p>
								<Button
									variant="outline"
									size="sm"
									onClick={() => setShowTopUp(true)}
								>
									Top Up
								</Button>
							</div>
						)}
					<ImageControls
						balance={
							isChatPlanContext ? "Chat plan" : selectedOrganization?.name
						}
						rate={
							imageFormat === "svg"
								? null
								: studioRate(
										imageGenModels,
										comparisonMode
											? selectedModels
											: selectedModels.slice(0, 1),
										getModelImageConfig(selectedModels[0] ?? "")
											.usesPixelDimensions
											? alibabaImageSize
											: imageSize,
										imageCount,
									)
						}
						prompt={prompt}
						setPrompt={setPrompt}
						selectedModels={selectedModels}
						imageAspectRatio={imageAspectRatio}
						setImageAspectRatio={setImageAspectRatio}
						imageSize={imageSize}
						setImageSize={setImageSize}
						alibabaImageSize={alibabaImageSize}
						setAlibabaImageSize={setAlibabaImageSize}
						imageQuality={imageQuality}
						setImageQuality={setImageQuality}
						imageModeration={imageModeration}
						setImageModeration={setImageModeration}
						imageCount={imageCount}
						setImageCount={setImageCount}
						imageFormat={imageFormat}
						supportsSvgOutput={supportsSvgOutput}
						setImageFormat={setImageFormat}
						serviceTier={imageServiceTier}
						setServiceTier={handleServiceTierChange}
						supportsFlex={supportsFlex}
						isGenerating={isGenerating}
						onGenerate={planExhausted ? explainPlanRequired : generateImages}
						isEditModel={isEditModel}
						requiresImageInput={requiresImageInput}
						inputImages={inputImages}
						setInputImages={setInputImages}
					/>
					<div className="flex-1 overflow-y-auto p-4">
						{showPlanUpsell ? (
							<ChatPlanUpsell
								noun="images"
								isAuthenticated={!!user}
								subscribed={chatPlanSubscribed}
							/>
						) : (
							<div className="max-w-6xl mx-auto">
								<ImageGallery
									items={displayItems}
									comparisonMode={comparisonMode}
									onSuggestionClick={handleSuggestionClick}
									onUseAsReference={
										isEditModel ? handleUseAsReference : undefined
									}
									onInsertPrompt={handleInsertPrompt}
								/>
							</div>
						)}
					</div>
				</div>
			</div>
			<AuthDialog open={showAuthDialog} returnUrl={returnUrl} />
			<TopUpCreditsDialog
				open={showTopUp}
				onOpenChange={setShowTopUp}
				organizationId={selectedOrganization?.id}
			/>
		</SidebarProvider>
	);
}
