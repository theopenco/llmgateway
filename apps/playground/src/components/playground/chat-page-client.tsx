"use client";

import { useChat } from "@ai-sdk/react";
import dynamic from "next/dynamic";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
	useEffect,
	useMemo,
	useState,
	useRef,
	useCallback,
	useId,
	useSyncExternalStore,
	Activity,
} from "react";
import { toast } from "sonner";

import { dictationKey } from "@/components/ai-elements/dictation";
// Removed API key manager for playground; we rely on server-set cookie
import { ModelSelector } from "@/components/model-selector";
import { AuthDialog } from "@/components/playground/auth-dialog";
import { ChatHeader } from "@/components/playground/chat-header";
import {
	ChatSidebar,
	type ChatSidebarHandle,
} from "@/components/playground/chat-sidebar";
import { ChatUI, type OcrDocument } from "@/components/playground/chat-ui";
import { ProjectContextBanner } from "@/components/playground/project-context-banner";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { SidebarProvider } from "@/components/ui/sidebar";
// No local api key. We'll call backend to ensure key cookie exists after login.
import { useConnectors } from "@/hooks/use-connectors";
import { useIsMobile } from "@/hooks/use-mobile";
import { useChatPlanStatus } from "@/hooks/useChatPlanStatus";
import {
	useAddMessage,
	useCreateChat,
	useDataChat,
	useDeleteChat,
	useForkChat,
	useUpdateChat,
	useUpdateMessage,
} from "@/hooks/useChats";
import { useOrganization, useLiveOrganization } from "@/hooks/useOrganization";
import { useRefreshCredits } from "@/hooks/useRefreshCredits";
import { useRefusalText } from "@/hooks/useRefusalText";
import { useSkills, type Skill } from "@/hooks/useSkills";
import { useUser } from "@/hooks/useUser";
import { createChatSettingsPersister } from "@/lib/chat-settings";
import { playgroundProjectHeaders } from "@/lib/constants";
import { organizationCreditErrorMessage } from "@/lib/credit-error";
import { requestEnsuredKey } from "@/lib/ensure-key-request";
import { getModelImageConfig } from "@/lib/image-gen";
import { parseImageFile } from "@/lib/image-utils";
import { rememberChat } from "@/lib/last-chat";
import {
	claimReplies,
	createLoungeSession,
	discardReply,
	findLiveReply,
	type ChatFinish,
	type ReplyTarget,
	type ReplyEnd,
	hasAssistantOutput,
} from "@/lib/lounge-replies";
import { mapModels } from "@/lib/mapmodels";
import { parsePlaygroundMessageMetadata } from "@/lib/message-metadata";
import { getModelStudio, type ModelStudio } from "@/lib/model-studio";
import {
	getFallbackReasoningEffortOptions,
	getReasoningEffortOptions,
} from "@/lib/model-utils";
import { shouldDisableFallback } from "@/lib/no-fallback";
import { parseStoredImages } from "@/lib/stored-parts";
import { getErrorMessage } from "@/lib/utils";

import { isMappingDeactivated } from "@llmgateway/shared/deactivation";
import { LOUNGE_STREAM_INTERRUPTED_MESSAGE } from "@llmgateway/shared/lounge-stream";
import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";
import { usePostHog } from "@llmgateway/shared/posthog-lazy";
import {
	reportEmailNotVerified,
	reportRefusalMessage,
} from "@llmgateway/shared/unverified-accounts-client";

import type {
	ApiModel,
	ApiModelProviderMapping,
	ApiProvider,
	ReasoningEffortOption,
} from "@/lib/fetch-models";
import type { HeroSuggestions } from "@/lib/hero-suggestions";
import type { ComboboxModel, Organization, Project } from "@/lib/types";
import type { UIMessage } from "ai";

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

/**
 * Minimal interface for tool parts from AI SDK v6 (tool-{toolName} pattern)
 */
interface ToolPart {
	type: string;
	[key: string]: unknown;
}

/**
 * Type guard to check if an object is a ToolPart (type starts with "tool-")
 */
function isToolPart(obj: unknown): obj is ToolPart {
	return (
		typeof obj === "object" &&
		obj !== null &&
		"type" in obj &&
		typeof (obj as ToolPart).type === "string" &&
		((obj as ToolPart).type.startsWith("tool-") ||
			(obj as ToolPart).type === "dynamic-tool")
	);
}

// Serialize web search source-url parts for persistence alongside the message.
function extractSourcePartsJson(parts: UIMessage["parts"]): string | undefined {
	const sourceParts = (parts as { type: string; [key: string]: unknown }[])
		.filter((p) => p.type === "source-url" && typeof p.url === "string")
		.map((p) => ({
			type: "source-url" as const,
			sourceId: p.sourceId,
			url: p.url,
			...(p.title ? { title: p.title } : {}),
		}));
	return sourceParts.length > 0 ? JSON.stringify(sourceParts) : undefined;
}

function comparisonFits() {
	return window.matchMedia("(min-width: 48rem)").matches;
}

function assistantReplyBody(result: ChatFinish) {
	const { message } = result;
	const images = getImagesForStorage(message);
	const textContent = message.parts
		.filter((p) => p.type === "text")
		.map((p) => p.text)
		.join("\n\n");

	const reasoningContent = message.parts
		.filter((p) => p.type === "reasoning")
		.map((p) => p.text)
		.join("\n\n");
	const toolParts = message.parts.filter(isToolPart);
	const metadata = parsePlaygroundMessageMetadata(message.metadata);
	return {
		id: message.id,
		replyToId: result.messages.findLast((item) => item.role === "user")?.id,
		role: "assistant" as const,
		content: textContent || undefined,
		images: images.length > 0 ? JSON.stringify(images) : undefined,
		reasoning: reasoningContent || undefined,
		tools: toolParts.length > 0 ? JSON.stringify(toolParts) : undefined,
		sources: extractSourcePartsJson(message.parts),
		...(metadata || result.isAbort || toolParts.length > 0
			? {
					metadata: {
						...metadata,
						...(toolParts.length > 0 &&
							!result.isAbort && { toolContinuation: false }),
						...(result.isAbort ? { stopped: true } : {}),
					},
				}
			: {}),
	};
}

function getFirstUserMessageText(
	messages: { role: string; parts?: { type: string; text?: string }[] }[],
): string | null {
	for (const message of messages) {
		if (message.role !== "user") {
			continue;
		}
		const text = (message.parts ?? [])
			.filter((p) => p.type === "text" && typeof p.text === "string")
			.map((p) => p.text as string)
			.join(" ")
			.trim();
		if (text) {
			return text;
		}
	}
	return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

// Mistral OCR embeds detected figures as markdown image references
// (e.g. `![img-0.jpeg](img-0.jpeg)`). The chat's markdown renderer can only
// load real http(s) images — it blocks relative refs and strips inline data
// URLs during sanitization — so OCR figures would only ever show as an
// "[Image blocked]" placeholder. Drop those references and leave the
// extracted text clean (any genuine http(s) image is kept).
function stripOcrImages(markdown: string): string {
	return markdown.replace(/!\[[^\]]*\]\((?!https?:\/\/)[^)]*\)/g, "");
}

function getImagePartsForMessage(message: UIMessage): unknown[] {
	return (message.parts as unknown[]).filter((part) => {
		if (!isRecord(part)) {
			return false;
		}
		if (part.type === "image_url") {
			return true;
		}
		if (part.type !== "file") {
			return false;
		}
		const mediaType = readString(part.mediaType);
		return !!mediaType?.startsWith("image/");
	});
}

function getAudioPartsForMessage(message: UIMessage): unknown[] {
	return (message.parts as unknown[]).filter((part) => {
		if (!isRecord(part)) {
			return false;
		}
		if (part.type !== "file") {
			return false;
		}
		const mediaType = readString(part.mediaType);
		return !!mediaType?.startsWith("audio/");
	});
}

function getAudiosForStorage(
	message: UIMessage,
): Array<{ type: "audio"; url: string; mediaType: string; name?: string }> {
	const audios: Array<{
		type: "audio";
		url: string;
		mediaType: string;
		name?: string;
	}> = [];

	for (const part of message.parts as unknown[]) {
		if (!isRecord(part) || part.type !== "file") {
			continue;
		}
		const mediaType = readString(part.mediaType);
		const url = readString(part.url);
		if (!mediaType?.startsWith("audio/") || !url) {
			continue;
		}
		const name = readString(part.name);
		audios.push({ type: "audio", url, mediaType, ...(name ? { name } : {}) });
	}

	return audios;
}

interface PromptImage {
	type: "image_url";
	image_url: { url: string };
}

interface PromptFile {
	type: "audio" | "file";
	url: string;
	mediaType: string;
	name?: string;
}

function storedAttachments(
	images?: PromptImage[],
	audio?: PromptFile[],
	documents?: PromptFile[],
) {
	return {
		...(images?.length ? { images: JSON.stringify(images) } : {}),
		...(audio?.length ? { audios: JSON.stringify(audio) } : {}),
		...(documents?.length ? { documents: JSON.stringify(documents) } : {}),
	};
}

function restoreAttachments(message: {
	images?: string | null;
	audios?: string | null;
	documents?: string | null;
}) {
	const parts: UIMessage["parts"] = [];
	if (message.images) {
		try {
			parts.push(...parseStoredImages(message.images));
		} catch (error) {
			toast.error("Failed to parse images: " + getErrorMessage(error));
		}
	}
	for (const kind of ["audios", "documents"] as const) {
		const value = message[kind];
		if (!value) {
			continue;
		}
		try {
			const files: unknown = JSON.parse(value);
			if (!Array.isArray(files)) {
				continue;
			}
			for (const file of files) {
				if (
					!isRecord(file) ||
					typeof file.url !== "string" ||
					!URL.canParse(file.url)
				) {
					continue;
				}
				parts.push({
					type: "file",
					url: file.url,
					mediaType:
						readString(file.mediaType) ??
						(kind === "audios" ? "audio/mpeg" : "application/octet-stream"),
					...(typeof file.name === "string" ? { name: file.name } : {}),
				});
			}
		} catch (error) {
			toast.error("Failed to parse " + kind + ": " + getErrorMessage(error));
		}
	}
	return parts;
}

function getImagesForStorage(message: UIMessage): PromptImage[] {
	const images: PromptImage[] = [];

	for (const part of message.parts as unknown[]) {
		if (!isRecord(part)) {
			continue;
		}

		if (part.type === "image_url") {
			const imageUrl = isRecord(part.image_url)
				? readString(part.image_url.url)
				: undefined;
			if (imageUrl) {
				images.push({
					type: "image_url",
					image_url: { url: imageUrl },
				});
			}
			continue;
		}

		if (part.type !== "file") {
			continue;
		}

		const file = isRecord(part.file) ? part.file : undefined;
		const mediaType = readString(
			part.mediaType ??
				part.mimeType ??
				part.mime_type ??
				file?.mediaType ??
				file?.mimeType ??
				file?.mime_type,
		);
		const url = readString(
			part.url ??
				part.data ??
				part.base64 ??
				file?.url ??
				file?.data ??
				file?.base64,
		);
		if (!mediaType?.startsWith("image/") || !url) {
			continue;
		}

		const { dataUrl } = parseImageFile({ url, mediaType });
		images.push({
			type: "image_url",
			image_url: { url: dataUrl },
		});
	}

	return images;
}

function buildEditedUserMessage(
	message: UIMessage,
	content: string,
): UIMessage {
	const parts: unknown[] = [];
	if (content.trim()) {
		parts.push({ type: "text", text: content });
	}
	parts.push(...getImagePartsForMessage(message));
	parts.push(...getAudioPartsForMessage(message));

	return {
		...message,
		role: "user",
		parts: parts as UIMessage["parts"],
	};
}

interface ChatPageClientProps {
	initiallySignedOut?: boolean;
	models: ApiModel[];
	providers: ApiProvider[];
	organizations: Organization[];
	selectedOrganization: Organization | null;
	projects: Project[];
	selectedProject: Project | null;
	initialPrompt?: string;
	enableWebSearch?: boolean;
	heroSuggestions: HeroSuggestions;
	initialComparisonPanels: {
		model: string;
		heroSuggestions: HeroSuggestions;
	}[];
}

function parseModelSelectorValue(value: string): {
	providerId: string;
	modelId: string;
	region: string | undefined;
} {
	const [providerId, rawModelId] = value.includes("/")
		? (value.split("/") as [string, string])
		: ["", value];
	const colonIndex = rawModelId.lastIndexOf(":");

	return {
		providerId,
		modelId: colonIndex === -1 ? rawModelId : rawModelId.slice(0, colonIndex),
		region: colonIndex === -1 ? undefined : rawModelId.slice(colonIndex + 1),
	};
}

function getSelectedMapping(
	model: ApiModel,
	providerId: string,
	region: string | undefined,
): ApiModelProviderMapping | undefined {
	return (
		model.mappings.find(
			(mapping) =>
				mapping.providerId === providerId &&
				(mapping.region ?? undefined) === region,
		) ?? model.mappings.find((mapping) => mapping.providerId === providerId)
	);
}

interface SelectedModelInfo {
	def: ApiModel;
	providerId: string;
	mapping: ApiModelProviderMapping | undefined;
}

function chatTitle(text: string) {
	const title = text.trim().replace(/\s+/g, " ") || "New Chat";
	return title.length > 200
		? `${title.slice(0, 199).replace(/[\uD800-\uDBFF]$/, "")}…`
		: title;
}

type MappingCapability =
	"vision" | "document" | "reasoning" | "webSearch" | "tools";

function getSelectedModelInfo(
	models: ApiModel[],
	selectedModel: string,
): SelectedModelInfo | null {
	if (!selectedModel) {
		return null;
	}
	const { providerId, modelId, region } =
		parseModelSelectorValue(selectedModel);
	const def = models.find((m) => m.id === modelId);
	if (!def) {
		return null;
	}
	return {
		def,
		providerId,
		mapping: providerId
			? getSelectedMapping(def, providerId, region)
			: undefined,
	};
}

function hasCapability(
	info: SelectedModelInfo | null,
	key: MappingCapability,
): boolean {
	if (!info) {
		return false;
	}
	if (!info.providerId) {
		return info.def.mappings.some((p) => !!p[key]);
	}
	return !!info.mapping?.[key];
}

function getSelectedReasoningEfforts(info: SelectedModelInfo | null) {
	if (!info) {
		return null;
	}
	if (!info.providerId) {
		return getReasoningEffortOptions(
			info.def.mappings.filter((p) => p.reasoning),
		);
	}
	return getReasoningEffortOptions(info.mapping ? [info.mapping] : []);
}

