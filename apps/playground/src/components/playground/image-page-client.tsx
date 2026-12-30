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
import { useRefusalText } from "@/hooks/useRefusalText";
import {
	useStudioSelection,
	replaceStudioItem,
} from "@/hooks/useStudioModelUrl";
import { useUser } from "@/hooks/useUser";
import { useAppConfig } from "@/lib/config";
import { playgroundProjectHeaders } from "@/lib/constants";
import {
	chatPlanCreditErrorMessage,
	isInsufficientCreditsError,
	organizationCreditErrorMessage,
} from "@/lib/credit-error";
import { requestEnsuredKey } from "@/lib/ensure-key-request";
import { toGeneratedImage } from "@/lib/image-download";
import {
	getModelImageConfig,
	imageSizeForModel,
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
	resolveStudioModels,
	activeStudioModels,
} from "@/lib/model-preferences";
import { shouldDisableFallback } from "@/lib/no-fallback";
import { studioRate } from "@/lib/studio-rate";

import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";
import { usePostHog } from "@llmgateway/shared/posthog-lazy";
import { reportRefusalMessage } from "@llmgateway/shared/unverified-accounts-client";

import type { ApiModel, ApiProvider } from "@/lib/fetch-models";
import type { AspectRatio, GalleryImage, GalleryItem } from "@/lib/image-gen";
import type { ComboboxModel, Organization, Project } from "@/lib/types";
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
	const refusalText = useRefusalText();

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
			activeStudioModels(
				models.filter((m) => m.output?.includes("image")),
			).sort((a, b) => {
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
			resolveStudioModels(
				[
					searchParams.get("model"),
					getModelPreferenceCookie(IMAGE_MODEL_COOKIE) ??
						initialModelPreference,
				],
				imageGenModels,
			),
		imageGenModels,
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
	useEffect(
		() => () => {
			selectionTokenRef.current++;
		},
		[user?.id, selectedOrganization?.id],
	);
	const [isGenerating, setIsGenerating] = useState(false);
	const [showTopUp, setShowTopUp] = useState(false);
	// Mounted on first open and kept mounted, so the Stripe chunk is only
	// fetched when the dialog is actually used (see credits-display.tsx).
	const [topUpMounted, setTopUpMounted] = useState(false);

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
	const [chosenImageCount, setImageCount] = useState(1);
	const maxImageCount = Math.min(
		...(selectedModels.length > 0 ? selectedModels : [""]).map(
			(model) => getModelImageConfig(model.split(":")[0]).maxImageCount,
		),
	);
	const imageCount = Math.min(chosenImageCount, maxImageCount);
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

	const maxInputImages = useMemo(
		() =>
			!isEditModel
				? 0
				: Math.min(
						...selectedModels.map(
							(model) =>
								getModelImageConfig(model.split(":")[0]).maxInputImages,
						),
					),
		[isEditModel, selectedModels],
	);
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
	const { mutateAsync: saveImageHistory } = useSaveImageHistory();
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

	useEffect(() => {
		const saved = new Set(
			historyData?.items.map((item) => savedInlineItems[item.id]?.id),
		);
		if (saved.size) {
			setActiveItems((current) =>
				current.some((item) => saved.has(item.id))
					? current.filter((item) => !saved.has(item.id))
					: current,
			);
		}
	}, [historyData, savedInlineItems]);

	const returnUrl = useMemo(() => {
		const search = searchParams.toString();
		return search ? `${pathname}?${search}` : pathname;
	}, [pathname, searchParams]);

	// Ensure playground key

	const generationIdRef = useRef(0);
	const formSelection = [
		selectedProject?.id,
		imageFormat,
		...selectedModels,
	].join();
	/** The media as shown, which a late refusal must not mix with older ones. */
	const mediaRef = useRef({ selection: formSelection, empty: true });
	useEffect(() => {
		mediaRef.current = {
			selection: formSelection,
			empty: inputImages.length === 0,
		};
	}, [formSelection, inputImages]);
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

	const restoreSelection = useCallback(
		(item: GalleryItem, open = false) => {
			const restored = resolveStudioModels(
				[item.models.map((m) => m.modelId).join(",")],
				imageGenModels,
			);
			const selection = restoreModels(restored, open ? item.id : undefined);
			const primary = item.models.find((m) => m.modelId === selection[0]);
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
		},
		[imageGenModels, restoreModels],
	);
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

	const generationConfig = getModelImageConfig(selectedModels[0] ?? "");
	const requestedSize = generationConfig.usesPixelDimensions
		? alibabaImageSize
		: imageSize;
	// Compared models share the primary's size, each in its own terms.
	const sizeSettingsFor = useCallback(
		(model: string) =>
			imageSizeForModel(
				model,
				requestedSize,
				generationConfig.usesPixelDimensions ? "auto" : imageAspectRatio,
			),
		[requestedSize, generationConfig.usesPixelDimensions, imageAspectRatio],
	);
	const requestedQuality =
		generationConfig.supportsQuality && imageQuality ? imageQuality : undefined;
	const generateImages = useCallback(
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

			if (inputImages.length > maxInputImages) {
				toast.error("Remove extra reference images before generating.");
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
					imageSize: sizeSettingsFor(modelId).image_size ?? requestedSize,
					images: [],
					imageCount: getModelImageConfig(modelId).svgOnly ? 1 : imageCount,
					isLoading: true,
				})),
			};

			setActiveItems((prev) => [placeholderItem, ...prev]);
			const selectionToken = ++selectionTokenRef.current;
			setSelectedItemId(null);
			setPrompt("");
			setInputImages([]);

			// Build image config
			const primaryModel = selectedModels[0] ?? "";
			const config = getModelImageConfig(primaryModel);

			// "auto" is the upstream default, so only forward an explicit
			// relaxation to keep the request body minimal.
			const includeModeration =
				config.supportsModeration &&
				!!imageModeration &&
				imageModeration !== "auto";
			const imageConfigBody = {
				...(requestedQuality && { image_quality: requestedQuality }),
				...(includeModeration && { moderation: imageModeration }),
				n: imageCount,
			};

			const generationId = ++generationIdRef.current;
			let refused = false;
			const models = await Promise.all(
				modelsToGenerate.map(async (modelId, slot) => {
					const result = { ...placeholderItem.models[slot], isLoading: false };
					const noFallback = shouldDisableFallback(modelId);
					const useFlex =
						imageServiceTier === "flex" && modelSupportsFlex(modelId);
					const slotConfig = getModelImageConfig(modelId);
					// An edit request (reference images attached) always returns a raster.
					const useSvg =
						imageFormat === "svg" &&
						inputImages.length === 0 &&
						slotConfig.supportsSvgOutput;
					const imageConfig = {
						...imageConfigBody,
						...sizeSettingsFor(modelId),
					};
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
									? { ...imageConfig, output_format: "svg", n: 1 }
									: { ...imageConfig, n: result.imageCount },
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
								refused = reportRefusalMessage(error.message) || refused;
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
						result.images = generatedImages.map(inlineImage);
					} catch (error) {
						result.error =
							error instanceof Error
								? error.message
								: "Image generation failed";
						if (generationIdRef.current === generationId) {
							toast.error(refusalText(result.error));
						}
					}
					setActiveItems((current) =>
						current.map((item) =>
							item.id === itemId
								? {
										...item,
										models: item.models.map((model, index) =>
											index === slot ? result : model,
										),
									}
								: item,
						),
					);
					return result;
				}),
			);
			const delivered = models.some((model) => model.images.length > 0);
			if (generationIdRef.current === generationId) {
				setIsGenerating(false);
				if (!delivered) {
					setPrompt((current) => current || currentPrompt);
					const media = mediaRef.current;
					if (refused && media.empty && media.selection === formSelection) {
						setInputImages(inputImages);
					}
				}
			}
			if (!delivered) {
				setActiveItems((current) =>
					current.filter((item) => item.id !== itemId),
				);
				return;
			}
			const item = { ...placeholderItem, models };
			try {
				const { item: saved } = await saveImageHistory({
					body: {
						id: crypto.randomUUID(),
						ownerId: user.id,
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
				});
				setSavedInlineItems((prev) => ({ ...prev, [saved.id]: item }));
				if (selectionTokenRef.current === selectionToken) {
					setSelectedItemId(saved.id);
					replaceStudioItem(pathname, saved.id);
				} else {
					toast.success("Images saved to history");
				}
			} catch {
				toast.error(
					"Images were generated but could not be saved to your history.",
				);
			}
		},
		[
			comparisonMode,
			prompt,
			selectedModels,
			isGenerating,
			getModelName,
			saveImageHistory,
			pathname,
			user?.id,
			imageAspectRatio,
			requestedQuality,
			requestedSize,
			sizeSettingsFor,
			imageModeration,
			imageCount,
			imageFormat,
			imageServiceTier,
			modelSupportsFlex,
			inputImages,
			maxInputImages,
			posthog,
			requiresImageInput,
			selectedOrganization?.id,
			selectedOrganization?.role,
			selectedProject?.id,
			formSelection,
			refusalText,
			isChatPlanContext,
			chatPlanSubscribed,
		],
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
		resetComparison();

		generationIdRef.current++;
	}, [resetComparison]);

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
				restoreSelection(item, true);
			}
		},
		[activeItems, galleryItems, restoreSelection],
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
	const isLowCredits =
		!!billingOrganization && Number(billingOrganization.credits) < 1;
	const planExhausted =
		isChatPlanContext &&
		!!chatPlanStatus &&
		Number(chatPlanStatus.regularCredits) + chatPlanCreditsRemaining <= 0;
	const showPlanUpsell = planExhausted && displayItems.length === 0;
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
						aria-label="Image generation"
					>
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
											(model) =>
												sizeSettingsFor(model).image_size ?? requestedSize,
											imageCount,
											requestedQuality,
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
							maxImageCount={maxImageCount}
							imageFormat={imageFormat}
							supportsSvgOutput={supportsSvgOutput}
							setImageFormat={setImageFormat}
							serviceTier={imageServiceTier}
							setServiceTier={handleServiceTierChange}
							supportsFlex={supportsFlex}
							isGenerating={isGenerating}
							onGenerate={planExhausted ? explainPlanRequired : generateImages}
							isEditModel={isEditModel}
							maxInputImages={maxInputImages}
							requiresImageInput={requiresImageInput}
							inputImages={inputImages}
							setInputImages={setInputImages}
						/>
					</fieldset>
					<div className="flex-1 overflow-y-auto p-4">
						{showPlanUpsell ? (
							<ChatPlanUpsell
								noun="images"
								isAuthenticated={!!user}
								subscribed={chatPlanSubscribed}
							/>
						) : (
							<div className="max-w-6xl mx-auto" inert={!isAuthenticated}>
								<ImageGallery
									items={displayItems}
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