function useResponseSpeed(
	selectedModel: string,
	info: SelectedModelInfo | null,
	chatId: string | null,
) {
	const [fastModel, setFastModel] = useState<string | null>(null);
	const previousChatId = useRef(chatId);
	useEffect(() => {
		if (previousChatId.current && previousChatId.current !== chatId) {
			setFastModel(null);
		}
		previousChatId.current = chatId;
	}, [chatId]);
	useEffect(() => {
		setFastModel(null);
	}, [selectedModel]);
	if (
		!info ||
		info.def.output?.includes("image") ||
		info.def.output?.includes("ocr")
	) {
		return undefined;
	}
	const { region } = parseModelSelectorValue(selectedModel);
	const supportsFast = info.def.mappings.some(
		(mapping) =>
			(!info.providerId || mapping === info.mapping) &&
			(!region || mapping.region === region) &&
			mapping.status === "active" &&
			!isMappingDeactivated(mapping) &&
			mapping.serviceTiers?.includes("priority"),
	);
	return supportsFast
		? {
				fast: fastModel === selectedModel,
				setFast: (enabled: boolean) =>
					setFastModel(enabled ? selectedModel : null),
			}
		: undefined;
}

type PanelSubmit = (content: string) => Promise<void>;

interface ReplyFinish {
	result: ChatFinish;
	save: ReplyEnd["save"];
	interrupted: boolean;
	// The saved chat the reply belongs to; a temporary chat has none.
	reply: ReplyTarget | null;
	// False once the panel has moved on to another reply.
	shown: boolean;
}

function useLoungeTurns() {
	const [active, setActive] = useState<ReadonlySet<string>>(() => new Set());
	const activeRef = useRef(active);
	const begin = useCallback((panel: string, synced: boolean) => {
		if (
			activeRef.current.has(panel) ||
			(synced && activeRef.current.size > 0)
		) {
			return false;
		}
		activeRef.current = new Set(activeRef.current).add(panel);
		setActive(activeRef.current);
		return true;
	}, []);
	const end = useCallback((panel: string) => {
		const next = new Set(activeRef.current);
		if (next.delete(panel)) {
			activeRef.current = next;
			setActive(next);
		}
	}, []);
	return { active, begin, end };
}

function useLoungeChat({
	turns: { active, begin, end },
	syncInput,
	chatId,
	userId,
	onError,
	onFinish,
}: {
	turns: ReturnType<typeof useLoungeTurns>;
	syncInput: boolean;
	// The saved chat the panel opens with.
	chatId: string | null;
	// Replies are resumed only by the user who asked for them.
	userId: string | undefined;
	onError: (error: Error, shown: boolean) => void;
	onFinish: (finish: ReplyFinish) => Promise<void>;
}) {
	const [interruptedId, setInterruptedId] = useState<string | null>(null);
	const panel = useId();
	const refreshCredits = useRefreshCredits();
	// A reply this tab still owes the chat keeps its session, so the panel
	// resumes it instead of loading the chat without it.
	const [opened] = useState(() => {
		const live = findLiveReply(chatId, userId);
		return { session: live ?? createLoungeSession(), resumed: !!live };
	});
	const [session, setSession] = useState(opened.session);
	const shownSession = useRef<typeof session | null>(session);
	const retrySave = useSyncExternalStore(
		session.subscribeSave,
		session.getRetrySave,
		session.getRetrySave,
	);
	const beginTurn = useCallback(
		(source: "local" | "mirror" = "local") =>
			begin(panel, syncInput && source !== "mirror"),
		[begin, panel, syncInput],
	);
	// What a session started before the panel moved on must not act on the
	// session that took its place.
	const isShown = useCallback(
		() => shownSession.current === session,
		[session],
	);
	const endTurn = useCallback(() => {
		if (isShown()) {
			end(panel);
		}
	}, [end, panel, isShown]);
	const busy = syncInput ? active.size > 0 : active.has(panel);
	// Batch stream chunks: unthrottled, every chunk re-renders the page.
	const chat = useChat({ chat: session.chat, throttle: 50 });

	// The session outlives this component, so it reports to whichever render
	// showed it last.
	useEffect(() => {
		session.bind({
			onEnd: async ({ result, reply, error, save }) => {
				const shown = isShown();
				const interrupted =
					!result.isAbort &&
					(result.isDisconnect ||
						(error instanceof TypeError &&
							/load failed/i.test(error.message)) ||
						error?.message === LOUNGE_STREAM_INTERRUPTED_MESSAGE ||
						(!result.isError && result.finishReason === undefined));
				if (shown) {
					setInterruptedId(
						interrupted ? (result.messages.at(-1)?.id ?? null) : null,
					);
				}
				if (error && !interrupted) {
					reportRefusalMessage(getErrorMessage(error));
					onError(error, shown);
				}
				try {
					await onFinish({ result, interrupted, reply, shown, save });
				} finally {
					if (!reply) {
						endTurn();
					}
					refreshCredits();
				}
			},
			onIdle: endTurn,
		});
	});

	// A resumed reply occupies the panel until the session is idle again.
	useEffect(() => {
		shownSession.current = session;
		if (session.replying()) {
			begin(panel, false);
		}
		return () => {
			shownSession.current = null;
			end(panel);
		};
	}, [session, begin, end, panel]);

	// Who is signed in can load after a send began, even one whose view is
	// gone: its reply is resumable from then on.
	useEffect(() => {
		if (userId) {
			claimReplies(userId);
		}
	}, [userId]);

	const trackReply = useCallback(
		(id: string | null, isNewChat = false, parentChatId?: string | null) =>
			session.track(
				id
					? { chatId: id, isNewChat, ...(parentChatId ? { parentChatId } : {}) }
					: null,
				userId,
			),
		[session, userId],
	);
	// A send checks this after each wait: false once the session was stopped,
	// so the send starts no reply.
	const startSend = useCallback(() => session.sending(), [session]);
	const stopSession = useCallback(() => session.stop(), [session]);
	const resumeReply = useCallback(
		(id: string | null) => {
			const live = findLiveReply(id, userId);
			if (live) {
				setSession(live);
			}
			return !!live;
		},
		[userId],
	);
	// A session serves one chat. Moving the panel on leaves whatever the old
	// session still owes to be saved, and resumed, from the background.
	const newSession = useCallback(() => setSession(createLoungeSession()), []);
	const isBlank = useCallback(
		() => session.chat.messages.length === 0 && !session.replying(),
		[session],
	);

	const streaming = chat.status === "submitted" || chat.status === "streaming";
	return {
		...chat,
		regenerate: session.regenerate,
		beginTurn,
		endTurn,
		isShown,
		trackReply,
		startSend,
		stopSession,
		resumeReply,
		newSession,
		isBlank,
		resumed: opened.resumed,
		retrySave,
		turnPending: busy && !streaming,
		interrupted: interruptedId === chat.messages.at(-1)?.id && !streaming,
	};
}

export default function ChatPageClient({
	initiallySignedOut = false,
	models,
	providers,
	organizations,
	selectedOrganization,
	projects,
	selectedProject,
	initialPrompt,
	enableWebSearch = false,
	heroSuggestions,
	initialComparisonPanels,
}: ChatPageClientProps) {
	const { user, isLoading: isUserLoading } = useUser();
	const refusalText = useRefusalText();
	// In the personal context selectedOrganization is null; billing + top-ups run
	// under the dedicated Chat org resolved here.
	const { organization: chatOrg } = useOrganization();
	const billingOrganization = useLiveOrganization(selectedOrganization);
	const refreshCredits = useRefreshCredits();
	const posthog = usePostHog();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const skillIdFromUrl = searchParams.get("skillId");
	const availableModels = useMemo(
		() => mapModels(models, providers),
		[models, providers],
	);

	// Chat always starts on Auto Route unless the URL pins a model; the last
	// selection is deliberately not persisted across visits.
	const getInitialModel = () => {
		const modelFromUrl = searchParams.get("model");
		if (modelFromUrl) {
			const target = modelFromUrl.split(",")[0];
			if (
				target &&
				(models.length === 0 || getSelectedModelInfo(models, target))
			) {
				return target;
			}
		}
		return "auto";
	};

	const [selectedModel, setSelectedModel] = useState(() => getInitialModel());
	const [missingModel] = useState(
		() =>
			!!searchParams.get("model") &&
			!searchParams.get("id") &&
			selectedModel === "auto" &&
			searchParams.get("model")?.split(",")[0] !== "auto",
	);
	useEffect(() => {
		if (missingModel) {
			toast.info("That model is unavailable. Switched to Auto Route.");
		}
	}, [missingModel]);
	const [reasoningEffort, setReasoningEffort] = useState<
		"" | ReasoningEffortOption
	>("");
	const [imageAspectRatio, setImageAspectRatio] = useState<
		| "auto"
		| "1:1"
		| "9:16"
		| "16:9"
		| "3:4"
		| "4:3"
		| "3:2"
		| "2:3"
		| "5:4"
		| "4:5"
		| "21:9"
		| "1:4"
		| "4:1"
		| "1:8"
		| "8:1"
	>("auto");
	const [imageSize, setImageSize] = useState<string>("1K");
	const [alibabaImageSize, setAlibabaImageSize] = useState<string>(() => {
		const config = getModelImageConfig(getInitialModel());
		return config.isGptImage ? config.defaultSize : "1024x1024";
	});
	const [imageQuality, setImageQuality] = useState<string>(() => {
		const config = getModelImageConfig(getInitialModel());
		return config.defaultQuality ?? "auto";
	});
	const [imageModeration, setImageModeration] = useState<string>(() => {
		const config = getModelImageConfig(getInitialModel());
		return config.defaultModeration ?? "auto";
	});
	const [imageCount, setImageCount] = useState<1 | 2 | 3 | 4>(1);
	const [webSearchEnabled, setWebSearchEnabled] = useState(enableWebSearch);
	const [activeSkills, setActiveSkills] = useState<Skill[]>([]);
	const [isLoading, setIsLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [finishReason, setFinishReason] = useState<string | null>(null);
	const [ocrPending, setOcrPending] = useState(false);
	const [ocrPrompt, setOcrPrompt] = useState<{
		id: string;
		document: OcrDocument;
	}>();
	const [showTopUp, setShowTopUp] = useState(false);
	// Mounted on first open and kept mounted, so the Stripe chunk is only
	// fetched when the dialog is actually used (see credits-display.tsx).
	const [topUpMounted, setTopUpMounted] = useState(false);
	const [isTemporaryChat, setIsTemporaryChat] = useState(false);
	// A model the chat cannot serve, offered in the studio that can.
	const [pendingStudio, setPendingStudio] = useState<{
		modelName: string;
		studio: ModelStudio;
	} | null>(null);
	const offerStudio = useCallback(
		(modelId: string): boolean => {
			const def = models.find((m) => m.id === modelId);
			const studio = def ? getModelStudio(def) : null;
			if (!def || !studio) {
				return false;
			}
			setPendingStudio({ modelName: def.name ?? def.id, studio });
			return true;
		},
		[models],
	);

	const { data: connectorData, refetch: refetchConnectors } = useConnectors();
	const retryConnectors = useCallback(async () => {
		const result = await refetchConnectors();
		if (result.isError) {
			toast.warning("Could not refresh connectors. Retrying without them.");
			return [];
		}
		return result.data?.connectors ?? [];
	}, [refetchConnectors]);

	// Skills
	const { data: skillsData } = useSkills();
	const skillInitializedRef = useRef(false);
	useEffect(() => {
		if (!skillIdFromUrl || !skillsData?.skills || skillInitializedRef.current) {
			return;
		}
		const found = (skillsData.skills as Skill[]).find(
			(s) => s.id === skillIdFromUrl,
		);
		if (found) {
			skillInitializedRef.current = true;
			setActiveSkills([found]);
		}
	}, [skillIdFromUrl, skillsData]);

	// Get chat ID from URL search params
	const chatIdFromUrl = searchParams.get("id");
	// Chat project (knowledge base) context: seeded from the ?project= param
	// when starting a chat from a project page, then kept in sync with the
	// loaded chat's own projectId.
	const projectIdFromUrl = searchParams.get("project");
	const [activeProjectId, setActiveProjectId] = useState<string | null>(
		projectIdFromUrl,
	);
	const [currentChatId, setCurrentChatId] = useState<string | null>(
		chatIdFromUrl,
	);
	const chatIdRef = useRef(currentChatId);
	// Set to true only when code explicitly clears away from a chat (New Chat,
	// delete, 404 recovery). Lets the model-sync effect distinguish "we just
	// cleared a chat" from "we are navigating to a chat from blank state".
	const clearingChatRef = useRef(false);
	const panelIdCounterRef = useRef(initialComparisonPanels.length);
	// Tracks which chat's messages are currently displayed in the useChat state,
	// so we know when a navigation requires reloading from the server.
	const loadedChatIdRef = useRef<string | null>(null);
	// Set by programmatic chat creation/forking before the URL update propagates.
	// Used by the URL sync effect to avoid correcting currentChatId back to the
	// stale URL value while router navigation is catching up.
	const pendingNewChatRef = useRef<string | null>(null);
	const [syncInput, setSyncInput] = useState(true);
	const [text, setText] = useState(initialPrompt ?? "");
	const blockedUploadPanels = useRef(new Set<number>());
	const [panelDrafts, setPanelDrafts] = useState<Record<number, string>>({});
	const setPanelDraft = useCallback((id: number, value: string) => {
		setPanelDrafts((drafts) => {
			if ((drafts[id] ?? "") === value) {
				return drafts;
			}
			if (value) {
				return { ...drafts, [id]: value };
			}
			const { [id]: _cleared, ...remaining } = drafts;
			return remaining;
		});
	}, []);
	const turns = useLoungeTurns();

	const {
		id: sessionId,
		messages,
		setMessages,
		sendMessage,
		status,
		stop,
		regenerate,
		addToolApprovalResponse,
		beginTurn,
		endTurn,
		isShown,
		trackReply,
		startSend,
		stopSession,
		resumeReply,
		newSession,
		isBlank,
		resumed,
		retrySave,
		turnPending,
		interrupted,
	} = useLoungeChat({
		turns,
		syncInput,
		chatId: chatIdFromUrl,
		userId: user?.id,
		onError: (e, shown) => {
			const message = refusalText(getErrorMessage(e));
			const msg = selectedOrganization
				? organizationCreditErrorMessage(message, selectedOrganization.role)
				: message;
			if (shown) {
				setError(msg);
			} else {
				toast.error(msg);
			}
		},
		onFinish: async ({ result, interrupted, reply, shown, save }) => {
			const { message, finishReason: reason, isError } = result;
			const chatId = reply?.chatId ?? null;

			if (interrupted || (result.isAbort && !hasAssistantOutput(message))) {
				if (shown) {
					setFinishReason(null);
				}
				return;
			}

			// Track finish reason for inline display
			if (shown) {
				setFinishReason(
					result.isAbort
						? "stopped"
						: reason && reason !== "stop" && reason !== "tool-calls"
							? reason
							: null,
				);
			}

			// A failed reply saves nothing. The prompt stays in its chat, even a
			// new one, so the error banner's Retry can send it again.
			if (isError) {
				return;
			}
			// A reply stopped because its chat was deleted has nowhere to go.
			if (isTemporaryChat || (!reply && result.isAbort)) {
				return;
			}

			if (!chatId) {
				toast.error(
					"Failed to save AI response: No chat ID found (chat may not have finished saving before the stream ended).",
				);
				return;
			}
			const bodyToSave = assistantReplyBody(result);

			await save(async () => {
				try {
					await addMessage.mutateAsync({
						params: { path: { id: chatId } },
						body: bodyToSave,
					});
				} catch (error) {
					if (!(
						error instanceof Error &&
						"status" in error &&
						error.status === 404 &&
						error.message.includes("Chat not found")
					)) {
						throw error;
					}
					if (chatIdRef.current === chatId) {
						clearingChatRef.current = true;
						chatIdRef.current = null;
						setCurrentChatId(null);
						setMessages([]);
					}
					toast.error("Chat was deleted. Please start a new conversation.");
				}
			});
		},
	});
	// A chat resumed mid-reply already shows its messages; only its stored
	// settings are still applied when its data loads.
	const resumedChatIdRef = useRef(resumed ? chatIdFromUrl : null);

	// Sync currentChatId with URL param changes
	useEffect(() => {
		if (chatIdFromUrl === currentChatId) {
			// URL caught up with state — clear the pending flag.
			if (pendingNewChatRef.current === currentChatId) {
				pendingNewChatRef.current = null;
			}
			return;
		}

		// Guard programmatic chat creation/forking races: we just set currentChatId
		// and pushed/replaced the URL, but chatIdFromUrl hasn't propagated yet.
		// Wait for the URL to catch up instead of downgrading to the stale URL value.
		if (
			pendingNewChatRef.current !== null &&
			currentChatId === pendingNewChatRef.current &&
			chatIdFromUrl !== pendingNewChatRef.current
		) {
			return;
		}

		// Another chat gets the session that owes it a reply, with its messages,
		// or a new one. A blank chat keeps a session that is still blank: New
		// Chat switched to it already, and a first prompt may be on its way.
		// Release ownership so the chat loads from the server.
		const resumedReply = resumeReply(chatIdFromUrl);
		if (!resumedReply && (chatIdFromUrl || !isBlank())) {
			newSession();
		}
		resumedChatIdRef.current = resumedReply ? chatIdFromUrl : null;
		loadedChatIdRef.current = null;
		setCurrentChatId(chatIdFromUrl);
	}, [chatIdFromUrl, currentChatId, resumeReply, newSession, isBlank]);

	// Who is signed in can load after the page does: a reply that could not
	// be resumed without knowing who is asking is resumed then.
	useEffect(() => {
		const chatId = chatIdRef.current;
		if (chatId && resumeReply(chatId) && loadedChatIdRef.current !== chatId) {
			resumedChatIdRef.current = chatId;
		}
	}, [resumeReply]);

	useEffect(() => {
		chatIdRef.current = currentChatId;
	}, [currentChatId]);

	const selectedModelInfo = useMemo(
		() => getSelectedModelInfo(models, selectedModel),
		[models, selectedModel],
	);

	const speed = useResponseSpeed(
		selectedModel,
		selectedModelInfo,
		currentChatId,
	);
	const fast = speed?.fast;
	const supportsImages = hasCapability(selectedModelInfo, "vision");

	const supportsAudio = useMemo(() => {
		let model = availableModels.find((m) => m.id === selectedModel);
		if (!model && !selectedModel.includes("/")) {
			model = availableModels.find((m) => m.id.endsWith(`/${selectedModel}`));
		}
		return !!model?.audio;
	}, [availableModels, selectedModel]);

	const isOcrModel = !!selectedModelInfo?.def.output?.includes("ocr");

	const supportsDocuments =
		isOcrModel || hasCapability(selectedModelInfo, "document");

	const supportsImageGen = !!selectedModelInfo?.def.output?.includes("image");

	const supportsReasoning = hasCapability(selectedModelInfo, "reasoning");

	const reasoningEfforts = useMemo(
		() => getSelectedReasoningEfforts(selectedModelInfo),
		[selectedModelInfo],
	);

	const supportsWebSearch = hasCapability(selectedModelInfo, "webSearch");

	const buildRequestOptions = useCallback(
		(
			hasImageAttachments: boolean,
			options?: any,
			connectors = connectorData?.connectors,
		) => {
			// Only use image gen when the model supports it AND user didn't attach images for vision
			const useImageGen =
				supportsImageGen && !(supportsImages && hasImageAttachments);

			const { isGptImage, usesPixelDimensions, svgOnly } =
				getModelImageConfig(selectedModel);

			// Always forward the user's quality choice (including "auto") so it
			// surfaces in the activity log; the gateway treats "auto" as a no-op
			// upstream. getModelImageConfig owns which models expose the control,
			// so it stays the single source of truth for both playground surfaces.
			const includeQuality =
				getModelImageConfig(selectedModel).supportsQuality && !!imageQuality;
			// "auto" is the upstream default, so only forward an explicit
			// relaxation to keep the request body minimal.
			const includeModeration =
				getModelImageConfig(selectedModel).supportsModeration &&
				!!imageModeration &&
				imageModeration !== "auto";

			// Always send n explicitly to prevent providers from defaulting to >1
			const imageConfig = useImageGen
				? usesPixelDimensions
					? {
							...(isGptImage
								? alibabaImageSize !== "auto" && {
										image_size: alibabaImageSize,
									}
								: (svgOnly || alibabaImageSize !== "1024x1024") && {
										image_size: alibabaImageSize,
									}),
							...(includeQuality && { image_quality: imageQuality }),
							...(includeModeration && { moderation: imageModeration }),
							n: svgOnly ? 1 : imageCount,
						}
					: {
							...(imageAspectRatio !== "auto" && {
								aspect_ratio: imageAspectRatio,
							}),
							...(imageSize !== "1K" && { image_size: imageSize }),
							...(includeQuality && { image_quality: imageQuality }),
							...(includeModeration && { moderation: imageModeration }),
							n: imageCount,
						}
				: undefined;

			const noFallback = shouldDisableFallback(selectedModel);

			const connectorIds =
				connectors
					?.filter(
						(connector) =>
							connector.available && connector.connected && connector.enabled,
					)
					.map((connector) => connector.id) ?? [];

			return {
				...options,
				headers: {
					...(options?.headers ?? {}),
					...playgroundProjectHeaders(selectedProject?.id),
					...(noFallback ? { "x-no-fallback": "true" } : {}),
				},
				body: {
					...(options?.body ?? {}),
					model: selectedModel,
					...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
					...(fast && { service_tier: "priority" }),
					...(imageConfig ? { image_config: imageConfig } : {}),
					...(useImageGen ? { is_image_gen: true } : {}),
					...(webSearchEnabled && supportsWebSearch
						? { web_search: true }
						: {}),
					connector_ids:
						selectedModel === "auto" ||
						hasCapability(selectedModelInfo, "tools")
							? connectorIds
							: [],
					allow_connector_fallback: true,
					...(isTemporaryChat ? { temporary_chat: true } : {}),
					...(activeProjectId && !isTemporaryChat
						? { project_id: activeProjectId }
						: {}),
					...(activeSkills.length > 0
						? {
								skill_instructions: activeSkills
									.filter((s) => s.enabled)
									.map((s) => s.instructions)
									.join("\n\n"),
							}
						: {}),
				},
			};
		},
		[
			reasoningEffort,
			fast,
			supportsImageGen,
			supportsImages,
			imageAspectRatio,
			imageSize,
			alibabaImageSize,
			imageQuality,
			imageModeration,
			imageCount,
			selectedModel,
			webSearchEnabled,
			supportsWebSearch,
			connectorData,
			selectedModelInfo,
			isTemporaryChat,
			activeProjectId,
			activeSkills,
			selectedProject,
		],
	);

	const sendMessageWithHeaders = useCallback(
		(
			message: any,
			options?: any,
			connectors?: Awaited<ReturnType<typeof retryConnectors>>,
		) => {
			const hasImageAttachments = message.parts?.some(
				(p: any) => p.type === "file" && p.mediaType?.startsWith("image/"),
			);
			return sendMessage(
				message,
				buildRequestOptions(!!hasImageAttachments, options, connectors),
			);
		},
		[sendMessage, buildRequestOptions],
	);

	// Hot-path callbacks read messages through a ref so their identity stays
	// stable across streamed tokens; depending on the messages array directly
	// would defeat the memoized message components on every delta.
	const messagesRef = useRef(messages);
	useEffect(() => {
		messagesRef.current = messages;
	}, [messages]);

	const answeringApprovals = useRef(new Set<string>());
	const answeredApprovals = useRef(new Set<string>());
	const continuedApprovals = useRef(new Set<string>());
	const handleToolApproval = useCallback(
		async (id: string, approved: boolean) => {
			if (answeringApprovals.current.has(id)) {
				return;
			}
			answeringApprovals.current.add(id);
			// Snapshot the pending set before awaiting: the ref advances as the
			// store commits, so after the await a near-simultaneous second
			// approval could see an already-emptied set, and both answers would
			// pass the guard below and each send a continuation.
			const pendingIds =
				messagesRef.current
					.at(-1)
					?.parts.flatMap((part) =>
						(part.type === "dynamic-tool" || part.type.startsWith("tool-")) &&
						"state" in part &&
						part.state === "approval-requested" &&
						"approval" in part &&
						part.approval
							? [part.approval.id]
							: [],
					) ?? [];
			const chatId = chatIdRef.current;
			const live = startSend();
			await addToolApprovalResponse({ id, approved });
			answeredApprovals.current.add(id);
			// Left while the answer was recorded: no continuation is owed here.
			if (!live() || chatIdRef.current !== chatId) {
				return;
			}
			if (
				pendingIds.some(
					(pendingId) =>
						!answeredApprovals.current.has(pendingId) ||
						continuedApprovals.current.has(pendingId),
				)
			) {
				return;
			}
			if (!beginTurn()) {
				return;
			}
			// Claim continuation before yielding so simultaneous answers send only once.
			for (const pendingId of [...pendingIds, id]) {
				continuedApprovals.current.add(pendingId);
			}
			trackReply(chatId);
			await sendMessage(undefined, buildRequestOptions(false));
		},
		[
			addToolApprovalResponse,
			startSend,
			beginTurn,
			trackReply,
			sendMessage,
			buildRequestOptions,
		],
	);

	// Additional comparison chat windows (primary + up to two comparison panels)
	const [comparisonEnabled, setComparisonEnabled] = useState(
		() => searchParams.get("compare") === "1",
	);
	const [extraPanelModels, setExtraPanelModels] = useState(() =>
		initialComparisonPanels.map((panel) => panel.model),
	);
	const [extraPanelIds, setExtraPanelIds] = useState(() =>
		initialComparisonPanels.map((_, i) => i + 1),
	);
	const [comparisonChatIds, setComparisonChatIds] = useState<string[]>([]);
	const closeComparison = () => {
		setComparisonChatIds(
			extraPanelIds.map(
				(id, i) =>
					comparisonChatIds[i] || extraPanelChatIdsRef.current[id] || "",
			),
		);
		setComparisonEnabled(false);
	};
	const [syncedText, setSyncedText] = useState(initialPrompt ?? "");
	const isMobile = useIsMobile();
	const showPanels =
		comparisonEnabled &&
		!isTemporaryChat &&
		!isMobile &&
		extraPanelIds.length > 0;
	const panelSubmits = useRef(new Set<PanelSubmit>());
	const registerPanelSubmit = useCallback((submit: PanelSubmit) => {
		const submits = panelSubmits.current;
		submits.add(submit);
		return () => {
			submits.delete(submit);
		};
	}, []);
	// Each comparison panel's stop, by panel id, for prompts still being saved
	// before their comparison chat exists.
	const panelStops = useRef(new Map<number, () => void>());
	const registerPanelStop = useCallback((panelId: number, stop: () => void) => {
		const stops = panelStops.current;
		stops.set(panelId, stop);
		return () => {
			if (stops.get(panelId) === stop) {
				stops.delete(panelId);
			}
		};
	}, []);
	const [comparisonResetToken, setComparisonResetToken] = useState(0);
	const extraPanelChatIdsRef = useRef<Record<number, string>>({});

	const sidebarRef = useRef<ChatSidebarHandle | null>(null);

	// Chat API hooks
	const createChat = useCreateChat({ silent: true });
	const addMessage = useAddMessage();

	const { data: chatPlanStatus } = useChatPlanStatus(!!user);

	const updateMessage = useUpdateMessage();
	const updateChat = useUpdateChat({ silent: true });
	const comparisonSetting = useUpdateChat({ silent: true });
	// Deletes only as part of another action (an empty chat whose first
	// message failed to save, a closed comparison window), so without a toast.
	const deleteChat = useDeleteChat({ silent: true });
	const forkChat = useForkChat();
	const [openingForkId, setOpeningForkId] = useState<string | null>(null);
	const isForkingChat =
		forkChat.isPending ||
		(openingForkId !== null && openingForkId === currentChatId);
	const {
		data: currentChatData,
		refetch: refreshPrimary,
		isLoading: isChatLoading,
		isError: isChatLoadError,
		isRefreshing: isChatRefreshing,
	} = useDataChat(currentChatId ?? "");
	// A chat waiting for its refreshed copy has nothing to show yet.
	const verifyPanelRetry = async (id: string) => {
		const { data, isSuccess } = await refreshPrimary();
		if (!currentChatId || chatIdRef.current !== currentChatId) {
			return false;
		}
		if (!isSuccess || data?.chat.id !== currentChatId) {
			toast.error("Could not verify the comparison. Try again.");
			return false;
		}
		if (!data.chat.comparisonEnabled || !data.comparisonChatIds.includes(id)) {
			closeComparison();
			toast.info("Comparison changed. Reopen the chat to review its models.");
			return false;
		}
		return true;
	};
	const isChatOpening =
		isForkingChat ||
		isChatLoading ||
		(isChatRefreshing && messages.length === 0);
	const { mutateAsync: updateChatAsync } = updateChat;
	const saveChatSettings = useMemo(
		() =>
			createChatSettingsPersister((id, body) =>
				updateChatAsync({ params: { path: { id } }, body }),
			),
		[updateChatAsync],
	);

	// Chats reopen with their stored model and web search setting, so save a
	// switch made mid-conversation when the chat is next used.
	const persistChatSettings = useCallback(
		(chatId: string) => {
			const storedChat =
				currentChatData?.chat?.id === chatId ? currentChatData.chat : undefined;
			saveChatSettings(chatId, storedChat, {
				model: selectedModel,
				webSearch: webSearchEnabled,
			});
		},
		[currentChatData?.chat, selectedModel, webSearchEnabled, saveChatSettings],
	);

	const regenerateWithHeaders = useCallback(
		async (options?: any) => {
			if (!beginTurn()) {
				return;
			}
			const live = startSend();
			const id = chatIdRef.current;
			const connectors = await retryConnectors();
			if (!live() || !isShown() || id !== chatIdRef.current) {
				endTurn();
				return;
			}
			const lastUserMessage = [...messagesRef.current]
				.reverse()
				.find((m) => m.role === "user");
			const hasImageAttachments = lastUserMessage?.parts?.some(
				(p: any) =>
					(p.type === "file" && p.mediaType?.startsWith("image/")) ||
					p.type === "image_url",
			);
			trackReply(chatIdRef.current);
			if (chatIdRef.current) {
				persistChatSettings(chatIdRef.current);
			}
			setError(null);
			setFinishReason(null);
			return await regenerate(
				buildRequestOptions(!!hasImageAttachments, options, connectors),
			);
		},
		[
			beginTurn,
			startSend,
			endTurn,
			isShown,
			retryConnectors,
			trackReply,
			regenerate,
			buildRequestOptions,
			persistChatSettings,
		],
	);

	// Keep the project context in sync: an existing chat's own projectId wins;
	// without a chat, fall back to the ?project= param (new chat from a project).
	useEffect(() => {
		if (currentChatId) {
			if (currentChatData?.chat?.id === currentChatId) {
				setActiveProjectId(currentChatData.chat.projectId ?? null);
			} else if (!pendingNewChatRef.current) {
				// Navigating to a different chat whose data hasn't loaded yet —
				// don't keep showing the previous chat's project context. A chat
				// just created here (pendingNewChatRef) keeps the ?project= value.
				setActiveProjectId(null);
			}
		} else {
			setActiveProjectId(projectIdFromUrl);
		}
	}, [currentChatId, currentChatData?.chat, projectIdFromUrl]);

	useEffect(() => {
		// Use `status` from useChat (reactive) so
		// the effect re-runs when a stream finishes and can pick up a chat the
		// user navigated to mid-stream. A reply resumed from an earlier visit
		// already streams into this chat, so its settings load right away.
		const streaming = status === "submitted" || status === "streaming";
		const resumed =
			!!currentChatId && resumedChatIdRef.current === currentChatId;
		if (isTemporaryChat || (streaming && !resumed)) {
			return;
		}

		// No chat selected: drop ownership so the next chat we visit reloads cleanly.
		if (!currentChatId) {
			loadedChatIdRef.current = null;
			return;
		}

		if (
			!currentChatData?.messages ||
			currentChatId !== chatIdFromUrl ||
			chatIdRef.current !== currentChatId
		) {
			return;
		}

		const fetchedChatId = currentChatData.chat?.id ?? null;

		// Wait until the fetched data is for the chat the user actually selected —
		// otherwise we'd briefly render the previous chat's messages while
		// useDataChat refetches against the new key.
		if (fetchedChatId !== currentChatId) {
			return;
		}

		// Already loaded this chat's messages into useChat state. Skip so that
		// post-send query invalidations don't clobber the just-streamed reply.
		if (loadedChatIdRef.current === fetchedChatId) {
			return;
		}

		// A cached copy that a save has outdated would open the chat without
		// its latest reply: wait for the copy replacing it.
		if (isChatRefreshing) {
			return;
		}

		loadedChatIdRef.current = fetchedChatId;
		setOpeningForkId(null);

		if (currentChatData.chat?.model) {
			setSelectedModel(currentChatData.chat.model);
		}

		if (currentChatData.chat?.webSearch !== undefined) {
			setWebSearchEnabled(currentChatData.chat.webSearch);
		}

		setComparisonEnabled(currentChatData.chat.comparisonEnabled);

		const childIds =
			currentChatData.savedComparisonChatIds ??
			currentChatData.comparisonChatIds;
		setPanelDrafts({});
		extraPanelChatIdsRef.current = {};
		if (childIds && childIds.length > 0) {
			setComparisonChatIds(childIds);
			const firstPanel = panelIdCounterRef.current + 1;
			panelIdCounterRef.current += childIds.length;
			setExtraPanelIds(childIds.map((_, i) => firstPanel + i));
			setExtraPanelModels([]);
		} else {
			setComparisonChatIds([]);
			setExtraPanelIds([]);
			setExtraPanelModels([]);
		}

		if (resumed) {
			resumedChatIdRef.current = null;
			return;
		}

		setOcrPrompt(undefined);

		const filteredMessages = currentChatData.messages.filter(
			(msg, index, arr) =>
				msg.role !== "assistant" || arr[index + 1]?.role !== "assistant",
		);
		setMessages(
			filteredMessages.map((msg) => {
				const parts: any[] = [];

				if (msg.content) {
					parts.push({ type: "text", text: msg.content });
				}

				if ((msg as any).reasoning) {
					parts.push({ type: "reasoning", text: (msg as any).reasoning });
				}

				parts.push(...restoreAttachments(msg));

				if ((msg as any).tools) {
					try {
						const parsedTools = JSON.parse((msg as any).tools);
						if (Array.isArray(parsedTools)) {
							parts.push(...parsedTools.map((t: any) => ({ ...t })));
						}
					} catch (error) {
						toast.error("Failed to parse tools: " + getErrorMessage(error));
					}
				}

				if ((msg as any).sources) {
					try {
						const parsedSources = JSON.parse((msg as any).sources);
						if (Array.isArray(parsedSources)) {
							parts.push(...parsedSources.map((s: any) => ({ ...s })));
						}
					} catch (error) {
						toast.error("Failed to parse sources: " + getErrorMessage(error));
					}
				}

				return {
					id: msg.id,
					role: msg.role,
					content: msg.content ?? "",
					metadata: parsePlaygroundMessageMetadata(msg.metadata),
					createdAt: new Date(msg.createdAt),
					parts,
				};
			}),
		);
	}, [
		currentChatId,
		chatIdFromUrl,
		currentChatData,
		isChatRefreshing,
		status,
		setMessages,
		setSelectedModel,
		setWebSearchEnabled,
		isTemporaryChat,
	]);

	const isAuthenticated = !isUserLoading && !!user;
	const showAuthDialog = !user && (!isUserLoading || initiallySignedOut);

	const returnUrl = useMemo(() => {
		const search = searchParams.toString();
		return search ? `${pathname}?${search}` : pathname;
	}, [pathname, searchParams]);
	// The chat id comes from state: a chat created a moment ago is not in the
	// URL yet when the page is left right after sending.
	useEffect(() => {
		const params = new URLSearchParams(searchParams.toString());
		if (currentChatId) {
			params.set("id", currentChatId);
			// The prompt the page was opened with is part of the chat by now.
			params.delete("q");
		} else {
			params.delete("id");
		}
		const search = params.toString();
		rememberChat(search ? `${pathname}?${search}` : pathname);
	}, [pathname, searchParams, currentChatId]);

	// Track which project has had its key ensured to prevent duplicate calls
	const ensuredProjectRef = useRef<string | null>(null);
	const ensureKeyRequestRef = useRef<{
		projectId: string;
		request: Promise<void>;
	} | null>(null);
	// Bumped on logout/project reset so a stale in-flight request cannot mark
	// the next session as ensured.
	const ensureKeyGenerationRef = useRef(0);

	const ensurePlaygroundKey = useCallback(
		async (background = false) => {
			if (!isAuthenticated || !selectedProject) {
				throw new Error("Chat credentials are not ready yet.");
			}

			const projectId = selectedProject.id;
			if (ensuredProjectRef.current === projectId) {
				return;
			}
			if (ensureKeyRequestRef.current?.projectId === projectId) {
				try {
					await ensureKeyRequestRef.current.request;
					return;
				} catch (error) {
					// The page's own request says nothing to somebody who sends.
					if (background) {
						throw error;
					}
				}
			}

			const generation = ensureKeyGenerationRef.current;
			const request = (async () => {
				const response = await requestEnsuredKey(projectId, { background });
				if (!response.ok) {
					throw new Error(
						`Failed to prepare chat credentials (${response.status}).`,
					);
				}
				if (ensureKeyGenerationRef.current === generation) {
					ensuredProjectRef.current = projectId;
				}
			})();
			ensureKeyRequestRef.current = { projectId, request };

			try {
				await request;
			} finally {
				if (ensureKeyRequestRef.current?.request === request) {
					ensureKeyRequestRef.current = null;
				}
			}
		},
		[isAuthenticated, selectedProject],
	);

	// After login, ensure a playground key cookie exists via backend
	useEffect(() => {
		// Reset ref when user logs out or project is unset
		if (!isAuthenticated || !selectedProject) {
			ensureKeyGenerationRef.current += 1;
			ensuredProjectRef.current = null;
			ensureKeyRequestRef.current = null;
			return;
		}

		void ensurePlaygroundKey(true).catch((error: unknown) => {
			console.error("Failed to prepare chat credentials", error);
		});
	}, [
		isAuthenticated,
		selectedOrganization,
		selectedProject,
		ensurePlaygroundKey,
	]);

	const ensureCurrentChat = async (
		userMessage: string,
		wanted: () => boolean,
	): Promise<string> => {
		if (chatIdRef.current) {
			return chatIdRef.current;
		}

		try {
			const title = chatTitle(userMessage);

			const chatData = await createChat.mutateAsync({
				body: {
					title,
					model: selectedModel,
					webSearch: webSearchEnabled,
					comparisonEnabled,
					organizationId: selectedOrganization?.id ?? chatOrg?.id,
					...(activeProjectId ? { projectId: activeProjectId } : {}),
				},
			});
			const newChatId = chatData.chat.id;
			// Left while it was created: the chat open now stays as it is.
			if (!wanted()) {
				return newChatId;
			}

			setCurrentChatId(newChatId);
			chatIdRef.current = newChatId; // Manually update the ref
			// Claim ownership: this chat's messages are being populated by the
			// in-flight stream, so the post-send refetch must not reload from server.
			loadedChatIdRef.current = newChatId;
			// Tell the URL sync effect to ignore the stale chatIdFromUrl=null
			// until router.replace propagates.
			pendingNewChatRef.current = newChatId;

			// Update URL with new chat ID (without triggering navigation)
			const params = new URLSearchParams(searchParams.toString());
			params.set("id", newChatId);
			router.replace(`${pathname}?${params.toString()}`);

			return newChatId;
		} catch (error) {
			if (wanted()) {
				setError("Failed to create a new chat. Please try again.");
			}
			throw error;
		}
	};

	// Billing runs under the selected dashboard org, or the dedicated Chat org
	// in the Chat plan context (matching ensureCurrentChat's
	// selectedOrganization?.id ?? chatOrg?.id). Without resolving the Chat org
	// here, the Chat plan context skipped credit gating entirely and
	// unsubscribed users without credits could keep generating.
	const ensureBillableContext = () => {
		if (selectedOrganization) {
			// Chat plan credits live on the Chat org and never fund dashboard-org
			// requests, so only the org's own credits count here.
			if (
				isOrganizationAdmin(billingOrganization?.role) &&
				Number(billingOrganization?.credits) <= 0
			) {
				setTopUpMounted(true);
				setShowTopUp(true);
				return false;
			}
			return true;
		}
		if (
			chatPlanStatus &&
			Number(chatPlanStatus.regularCredits) <= 0 &&
			Number(chatPlanStatus.chatPlanCreditsRemaining) <= 0
		) {
			// Chat plan context has no top-ups — promote the subscription plans.
			router.push("/pricing");
			return false;
		}
		return true;
	};

	const handleUserMessage = async (
		content: string,
		requestType: "chat" | "ocr",
		images?: PromptImage[],
		audio?: PromptFile[],
		documents?: PromptFile[],
	) => {
		// A chat still loading has no history to send a prompt after.
		if (isChatOpening || !beginTurn()) {
			return undefined;
		}
		// Owed from here on: reopening the chat before the prompt is saved
		// resumes this send instead of opening the chat without it.
		trackReply(chatIdRef.current);
		const live = startSend();
		const mirror = syncInput && showPanels && comparisonFits();
		// Still on screen and not stopped: the send may change what is shown.
		const wanted = () => isShown() && live();
		let readyToStream = false;
		try {
			if (!ensureBillableContext()) {
				return undefined;
			}
			try {
				await ensurePlaygroundKey();
			} catch (error) {
				const errorMessage = getErrorMessage(error);
				if (wanted()) {
					setError(errorMessage);
				}
				toast.error(errorMessage);
				return undefined;
			}
			// The chat was left while credentials loaded: the prompt stays in the
			// composer instead of landing in whichever chat is open now.
			if (!wanted()) {
				return undefined;
			}

			let savedUserMessage: { id: string } | undefined;
			let comparisonConfirmed = false;
			const savePrompt = async (chatId: string) => {
				const savedMessage = await addMessage.mutateAsync({
					params: { path: { id: chatId } },
					body: {
						role: "user",
						metadata: { ocr: requestType === "ocr" },
						...(content.trim() ? { content } : {}),
						...storedAttachments(images, audio, documents),
					},
				});
				comparisonConfirmed = savedMessage.comparisonEnabled;
				return savedMessage.message;
			};
			setError(null);
			setFinishReason(null);
			setIsLoading(true);
			posthog.capture("playground_chat_sent", {
				model: selectedModel,
				has_images: !!images?.length,
				has_audio: !!audio?.length,
				has_documents: !!documents?.length,
				web_search: webSearchEnabled,
			});
			if (isTemporaryChat) {
				trackReply(null);
				setIsLoading(false);

				readyToStream = true;
				return { id: crypto.randomUUID() };
			}

			const isNewChat = !chatIdRef.current;
			let chatId: string | undefined;

			try {
				chatId = await ensureCurrentChat(content, wanted);
				if (live()) {
					trackReply(chatId, isNewChat);
				}

				savedUserMessage = await savePrompt(chatId);
				if (!isNewChat) {
					persistChatSettings(chatId);
				}
			} catch (error: any) {
				// If chat not found, it means the chat was deleted or is stale
				if (
					error?.status === 404 &&
					error?.message?.includes("Chat not found")
				) {
					// Left meanwhile: the chat open now is not the one that is gone.
					if (!wanted()) {
						return undefined;
					}
					clearingChatRef.current = true;
					chatIdRef.current = null;
					setCurrentChatId(null);
					setMessages([]);

					// Try again with a new chat
					try {
						const newChatId = await ensureCurrentChat(content, wanted);
						if (live()) {
							trackReply(newChatId, true);
						}
						savedUserMessage = await savePrompt(newChatId);
						setIsLoading(false);
					} catch (retryError) {
						const retryErrorMessage = getErrorMessage(retryError);
						if (wanted()) {
							setError(retryErrorMessage);
						}
						toast.error(retryErrorMessage);
						setIsLoading(false);
						return undefined;
					}
				} else if (
					// If free limit or message limit is hit, keep the existing UI state and
					// show a helpful toast instead of treating it like a hard failure.
					error?.status === 400 &&
					(error?.message?.includes("MESSAGE_LIMIT_REACHED") ||
						error?.message?.includes("FREE_LIMIT_REACHED"))
				) {
					toast.error(error.message);
					return undefined;
				} else {
					const errorMessage = getErrorMessage(error);
					// The chat open now did not fail: the toast alone reports it.
					if (wanted()) {
						setError(errorMessage);
					}
					toast.error(errorMessage);

					// If it was a new chat and we failed to add the first message, delete the chat
					if (isNewChat && chatId) {
						try {
							await deleteChat.mutateAsync({
								params: { path: { id: chatId } },
							});
							if (chatIdRef.current === chatId) {
								setCurrentChatId(null);
								clearingChatRef.current = true;
								chatIdRef.current = null;
								setMessages([]);
							}
						} catch (cleanupError) {
							toast.error(
								"Failed to cleanup chat: " + getErrorMessage(cleanupError),
							);
						}
					}
					return undefined;
				}
			} finally {
				setIsLoading(false);
			}

			// Stopped while the prompt was saved: it stays in its chat, but starts
			// no reply there.
			if (!live()) {
				return undefined;
			}

			// When sync is enabled and comparison windows are open, mirror the
			// submitted prompt into each extra window as a separate user message.
			// Fire without awaiting so the primary panel can start streaming in
			// parallel rather than waiting for all extra panels to finish first.
			// A chat left meanwhile replies in the background, without mirroring
			// into the panels open now.
			if (
				comparisonEnabled &&
				savedUserMessage &&
				isShown() &&
				!comparisonConfirmed
			) {
				closeComparison();
				toast.info("Comparison is off. Only the primary model will reply.");
			}
			if (
				mirror &&
				comparisonConfirmed &&
				savedUserMessage &&
				isShown() &&
				comparisonFits()
			) {
				const submitFns = Array.from(panelSubmits.current);
				void Promise.allSettled(
					submitFns.map((submit) => submit(content)),
				).then((results) => {
					for (const result of results) {
						if (result.status === "rejected") {
							// Don't surface comparison errors as hard failures;
							// capture as telemetry instead of logging to console.
							posthog.capture("playground_mirror_prompt_failure", {
								reason: String(result.reason),
							});
						}
					}
				});
			}
			readyToStream = savedUserMessage !== undefined;
			return savedUserMessage;
		} finally {
			if (!readyToStream) {
				endTurn();
				trackReply(null);
			}
		}
	};

	const handleOcrMessage = async (
		document: OcrDocument,
		userMessage: { id: string; parts: UIMessage["parts"] },
	) => {
		const chatId = chatIdRef.current;
		// Capture before appending: an empty list means this is the chat's first
		// exchange, so the auto-title should be derived only now (not on later
		// sends, which would otherwise keep overwriting the title).
		const isFirstMessage = messages.every(({ id }) => id === userMessage.id);
		setError(null);
		setFinishReason(null);
		setOcrPending(true);
		setOcrPrompt({ id: userMessage.id, document });

		// Mirror the user's upload into the live message list so it renders
		// immediately; persistence already happened via handleUserMessage.
		setMessages((prev) => [
			...prev.filter(({ id }) => id !== userMessage.id),
			{ id: userMessage.id, role: "user", parts: userMessage.parts },
		]);

		const { providerId, modelId } = parseModelSelectorValue(selectedModel);
		const ocrModel = providerId ? `${providerId}/${modelId}` : modelId;
		const noFallback = shouldDisableFallback(selectedModel);

		// The OCR result must only land in the chat it was sent from — the user
		// may switch chats while the request is in flight.
		const stillOnChat = () => chatIdRef.current === chatId;

		posthog.capture("playground_chat_sent", {
			model: selectedModel,
			ocr: true,
		});

		try {
			const response = await fetch("/api/ocr", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...playgroundProjectHeaders(selectedProject?.id),
					...(noFallback ? { "x-no-fallback": "true" } : {}),
				},
				body: JSON.stringify({ model: ocrModel, document }),
			});
			await reportEmailNotVerified(response);
			const data = await response.json();

			if (!response.ok) {
				const message = refusalText(
					(data?.error?.message as string | undefined) ??
						(typeof data?.error === "string" ? data.error : undefined) ??
						"OCR request failed",
				);
				if (stillOnChat()) {
					setError(message);
				}
				toast.error(message);
				return;
			}

			const pages: Array<{ markdown?: string }> = Array.isArray(data?.pages)
				? data.pages
				: [];
			const markdown = pages
				.map((page) => stripOcrImages(page?.markdown ?? ""))
				.filter((text) => text.trim().length > 0)
				.join("\n\n---\n\n");
			const content = markdown || "_No text was extracted from the document._";
			const replyId = crypto.randomUUID();

			// Only mirror into the live view if the user hasn't navigated away;
			// persistence below still saves to the original chat regardless.
			if (stillOnChat()) {
				setMessages((prev) => [
					...prev,
					{
						id: replyId,
						role: "assistant",
						parts: [{ type: "text", text: content }],
					},
				]);
			}

			if (chatId) {
				try {
					await addMessage.mutateAsync({
						params: { path: { id: chatId } },
						body: {
							id: replyId,
							role: "assistant",
							content,
							replyToId: userMessage.id,
						},
					});
				} catch (error) {
					toast.error(`Failed to save OCR response: ${getErrorMessage(error)}`);
				}

				// OCR sends carry no user text, so the chat would otherwise stay
				// "New Chat". Derive a title from the first OCR result only (the
				// chat's first message), leaving later sends and manual renames
				// untouched.
				const currentTitle = currentChatData?.chat?.title;
				if (
					markdown &&
					isFirstMessage &&
					(!currentTitle || currentTitle === "New Chat")
				) {
					const firstLine =
						content
							.split("\n")
							.map((line) =>
								line
									.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
									.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
									.replace(/[*_~`]/g, "")
									.replace(/^#+\s*/, "")
									.trim(),
							)
							.find((line) => line.length > 0) ?? "";
					if (firstLine) {
						const title = chatTitle(firstLine);
						updateChat.mutate({
							params: { path: { id: chatId } },
							body: { title },
						});
					}
				}
			}
		} catch (error) {
			const message = getErrorMessage(error);
			if (stillOnChat()) {
				setError(message);
			}
			toast.error(message);
		} finally {
			endTurn();
			trackReply(null);
			setOcrPending(false);
			refreshCredits();
		}
	};

	const lastMessage = messages.at(-1);
	const lastOcr = lastMessage?.id === ocrPrompt?.id ? ocrPrompt : undefined;
	const retryOcr = () => {
		if (!lastOcr || !lastMessage || !isOcrModel || !beginTurn()) {
			return;
		}
		trackReply(chatIdRef.current);
		void handleOcrMessage(lastOcr.document, lastMessage);
	};

	const handleSyncedSubmitFromExtraPanel = async (content: string) => {
		if (isOcrModel) {
			toast.error(
				"Choose a chat model in the first pane or turn off Sync prompt input.",
			);
			return;
		}
		const savedMessage = await handleUserMessage(content, "chat");
		if (!savedMessage) {
			return;
		}
		const parts: any[] = [{ type: "text", text: content }];
		void sendMessageWithHeaders(
			{ id: savedMessage.id, role: "user", parts },
			{ body: { model: selectedModel } },
		);
	};

	const handleEditUserMessage = async (message: UIMessage, content: string) => {
		const chatId = chatIdRef.current;
		if (!chatId) {
			toast.error("No chat selected.");
			return false;
		}

		const editedMessage = buildEditedUserMessage(message, content);
		if (
			!editedMessage.parts.length ||
			!ensureBillableContext() ||
			!beginTurn()
		) {
			return false;
		}

		const fail = (error: unknown) => {
			endTurn();
			trackReply(null);
			const errorMessage = getErrorMessage(error);
			setError(errorMessage);
			toast.error(errorMessage);
		};
		setError(null);
		setFinishReason(null);
		trackReply(chatId);
		const live = startSend();
		try {
			const connectors = await retryConnectors();
			if (!live() || !isShown() || chatIdRef.current !== chatId) {
				endTurn();
				trackReply(null);
				return false;
			}
			const images = getImagesForStorage(message);
			const audios = getAudiosForStorage(message);
			const { previousChatId, message: revision } =
				await updateMessage.mutateAsync({
					params: { path: { id: chatId, messageId: message.id } },
					body: {
						revision: {
							...(content.trim() ? { content } : {}),
							...storedAttachments(images, audios),
						},
					},
				});
			if (chatIdRef.current !== chatId || !live()) {
				endTurn();
				trackReply(null);
				return false;
			}
			if (previousChatId) {
				toast.success("Previous version saved in chat history", {
					action: {
						label: "Open",
						onClick: () => handleChatSelect(previousChatId),
					},
				});
			}
			persistChatSettings(chatId);
			void sendMessageWithHeaders(
				{
					...editedMessage,
					id: revision.id,
					messageId: message.id,
				},
				undefined,
				connectors,
			).catch(fail);
			return true;
		} catch (error) {
			fail(error);
			return false;
		}
	};

	// Leaving a conversation stops its replies, comparison panels included,
	// and the prompts still being saved for them. What already arrived is
	// saved by the sessions left behind.
	const stopReplies = () => {
		stopSession();
		panelStops.current.forEach((stopPanel) => stopPanel());
		for (const childId of [
			...comparisonChatIds,
			...Object.values(extraPanelChatIdsRef.current),
		]) {
			findLiveReply(childId, user?.id)?.stop();
		}
	};

	const clearMessages = () => {
		setOpeningForkId(null);
		pendingNewChatRef.current = null;
		setPanelDrafts({});
		stopReplies();
		newSession();
		speed?.setFast(false);
		setError(null);
		setFinishReason(null);
		setCurrentChatId(null);
		clearingChatRef.current = true;
		chatIdRef.current = null;
		// Remove id param from URL
		const params = new URLSearchParams(searchParams.toString());
		params.delete("id");
		params.delete("view");
		params.delete("shareOrgId");
		params.delete("shareId");
		const targetPathname = pathname;
		const newUrl = params.toString()
			? `${targetPathname}?${params.toString()}`
			: targetPathname;
		router.push(newUrl);
	};

	const hasTemporaryMessages = isTemporaryChat && messages.length > 0;

	const handleToggleTemporaryChat = () => {
		if (isTemporaryChat) {
			if (
				hasTemporaryMessages &&
				!window.confirm(
					"Leave this temporary chat? You won’t be able to reopen it.",
				)
			) {
				return;
			}
			clearMessages();
			setIsTemporaryChat(false);
			return;
		}
		clearMessages();
		setComparisonEnabled(false);
		setExtraPanelIds([]);
		setExtraPanelModels([]);
		setComparisonResetToken((token) => token + 1);
		extraPanelChatIdsRef.current = {};
		setIsTemporaryChat(true);
	};

	const handleNewChat = async () => {
		setOpeningForkId(null);
		pendingNewChatRef.current = null;
		setPanelDrafts({});
		stopReplies();
		newSession();
		speed?.setFast(false);
		setIsLoading(true);
		setError(null);
		setFinishReason(null);
		try {
			clearingChatRef.current = true;
			chatIdRef.current = null;
			// Remove id and comparison params from URL
			const params = new URLSearchParams(searchParams.toString());
			params.delete("id");
			params.delete("view");
			params.delete("shareOrgId");
			params.delete("shareId");
			params.delete("compare");
			// Reset model param to primary model only
			if (selectedModel) {
				params.set("model", selectedModel);
			}
			const targetPathname = pathname;
			const newUrl = params.toString()
				? `${targetPathname}?${params.toString()}`
				: targetPathname;
			router.push(newUrl);
			// Clear comparison windows as well
			setComparisonEnabled(false);
			setExtraPanelIds([]);
			setExtraPanelModels([]);
			setComparisonResetToken((token) => token + 1);
			extraPanelChatIdsRef.current = {};
			setComparisonChatIds([]);
		} catch {
			setError("Failed to create new chat. Please try again.");
		} finally {
			setIsLoading(false);
		}
	};

	const handleChatSelect = (chatId: string) => {
		// Reopening the chat on screen must not interrupt its reply.
		if (chatId !== chatIdRef.current) {
			pendingNewChatRef.current = null;
			stopReplies();
			speed?.setFast(false);
			setError(null);
			setFinishReason(null);
		}
		// Update URL with chat ID - this will trigger the useEffect to update state
		const params = new URLSearchParams(searchParams.toString());
		params.set("id", chatId);
		params.delete("view");
		params.delete("shareOrgId");
		params.delete("shareId");
		const targetPathname = pathname;
		router.push(
			params.toString()
				? `${targetPathname}?${params.toString()}`
				: targetPathname,
		);
	};

	const handleForkChat = useCallback(
		async (panelChatId?: string, panelDraft?: string) => {
			const chatId = panelChatId ?? chatIdRef.current;
			if (!chatId || isForkingChat || isTemporaryChat) {
				return;
			}
			const origin = chatIdRef.current;
			const live = startSend();
			try {
				const data = await forkChat.mutateAsync({
					params: { path: { id: chatId } },
				});
				if (!live() || !isShown() || chatIdRef.current !== origin) {
					return;
				}
				const newChatId = data.chat.id;
				if (panelDraft !== undefined) {
					setText(panelDraft);
					setSyncedText(panelDraft);
				}
				setError(null);
				setFinishReason(null);
				newSession();
				loadedChatIdRef.current = null;
				pendingNewChatRef.current = newChatId;
				setOpeningForkId(newChatId);
				setCurrentChatId(newChatId);
				chatIdRef.current = newChatId;

				const params = new URLSearchParams(searchParams.toString());
				params.set("id", newChatId);
				params.delete("model");
				params.delete("compare");
				params.delete("view");
				params.delete("shareOrgId");
				params.delete("shareId");
				router.push(`${pathname}?${params.toString()}`);
				sidebarRef.current?.scrollToTop();
				toast.success("Chat forked");
			} catch {}
		},
		[
			forkChat,
			startSend,
			isForkingChat,
			isTemporaryChat,
			isShown,
			newSession,
			pathname,
			router,
			searchParams,
		],
	);

	const handleSelectModel = useCallback(
		(model: string) => {
			const { modelId } = parseModelSelectorValue(model);
			if (offerStudio(modelId)) {
				return;
			}
			setSelectedModel(model);
			const currentParams = new URLSearchParams(window.location.search);
			const allModels =
				comparisonEnabled && extraPanelModels.length > 0
					? [model, ...extraPanelModels]
					: [model];
			if (model) {
				currentParams.set("model", allModels.join(","));
			} else {
				currentParams.delete("model");
			}
			const qs = currentParams.toString();
			router.replace(`${pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
		},
		[pathname, router, comparisonEnabled, extraPanelModels, offerStudio],
	);

	const {
		providerId: selectedProviderId,
		modelId: selectedModelId,
		region: selectedRegion,
	} = parseModelSelectorValue(selectedModel);

	const availableRegions = selectedProviderId
		? (models
				.find((m) => m.id === selectedModelId)
				?.mappings.filter(
					(m) => m.providerId === selectedProviderId && m.region,
				)
				.map((m) => m.region as string) ?? [])
		: [];

	const handleRegionChange = (region: string) => {
		const newValue = region
			? `${selectedProviderId}/${selectedModelId}:${region}`
			: `${selectedProviderId}/${selectedModelId}`;
		handleSelectModel(newValue);
	};

	const handleExtraPanelModelChange = useCallback(
		(index: number, model: string) => {
			setExtraPanelModels((prev) => {
				if (prev[index] === model) {
					return prev;
				}
				const next = [...prev];
				next[index] = model;
				return next;
			});
		},
		[],
	);

	// Keep URL model param in sync with all comparison models
	useEffect(() => {
		const currentParams = new URLSearchParams(window.location.search);
		// clearingChatRef is set alongside chatIdRef.current = null only when code
		// explicitly clears away from a chat. Guard here so we don't strip a newly
		// selected chat's id when navigating from blank state (chatIdRef also null).
		if (!chatIdRef.current && clearingChatRef.current) {
			currentParams.delete("id");
			clearingChatRef.current = false;
		}
		if (comparisonEnabled && extraPanelIds.length > 0) {
			const allModels = [selectedModel, ...extraPanelModels];
			currentParams.set("model", allModels.join(","));
			currentParams.set("compare", "1");
		} else {
			if (selectedModel) {
				currentParams.set("model", selectedModel);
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
	}, [
		comparisonEnabled,
		extraPanelIds.length,
		selectedModel,
		extraPanelModels,
		pathname,
		router,
	]);

	const toggleSyncInput = () => {
		if (syncInput) {
			for (const panelId of extraPanelIds) {
				if (blockedUploadPanels.current.has(panelId) && !panelDrafts[panelId]) {
					setPanelDraft(panelId, syncedText);
				}
			}
		}
		blockedUploadPanels.current.clear();
		setSyncInput(!syncInput);
	};
	const primaryText = syncInput ? syncedText : text;
	const setPrimaryText = (value: string) => {
		if (syncInput) {
			setSyncedText(value);
		}
		setText(value);
	};

	// Reset reasoning effort when switching to a model that doesn't support
	// it. The effective options mirror what the selector renders: the model's
	// declared efforts, or the generic fallback set when undeclared.
	useEffect(() => {
		if (!reasoningEffort) {
			return;
		}
		const effortOptions =
			reasoningEfforts ?? getFallbackReasoningEffortOptions(selectedModel);
		if (!supportsReasoning || !effortOptions.includes(reasoningEffort)) {
			setReasoningEffort("");
		}
	}, [supportsReasoning, reasoningEffort, reasoningEfforts, selectedModel]);

	// Reset image size/quality only when the selected model changes and the
	// current value is not valid for the new model. Including alibabaImageSize
	// or imageQuality in the deps would clobber a user's explicit selection.
	useEffect(() => {
		const config = getModelImageConfig(selectedModel);
		if (config.usesPixelDimensions) {
			if (!config.availableSizes.includes(alibabaImageSize as never)) {
				setAlibabaImageSize(config.defaultSize);
			}
		} else if (!config.availableSizes.includes(imageSize as never)) {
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
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selectedModel]);

	const handleSelectOrganization = (org: Organization | null) => {
		// Switching org changes the billing context: chats run under the selected
		// org's project key. Route to the full chat experience (not the read-only
		// shared-chats view) so New Chat works and credits resolve to that org.
		const params = new URLSearchParams();
		params.set("model", selectedModel);
		if (org?.id) {
			params.set("orgId", org.id);
		}
		router.push(`/?${params.toString()}`);
	};

	const handleOrganizationCreated = (org: Organization) => {
		router.push(`/org/${org.id}`);
	};

	const handleSelectProject = (project: Project | null) => {
		if (!project) {
			return;
		}
		const params = new URLSearchParams(Array.from(searchParams.entries()));
		params.set("orgId", project.organizationId);
		params.set("projectId", project.id);
		if (!params.get("model")) {
			params.set("model", selectedModel);
		}
		router.push(params.toString() ? `/?${params.toString()}` : "/");
	};

	const handleProjectCreated = (project: Project) => {
		const params = new URLSearchParams(Array.from(searchParams.entries()));
		params.set("orgId", project.organizationId);
		params.set("projectId", project.id);
		if (!params.get("model")) {
			params.set("model", selectedModel);
		}
		router.push(params.toString() ? `/?${params.toString()}` : "/");
	};

	const speechKey = dictationKey(sessionId, currentChatId, isTemporaryChat);

	return (
		<SidebarProvider>
			<a
				href="#conversation"
				className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:p-3"
			>
				Skip to chat
			</a>

			<div className="flex h-svh bg-background w-full overflow-hidden">
				{isTemporaryChat ? null : (
					<ChatSidebar
						ref={sidebarRef}
						onNewChat={handleNewChat}
						onChatSelect={handleChatSelect}
						currentChatId={currentChatId ?? undefined}
						isLoading={isLoading}
						organizations={organizations}
						selectedOrganization={selectedOrganization}
						onSelectOrganization={handleSelectOrganization}
						onOrganizationCreated={handleOrganizationCreated}
						projects={projects}
						selectedProject={selectedProject}
						onSelectProject={handleSelectProject}
						onProjectCreated={handleProjectCreated}
					/>
				)}
				<main
					id="conversation"
					tabIndex={-1}
					aria-label="Chat"
					className="flex flex-1 flex-col w-full min-h-0 min-w-0 overflow-hidden"
				>
					<header className="shrink-0">
						<ChatHeader
							models={models}
							providers={providers}
							selectedModel={selectedModel}
							setSelectedModel={handleSelectModel}
							comparisonEnabled={comparisonEnabled}
							comparisonDisabled={
								turns.active.size > 0 ||
								comparisonSetting.isPending ||
								isChatOpening ||
								!!retrySave ||
								ocrPending ||
								isLoading
							}
							onComparisonEnabledChange={(enabled) => {
								if (!enabled) {
									closeComparison();
								}
								if (!currentChatId) {
									setComparisonEnabled(enabled);
									return;
								}
								comparisonSetting.mutate(
									{
										params: { path: { id: currentChatId } },
										body: { comparisonEnabled: enabled },
									},
									{
										onSuccess: ({ chat }) => {
											if (chat.id === chatIdRef.current) {
												setComparisonEnabled(chat.comparisonEnabled);
											}
										},
										onError: () => {
											if (!enabled) {
												toast.warning(
													"Comparison is off here, but the change was not saved. Check Compare when you reopen this chat.",
												);
											}
										},
									},
								);
							}}
							showGlobalModelSelector={!showPanels}
							isTemporaryChat={isTemporaryChat}
							onToggleTemporaryChat={handleToggleTemporaryChat}
							showTemporaryChatSwitcher={!currentChatId}
							isTemporaryChatToggleDisabled={
								isLoading || status === "submitted" || status === "streaming"
							}
							hasTemporaryMessages={hasTemporaryMessages}
							currentChatId={currentChatId}
							isShareChatDisabled={
								isChatOpening ||
								status === "submitted" ||
								status === "streaming"
							}
							shareId={currentChatData?.chat?.shareId ?? null}
							orgShares={currentChatData?.chat?.orgShares ?? []}
							organizations={organizations}
							chatTitle={currentChatData?.chat?.title ?? null}
							previewPrompt={getFirstUserMessageText(messages)}
						/>
					</header>
					{activeProjectId && !isTemporaryChat ? (
						<ProjectContextBanner projectId={activeProjectId} />
					) : null}
					{!comparisonEnabled &&
						currentChatId &&
						comparisonChatIds.some(Boolean) &&
						!isTemporaryChat && (
							<p
								role="status"
								className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground"
							>
								{isMobile
									? "Other replies are saved. Open Compare on a larger screen to see them."
									: "Other replies are saved. Turn on Compare to see them and send to multiple models."}
							</p>
						)}
					{comparisonEnabled && isMobile && !isTemporaryChat && (
						<p
							role="status"
							className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground"
						>
							Comparison paused. Only the displayed model will reply.
						</p>
					)}
					{comparisonEnabled && !isTemporaryChat && !isMobile ? (
						<div className="hidden md:flex shrink-0 border-b bg-muted/40 px-4 py-2 items-center justify-between gap-3">
							<div className="flex items-center gap-2 text-xs text-muted-foreground">
								<span className="font-medium">Chat windows</span>
								<span>
									{1 + extraPanelIds.length}
									{" / "}3
								</span>
								<Button
									size="sm"
									variant="outline"
									disabled={extraPanelIds.length >= 2}
									onClick={() =>
										setExtraPanelIds((prev) => {
											if (prev.length >= 2) {
												return prev;
											}
											const nextId = panelIdCounterRef.current + 1;
											panelIdCounterRef.current = nextId;
											return [...prev, nextId];
										})
									}
								>
									Add model for comparison
								</Button>
								{extraPanelIds.length > 0 ? (
									<Button
										size="sm"
										variant="ghost"
										onClick={() => {
											const lastIndex = extraPanelIds.length - 1;
											const removedPanelId = extraPanelIds[lastIndex];
											if (removedPanelId === undefined) {
												return;
											}
											const removedChatId =
												comparisonChatIds[lastIndex] ||
												extraPanelChatIdsRef.current[removedPanelId];
											const {
												[removedPanelId]: _removedChatId,
												...remainingChatIds
											} = extraPanelChatIdsRef.current;
											extraPanelChatIdsRef.current = remainingChatIds;

											panelStops.current.get(removedPanelId)?.();
											setPanelDraft(removedPanelId, "");
											setExtraPanelIds((prev) => prev.slice(0, lastIndex));
											setComparisonChatIds((prev) => prev.slice(0, lastIndex));
											setExtraPanelModels((prev) => prev.slice(0, -1));
											if (removedChatId) {
												// Its reply has nowhere left to go.
												discardReply(removedChatId);
												deleteChat.mutate({
													params: { path: { id: removedChatId } },
												});
											}
										}}
									>
										Remove window
									</Button>
								) : null}
							</div>
							<div className="flex items-center gap-2 text-xs text-muted-foreground">
								<span className="font-medium">Sync prompt input</span>
								<Button
									size="sm"
									variant={syncInput ? "default" : "outline"}
									onClick={toggleSyncInput}
								>
									{syncInput ? "On" : "Off"}
								</Button>
							</div>
						</div>
					) : null}
					<section className="flex flex-col flex-1 min-h-0 w-full overflow-hidden">
						<div
							className={`grid h-full ${
								!showPanels
									? "grid-cols-1 w-full"
									: "gap-4 p-4 " +
										(extraPanelIds.length === 1
											? "grid-cols-1 md:grid-cols-2"
											: "grid-cols-1 md:grid-cols-3")
							}`}
						>
							<div
								className={
									showPanels
										? "flex flex-col h-full min-h-0 min-w-0 rounded-lg border bg-background"
										: "flex flex-col min-h-0 min-w-0 w-full"
								}
							>
								{showPanels && (
									<div className="shrink-0 border-b bg-muted/40 px-3 py-2 flex items-center justify-between gap-2">
										<span className="text-xs font-medium text-muted-foreground">
											Model 1
										</span>
										<div className="w-full max-w-xs">
											<ModelSelector
												models={models}
												providers={providers}
												value={selectedModel}
												onValueChange={handleSelectModel}
												placeholder="Select a model..."
											/>
										</div>
									</div>
								)}
								<div className="min-h-0 flex-1">
									<ChatUI
										speechKey={speechKey}
										models={models}
										savedMessages={
											isTemporaryChat ? undefined : currentChatData?.messages
										}
										heroSuggestions={heroSuggestions}
										messages={messages}
										supportsImages={supportsImages}
										supportsAudio={supportsAudio}
										supportsDocuments={supportsDocuments}
										supportsImageGen={supportsImageGen}
										sendMessage={sendMessageWithHeaders}
										onToolApproval={handleToolApproval}
										selectedModel={selectedModel}
										text={primaryText}
										setText={setPrimaryText}
										status={status}
										stop={stop}
										regenerate={
											isOcrModel || lastOcr ? undefined : regenerateWithHeaders
										}
										speed={speed}
										reasoningEffort={reasoningEffort}
										setReasoningEffort={setReasoningEffort}
										supportsReasoning={supportsReasoning}
										reasoningEfforts={reasoningEfforts}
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
										supportsWebSearch={supportsWebSearch}
										webSearchEnabled={webSearchEnabled}
										setWebSearchEnabled={setWebSearchEnabled}
										availableRegions={availableRegions}
										selectedRegion={selectedRegion}
										onRegionChange={handleRegionChange}
										onUserMessage={handleUserMessage}
										onEditUserMessage={
											showPanels ? undefined : handleEditUserMessage
										}
										isOcr={isOcrModel}
										onOcrMessage={handleOcrMessage}
										onOcrRetry={lastOcr ? retryOcr : undefined}
										ocrPending={ocrPending}
										isLoading={isLoading || isChatOpening}
										onRetryLoad={
											openingForkId &&
											openingForkId === currentChatId &&
											isChatLoadError
												? () => void refreshPrimary()
												: undefined
										}
										turnPending={turnPending}
										retrySave={retrySave}
										interrupted={interrupted}
										error={error}
										finishReason={finishReason}
										floatingInput={!showPanels}
										isTemporaryChat={isTemporaryChat}
										forkChat={!isTemporaryChat ? handleForkChat : undefined}
										isForkingChat={isForkingChat}
										activeSkills={activeSkills}
										onSelectSkill={(skill) =>
											setActiveSkills((prev) =>
												prev.some((s) => s.id === skill.id)
													? prev
													: [...prev, skill],
											)
										}
										onRemoveSkill={(id) =>
											setActiveSkills((prev) => prev.filter((s) => s.id !== id))
										}
									/>
								</div>
							</div>
							{comparisonEnabled && !isTemporaryChat
								? extraPanelIds.map((panelId, index) => (
										<Activity
											key={comparisonChatIds[index] || panelId}
											mode={showPanels ? "visible" : "hidden"}
										>
											<div className="flex flex-col min-w-0 h-full min-h-0">
												<ExtraChatPanel
													speechKey={speechKey}
													heroSuggestions={
														initialComparisonPanels[index]?.heroSuggestions
													}
													turns={turns}
													userId={user?.id}
													organizationRole={selectedOrganization?.role}
													billingProjectId={selectedProject?.id}
													panelIndex={index + 2}
													models={models}
													providers={providers}
													availableModels={availableModels}
													initialModel={
														extraPanelModels[index] ?? selectedModel
													}
													syncInput={syncInput}
													syncedText={syncedText}
													setSyncedText={setSyncedText}
													onRegisterExternalSubmit={registerPanelSubmit}
													panelId={panelId}
													text={panelDrafts[panelId] ?? ""}
													setPanelDraft={setPanelDraft}
													onBlockedUpload={() =>
														blockedUploadPanels.current.add(panelId)
													}
													onRegisterStop={registerPanelStop}
													onSyncedSubmitFromPanel={
														handleSyncedSubmitFromExtraPanel
													}
													syncedActiveSkills={
														syncInput ? activeSkills : undefined
													}
													setSyncedActiveSkills={
														syncInput ? setActiveSkills : undefined
													}
													onModelChange={(model) =>
														handleExtraPanelModelChange(index, model)
													}
													offerStudio={offerStudio}
													resetToken={comparisonResetToken}
													primaryChatId={currentChatId}
													primaryChatIdRef={chatIdRef}
													verifyPanelRetry={verifyPanelRetry}
													onForkChat={handleForkChat}
													isForkingChat={isForkingChat}
													initialChatId={
														comparisonChatIds[index] ||
														extraPanelChatIdsRef.current[panelId] ||
														null
													}
													onComparisonChatCreated={(id, parentId) => {
														// Created for a chat left meanwhile: the panels on
														// screen now are another chat's.
														if (chatIdRef.current === parentId) {
															extraPanelChatIdsRef.current[panelId] = id;
														}
													}}
													isParentLoading={isChatLoading}
												/>
											</div>
										</Activity>
									))
								: null}
						</div>
					</section>
				</main>
			</div>
			{topUpMounted && (
				<TopUpCreditsDialog
					open={showTopUp}
					onOpenChange={setShowTopUp}
					organizationId={selectedOrganization?.id ?? chatOrg?.id}
				/>
			)}
			<AuthDialog open={showAuthDialog} returnUrl={returnUrl} />
			<Dialog
				open={pendingStudio !== null}
				onOpenChange={(open) => {
					if (!open) {
						setPendingStudio(null);
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Open {pendingStudio?.studio.name}?</DialogTitle>
						<DialogDescription>
							{pendingStudio?.modelName} is {pendingStudio?.studio.kind} and
							cannot be used in chat. Would you like to open it in{" "}
							{pendingStudio?.studio.name}?
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" onClick={() => setPendingStudio(null)}>
							Cancel
						</Button>
						<Button
							onClick={() => {
								if (pendingStudio) {
									// Keep the chat's billing context in the studio.
									const url = new URL(
										pendingStudio.studio.href,
										window.location.origin,
									);
									if (selectedOrganization) {
										url.searchParams.set("orgId", selectedOrganization.id);
									}
									if (selectedProject) {
										url.searchParams.set(
											"orgId",
											selectedProject.organizationId,
										);
										url.searchParams.set("projectId", selectedProject.id);
									}
									router.push(`${url.pathname}${url.search}`);
								}
								setPendingStudio(null);
							}}
						>
							Open {pendingStudio?.studio.name}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</SidebarProvider>
	);
}
interface ExtraChatPanelProps {
	userId: string | undefined;
	organizationRole?: string;
	/** The project the primary chat bills, named on every request. */
	billingProjectId?: string;
	panelIndex: number;
	models: ApiModel[];
	providers: ApiProvider[];
	availableModels: ComboboxModel[];
	initialModel: string;
	heroSuggestions?: HeroSuggestions;
	turns: ReturnType<typeof useLoungeTurns>;
	syncInput: boolean;
	syncedText: string;
	setSyncedText: (value: string) => void;
	onRegisterExternalSubmit: (submit: PanelSubmit) => () => void;
	panelId: number;
	text: string;
	setPanelDraft: (panelId: number, text: string) => void;
	onBlockedUpload: () => void;
	onRegisterStop: (panelId: number, stop: () => void) => () => void;
	onModelChange?: (model: string) => void;
	/** Offers the studio for a model the chat cannot serve; true if offered. */
	offerStudio?: (modelId: string) => boolean;
	speechKey: string;
	resetToken: number;
	primaryChatId: string | null;
	primaryChatIdRef: React.RefObject<string | null>;
	verifyPanelRetry: (id: string) => Promise<boolean>;
	onForkChat: (id: string, draft: string) => Promise<void>;
	isForkingChat: boolean;
	initialChatId?: string | null;
	isParentLoading?: boolean;
	onSyncedSubmitFromPanel?: (content: string) => Promise<void>;
	syncedActiveSkills?: Skill[];
	setSyncedActiveSkills?: (skills: Skill[]) => void;
	onComparisonChatCreated?: (chatId: string, parentChatId: string) => void;
}

function ExtraChatPanel({
	turns,
	userId,
	organizationRole,
	billingProjectId,
	panelIndex,
	heroSuggestions,
	models,
	providers,
	availableModels,
	initialModel,
	syncInput,
	syncedText,
	setSyncedText,
	onRegisterExternalSubmit,
	panelId,
	text,
	setPanelDraft,
	onBlockedUpload,
	onRegisterStop,
	onModelChange,
	offerStudio,
	speechKey,
	resetToken,
	primaryChatId,
	primaryChatIdRef,
	verifyPanelRetry,
	onForkChat,
	isForkingChat,
	initialChatId = null,
	onComparisonChatCreated,
	isParentLoading = false,
	onSyncedSubmitFromPanel,
	syncedActiveSkills,
	setSyncedActiveSkills,
}: ExtraChatPanelProps) {
	const restoredChatId = useRef(initialChatId).current;
	const [selectedModel, setSelectedModel] = useState(initialModel);
	const handleModelChange = useCallback(
		(model: string) => {
			const modelId = (
				model.includes("/") ? (model.split("/")[1] ?? model) : model
			).split(":")[0];
			if (offerStudio?.(modelId)) {
				return;
			}
			setSelectedModel(model);
			onModelChange?.(model);
		},
		[onModelChange, offerStudio],
	);
	const [comparisonChatId, setComparisonChatId] = useState<string | null>(
		initialChatId,
	);
	const comparisonChatIdRef = useRef<string | null>(initialChatId);
	const loadedComparisonChatIdRef = useRef<string | null>(null);
	const [reasoningEffort, setReasoningEffort] = useState<
		"" | ReasoningEffortOption
	>("");
	const [imageAspectRatio, setImageAspectRatio] = useState<
		| "auto"
		| "1:1"
		| "9:16"
		| "16:9"
		| "3:4"
		| "4:3"
		| "3:2"
		| "2:3"
		| "5:4"
		| "4:5"
		| "21:9"
		| "1:4"
		| "4:1"
		| "1:8"
		| "8:1"
	>("auto");
	const [imageSize, setImageSize] = useState<string>("1K");
	const [alibabaImageSize, setAlibabaImageSize] = useState<string>(() => {
		const config = getModelImageConfig(initialModel);
		return config.isGptImage ? config.defaultSize : "1024x1024";
	});
	const [imageQuality, setImageQuality] = useState<string>(() => {
		const config = getModelImageConfig(initialModel);
		return config.defaultQuality ?? "auto";
	});
	const [imageModeration, setImageModeration] = useState<string>(() => {
		const config = getModelImageConfig(initialModel);
		return config.defaultModeration ?? "auto";
	});
	const [imageCount, setImageCount] = useState<1 | 2 | 3 | 4>(1);
	const [webSearchEnabled, setWebSearchEnabled] = useState(false);
	const [activeSkills, setActiveSkills] = useState<Skill[]>([]);

	const createChat = useCreateChat({ silent: true });
	const addMessage = useAddMessage();
	const {
		data: comparisonChatData,
		isLoading: isComparisonChatLoading,
		isRefreshing: isComparisonChatRefreshing,
	} = useDataChat(comparisonChatId ?? "");
	const { mutateAsync: updateComparisonChatAsync } = useUpdateChat({
		silent: true,
	});
	const savePanelSettings = useMemo(
		() =>
			createChatSettingsPersister((id, body) =>
				updateComparisonChatAsync({ params: { path: { id } }, body }),
			),
		[updateComparisonChatAsync],
	);

	// Comparison chats reopen with their stored settings too.
	const persistPanelSettings = useCallback(
		(chatId: string) => {
			const storedChat =
				comparisonChatData?.chat?.id === chatId
					? comparisonChatData.chat
					: undefined;
			savePanelSettings(chatId, storedChat, {
				model: selectedModel,
				webSearch: webSearchEnabled,
			});
		},
		[
			comparisonChatData?.chat,
			selectedModel,
			webSearchEnabled,
			savePanelSettings,
		],
	);

	const pendingChat = useRef<Promise<string> | null>(null);
	const ensureComparisonChat = useCallback(
		async (content: string): Promise<string> => {
			if (comparisonChatIdRef.current) {
				return comparisonChatIdRef.current;
			}
			const parentId = primaryChatIdRef.current ?? primaryChatId;
			if (!parentId) {
				throw new Error(
					"Cannot create comparison chat before the primary chat exists",
				);
			}
			if (pendingChat.current) {
				return await pendingChat.current;
			}
			const creation = createChat
				.mutateAsync({
					body: {
						title: chatTitle(content),
						model: selectedModel,
						webSearch: webSearchEnabled,
						parentChatId: parentId,
					},
				})
				.then(({ chat }) => {
					setComparisonChatId(chat.id);
					comparisonChatIdRef.current = chat.id;
					onComparisonChatCreated?.(chat.id, parentId);
					return chat.id;
				});
			pendingChat.current = creation;
			try {
				return await creation;
			} finally {
				pendingChat.current = null;
			}
		},
		[
			createChat,
			selectedModel,
			webSearchEnabled,
			primaryChatId,
			primaryChatIdRef,
			onComparisonChatCreated,
		],
	);

	const refusalText = useRefusalText();
	const errorText = (failure: Error) => {
		const message = refusalText(getErrorMessage(failure));
		return organizationRole
			? organizationCreditErrorMessage(message, organizationRole)
			: message;
	};

	const {
		messages,
		setMessages,
		sendMessage,
		status,
		error: panelError,
		stop,
		regenerate,
		beginTurn,
		endTurn,
		isShown,
		trackReply,
		startSend,
		stopSession,
		resumeReply,
		resumed,
		retrySave,
		turnPending,
		interrupted,
	} = useLoungeChat({
		turns,
		syncInput,
		chatId: initialChatId,
		userId,
		onError: (e, shown) => {
			if (shown) {
				return;
			}
			toast.error(errorText(e));
		},
		onFinish: async ({ result, interrupted, reply, save }) => {
			const { message } = result;
			if (
				interrupted ||
				result.isError ||
				(result.isAbort && !hasAssistantOutput(message))
			) {
				return;
			}
			const chatId = reply?.chatId;
			if (!chatId) {
				return;
			}

			const bodyToSave = assistantReplyBody(result);

			await save(() =>
				addMessage.mutateAsync({
					params: { path: { id: chatId } },
					body: bodyToSave,
				}),
			);
		},
	});
	useEffect(
		() => onRegisterStop(panelId, stopSession),
		[onRegisterStop, panelId, stopSession],
	);
	const resumedRef = useRef(resumed);
	// A panel restored from history has nothing to send from until it loads.
	// It holds a turn until then, so synced prompts wait for it too.
	const isComparisonChatOpening =
		!!restoredChatId &&
		(isComparisonChatLoading || isComparisonChatRefreshing) &&
		messages.length === 0;
	useEffect(() => {
		if (!isComparisonChatOpening || !beginTurn("mirror")) {
			return;
		}
		return endTurn;
	}, [isComparisonChatOpening, beginTurn, endTurn]);
	// Who is signed in can load after the panel does: resume then.
	useEffect(() => {
		const chatId = comparisonChatIdRef.current;
		if (
			chatId &&
			resumeReply(chatId) &&
			loadedComparisonChatIdRef.current !== chatId
		) {
			resumedRef.current = true;
		}
	}, [resumeReply]);

	const selectedModelInfo = useMemo(
		() => getSelectedModelInfo(models, selectedModel),
		[models, selectedModel],
	);

	const speed = useResponseSpeed(
		selectedModel,
		selectedModelInfo,
		comparisonChatId,
	);
	const fast = speed?.fast;
	const supportsImages = hasCapability(selectedModelInfo, "vision");

	const supportsImageGen = !!selectedModelInfo?.def.output?.includes("image");

	const supportsAudio = useMemo(() => {
		let model = availableModels.find((m) => m.id === selectedModel);
		if (!model && !selectedModel.includes("/")) {
			model = availableModels.find((m) => m.id.endsWith(`/${selectedModel}`));
		}
		return !!model?.audio;
	}, [availableModels, selectedModel]);

	const supportsDocuments = hasCapability(selectedModelInfo, "document");

	const supportsReasoning = hasCapability(selectedModelInfo, "reasoning");

	const reasoningEfforts = useMemo(
		() => getSelectedReasoningEfforts(selectedModelInfo),
		[selectedModelInfo],
	);

	// Reset reasoning effort when switching to a model that doesn't support
	// it. The effective options mirror what the selector renders: the model's
	// declared efforts, or the generic fallback set when undeclared.
	useEffect(() => {
		if (!reasoningEffort) {
			return;
		}
		const effortOptions =
			reasoningEfforts ?? getFallbackReasoningEffortOptions(selectedModel);
		if (!supportsReasoning || !effortOptions.includes(reasoningEffort)) {
			setReasoningEffort("");
		}
	}, [supportsReasoning, reasoningEffort, reasoningEfforts, selectedModel]);

	const supportsWebSearch = hasCapability(selectedModelInfo, "webSearch");

	const {
		providerId: panelProviderId,
		modelId: panelModelId,
		region: panelSelectedRegion,
	} = parseModelSelectorValue(selectedModel);

	const panelAvailableRegions = panelProviderId
		? (models
				.find((m) => m.id === panelModelId)
				?.mappings.filter((m) => m.providerId === panelProviderId && m.region)
				.map((m) => m.region as string) ?? [])
		: [];

	const handlePanelRegionChange = (region: string) => {
		const newValue = region
			? `${panelProviderId}/${panelModelId}:${region}`
			: `${panelProviderId}/${panelModelId}`;
		handleModelChange(newValue);
	};

	useEffect(() => {
		const config = getModelImageConfig(selectedModel);
		if (config.usesPixelDimensions) {
			if (!config.availableSizes.includes(alibabaImageSize as never)) {
				setAlibabaImageSize(config.defaultSize);
			}
		} else if (!config.availableSizes.includes(imageSize as never)) {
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
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selectedModel]);

	const effectiveSkills =
		syncInput && syncedActiveSkills ? syncedActiveSkills : activeSkills;

	const buildRequestOptions = useCallback(
		(hasImageAttachments: boolean, options?: any) => {
			// Only use image gen when the model supports it AND user didn't attach images for vision
			const useImageGen =
				supportsImageGen && !(supportsImages && hasImageAttachments);

			const { isGptImage, usesPixelDimensions, svgOnly } =
				getModelImageConfig(selectedModel);

			// Always forward the user's quality choice (including "auto") so it
			// surfaces in the activity log; the gateway treats "auto" as a no-op
			// upstream. getModelImageConfig owns which models expose the control,
			// so it stays the single source of truth for both playground surfaces.
			const includeQuality =
				getModelImageConfig(selectedModel).supportsQuality && !!imageQuality;
			// "auto" is the upstream default, so only forward an explicit
			// relaxation to keep the request body minimal.
			const includeModeration =
				getModelImageConfig(selectedModel).supportsModeration &&
				!!imageModeration &&
				imageModeration !== "auto";

			// Always send n explicitly to prevent providers from defaulting to >1
			const imageConfig = useImageGen
				? usesPixelDimensions
					? {
							...(isGptImage
								? alibabaImageSize !== "auto" && {
										image_size: alibabaImageSize,
									}
								: (svgOnly || alibabaImageSize !== "1024x1024") && {
										image_size: alibabaImageSize,
									}),
							...(includeQuality && { image_quality: imageQuality }),
							...(includeModeration && { moderation: imageModeration }),
							n: svgOnly ? 1 : imageCount,
						}
					: {
							...(imageAspectRatio !== "auto" && {
								aspect_ratio: imageAspectRatio,
							}),
							...(imageSize !== "1K" && { image_size: imageSize }),
							...(includeQuality && { image_quality: imageQuality }),
							...(includeModeration && { moderation: imageModeration }),
							n: imageCount,
						}
				: undefined;

			const noFallback = shouldDisableFallback(selectedModel);

			return {
				...options,
				headers: {
					...(options?.headers ?? {}),
					...playgroundProjectHeaders(billingProjectId),
					...(noFallback ? { "x-no-fallback": "true" } : {}),
				},
				body: {
					...(options?.body ?? {}),
					model: selectedModel,
					...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
					...(fast && { service_tier: "priority" }),
					...(imageConfig ? { image_config: imageConfig } : {}),
					...(useImageGen ? { is_image_gen: true } : {}),
					...(webSearchEnabled && supportsWebSearch
						? { web_search: true }
						: {}),
					...(effectiveSkills.length > 0
						? {
								skill_instructions: effectiveSkills
									.filter((s) => s.enabled)
									.map((s) => s.instructions)
									.join("\n\n"),
							}
						: {}),
				},
			};
		},
		[
			reasoningEffort,
			fast,
			supportsImageGen,
			supportsImages,
			imageAspectRatio,
			imageSize,
			alibabaImageSize,
			imageQuality,
			imageModeration,
			imageCount,
			selectedModel,
			webSearchEnabled,
			supportsWebSearch,
			effectiveSkills,
			billingProjectId,
		],
	);

	const sendMessageWithHeaders = useCallback(
		(message: any, options?: any) => {
			const hasImageAttachments = message.parts?.some(
				(p: any) => p.type === "file" && p.mediaType?.startsWith("image/"),
			);
			return sendMessage(
				message,
				buildRequestOptions(!!hasImageAttachments, options),
			);
		},
		[sendMessage, buildRequestOptions],
	);

	// Same stable-identity pattern as the primary panel: read messages via a
	// ref so streamed tokens do not re-create the callback.
	const messagesRef = useRef(messages);
	useEffect(() => {
		messagesRef.current = messages;
	}, [messages]);

	const regenerateWithHeaders = useCallback(
		async (options?: any) => {
			if (!beginTurn()) {
				return;
			}
			const live = startSend();
			const panelChatId = comparisonChatIdRef.current;
			if (
				!panelChatId ||
				!(await verifyPanelRetry(panelChatId)) ||
				!live() ||
				!isShown() ||
				!comparisonFits() ||
				comparisonChatIdRef.current !== panelChatId
			) {
				endTurn();
				return;
			}
			const lastUserMessage = [...messagesRef.current]
				.reverse()
				.find((m) => m.role === "user");
			const hasImageAttachments = lastUserMessage?.parts?.some(
				(p: any) =>
					(p.type === "file" && p.mediaType?.startsWith("image/")) ||
					p.type === "image_url",
			);
			trackReply(
				comparisonChatIdRef.current,
				false,
				primaryChatIdRef.current ?? primaryChatId,
			);
			if (comparisonChatIdRef.current) {
				persistPanelSettings(comparisonChatIdRef.current);
			}
			return await regenerate(
				buildRequestOptions(!!hasImageAttachments, options),
			);
		},
		[
			beginTurn,
			endTurn,
			isShown,
			startSend,
			verifyPanelRetry,
			trackReply,
			primaryChatIdRef,
			primaryChatId,
			regenerate,
			buildRequestOptions,
			persistPanelSettings,
		],
	);

	const isOcrModel = selectedModelInfo?.def.output?.includes("ocr");
	const effectiveText = syncInput ? syncedText : text;
	const handleSetText = (value: string) => {
		if (syncInput) {
			setSyncedText(value);
		} else {
			setPanelDraft(panelId, value);
		}
	};

	const savePanelMessage = useCallback(
		async (
			content: string,
			source: "local" | "mirror",
			attachments: ReturnType<typeof storedAttachments> = {},
		) => {
			if (
				(!content && !Object.keys(attachments).length) ||
				!beginTurn(source)
			) {
				return undefined;
			}
			const live = startSend();
			const parentChatId = primaryChatIdRef.current ?? primaryChatId;
			try {
				const chatId = await ensureComparisonChat(content);
				if (live()) {
					trackReply(chatId, false, parentChatId);
				}
				const savedMessage = await addMessage.mutateAsync({
					params: { path: { id: chatId } },
					body: {
						role: "user",
						...(content ? { content } : {}),
						...attachments,
						metadata: { ocr: false },
					},
				});
				persistPanelSettings(chatId);
				// Stopped while saved: the prompt stays, but starts no reply.
				if (!live() || (source === "mirror" && !comparisonFits())) {
					endTurn();
					trackReply(null);
					return undefined;
				}
				return savedMessage.message;
			} catch (error) {
				endTurn();
				trackReply(null);
				throw error;
			}
		},
		[
			beginTurn,
			endTurn,
			trackReply,
			startSend,
			primaryChatIdRef,
			primaryChatId,
			ensureComparisonChat,
			addMessage,
			persistPanelSettings,
		],
	);

	const handlePanelUserMessage = useCallback(
		async (
			content: string,
			_requestType: "chat" | "ocr",
			images?: PromptImage[],
			audio?: PromptFile[],
			documents?: PromptFile[],
		) => {
			const attachments = storedAttachments(images, audio, documents);
			if (syncInput && onSyncedSubmitFromPanel) {
				if (Object.keys(attachments).length) {
					onBlockedUpload();
					toast.error(
						"Turn off Sync prompt input to send files from this pane.",
					);
					return undefined;
				}
				await onSyncedSubmitFromPanel(content);
				return undefined;
			}
			return await savePanelMessage(content.trim(), "local", attachments);
		},
		[syncInput, onSyncedSubmitFromPanel, savePanelMessage, onBlockedUpload],
	);

	// When the primary chat is reset (New Chat), clear this panel's messages,
	// input, and chatId so it starts fresh.
	const lastResetTokenRef = useRef(resetToken);
	useEffect(() => {
		if (resetToken === lastResetTokenRef.current) {
			return;
		}
		lastResetTokenRef.current = resetToken;
		setSyncedText("");
		setMessages([]);
		setComparisonChatId(null);
		comparisonChatIdRef.current = null;
		loadedComparisonChatIdRef.current = null;
	}, [resetToken, setSyncedText, setMessages]);

	// Load historical messages when restoring a comparison panel from history.
	// Skip for fresh chats (no initialChatId) — those get messages from streaming
	// and calling setMessages here would overwrite streamed messages that carry metadata.
	useEffect(() => {
		if (
			!restoredChatId ||
			!comparisonChatData?.messages ||
			!comparisonChatId ||
			loadedComparisonChatIdRef.current === comparisonChatId ||
			// A copy that a save has outdated is about to be replaced.
			isComparisonChatRefreshing
		) {
			return;
		}
		loadedComparisonChatIdRef.current = comparisonChatId;

		if (comparisonChatData.chat.model) {
			setSelectedModel(comparisonChatData.chat.model);
			onModelChange?.(comparisonChatData.chat.model);
		}
		setWebSearchEnabled(comparisonChatData.chat.webSearch);

		// A panel resumed mid-reply already shows its messages.
		if (resumedRef.current) {
			resumedRef.current = false;
			return;
		}

		const filteredMessages = comparisonChatData.messages.filter(
			(msg, index, arr) =>
				msg.role !== "assistant" || arr[index + 1]?.role !== "assistant",
		);
		setMessages(
			filteredMessages.map((msg) => {
				const parts: any[] = [];
				if (msg.content) {
					parts.push({ type: "text", text: msg.content });
				}
				parts.push(...restoreAttachments(msg));
				if ((msg as any).reasoning) {
					parts.push({ type: "reasoning", text: (msg as any).reasoning });
				}
				if ((msg as any).tools) {
					try {
						const parsedTools = JSON.parse((msg as any).tools);
						if (Array.isArray(parsedTools)) {
							parts.push(...parsedTools.map((t: any) => ({ ...t })));
						}
					} catch {
						// ignore malformed tools
					}
				}
				if ((msg as any).sources) {
					try {
						const parsedSources = JSON.parse((msg as any).sources);
						if (Array.isArray(parsedSources)) {
							parts.push(...parsedSources.map((s: any) => ({ ...s })));
						}
					} catch {
						// ignore malformed sources
					}
				}
				const metadata = parsePlaygroundMessageMetadata((msg as any).metadata);
				return {
					id: msg.id,
					role: msg.role,
					content: msg.content ?? "",
					parts,
					...(metadata ? { metadata } : {}),
				};
			}),
		);
	}, [
		restoredChatId,
		comparisonChatId,
		comparisonChatData,
		isComparisonChatRefreshing,
		setMessages,
		setSelectedModel,
		onModelChange,
	]);

	// Allow the parent to trigger a user message in this panel when
	// syncInput is enabled and the primary window is submitted.
	useEffect(() => {
		const submitFromPrimary = async (content: string) => {
			const trimmed = content.trim();
			const savedMessage = await savePanelMessage(trimmed, "mirror");
			if (!savedMessage) {
				return;
			}
			const parts: UIMessage["parts"] = [{ type: "text", text: trimmed }];

			await sendMessageWithHeaders(
				{
					id: savedMessage.id,
					role: "user",
					parts,
				},
				{
					body: {
						model: selectedModel,
					},
				},
			);
		};

		return onRegisterExternalSubmit(submitFromPrimary);
	}, [
		onRegisterExternalSubmit,
		sendMessageWithHeaders,
		selectedModel,
		savePanelMessage,
	]);

	return (
		<div className="flex flex-col h-full min-h-0 rounded-lg border bg-background">
			<div className="shrink-0 border-b bg-muted/40 px-3 py-2 flex items-center justify-between gap-2">
				<span className="text-xs font-medium text-muted-foreground">
					Model {panelIndex}
				</span>
				<div className="w-full min-w-0 max-w-xs">
					<ModelSelector
						models={models}
						providers={providers}
						value={selectedModel}
						onValueChange={handleModelChange}
						placeholder="Select a model..."
					/>
				</div>
			</div>
			<div className="flex-1 min-h-0">
				<ChatUI
					speechKey={speechKey}
					models={models}
					savedMessages={comparisonChatData?.messages}
					heroSuggestions={heroSuggestions}
					messages={messages}
					supportsImages={supportsImages}
					supportsAudio={supportsAudio}
					supportsDocuments={supportsDocuments}
					supportsImageGen={supportsImageGen}
					sendMessage={sendMessageWithHeaders}
					selectedModel={selectedModel}
					text={effectiveText}
					setText={handleSetText}
					status={status}
					stop={stop}
					regenerate={isOcrModel ? undefined : regenerateWithHeaders}
					speed={speed}
					reasoningEffort={reasoningEffort}
					setReasoningEffort={setReasoningEffort}
					supportsReasoning={supportsReasoning}
					reasoningEfforts={reasoningEfforts}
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
					supportsWebSearch={supportsWebSearch}
					webSearchEnabled={webSearchEnabled}
					setWebSearchEnabled={setWebSearchEnabled}
					availableRegions={panelAvailableRegions}
					selectedRegion={panelSelectedRegion}
					onRegionChange={handlePanelRegionChange}
					onUserMessage={handlePanelUserMessage}
					forkChat={
						comparisonChatId
							? () => onForkChat(comparisonChatId, effectiveText)
							: undefined
					}
					error={panelError ? errorText(panelError) : null}
					isForkingChat={isForkingChat}
					isLoading={
						isForkingChat ||
						(isParentLoading && messages.length === 0) ||
						isComparisonChatOpening
					}
					turnPending={turnPending}
					retrySave={retrySave}
					interrupted={interrupted}
					activeSkills={
						syncInput && syncedActiveSkills ? syncedActiveSkills : activeSkills
					}
					onSelectSkill={(skill) => {
						if (syncInput && setSyncedActiveSkills && syncedActiveSkills) {
							if (!syncedActiveSkills.some((s) => s.id === skill.id)) {
								setSyncedActiveSkills([...syncedActiveSkills, skill]);
							}
						} else {
							setActiveSkills((prev) =>
								prev.some((s) => s.id === skill.id) ? prev : [...prev, skill],
							);
						}
					}}
					onRemoveSkill={(id) => {
						if (syncInput && setSyncedActiveSkills && syncedActiveSkills) {
							setSyncedActiveSkills(
								syncedActiveSkills.filter((s) => s.id !== id),
							);
						} else {
							setActiveSkills((prev) => prev.filter((s) => s.id !== id));
						}
					}}
				/>
			</div>
		</div>
	);
}
