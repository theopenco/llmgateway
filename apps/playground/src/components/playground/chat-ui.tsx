"use client";

import { useVirtualizer } from "@tanstack/react-virtual";
import {
	isToolUIPart,
	getToolName,
	type UIMessage,
	type ChatRequestOptions,
	type ChatStatus,
	type ToolUIPart,
	type DynamicToolUIPart,
} from "ai";
import {
	RefreshCcw,
	Copy,
	Brain,
	GlobeIcon,
	AlertTriangle,
	FileText,
	Info,
	GitFork,
	Loader2,
	ExternalLinkIcon,
	MapPin,
	PlusIcon,
	ScrollTextIcon,
	TrendingDown,
	Undo2,
	XIcon,
	Zap,
	Download,
	Flag,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useRouter } from "next/navigation";
import {
	useRef,
	useState,
	useEffect,
	useCallback,
	memo,
	useMemo,
	Suspense,
} from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";

import { Actions, Action } from "@/components/ai-elements/actions";
import {
	ConversationScrollButton,
	VirtualScrollContext,
} from "@/components/ai-elements/conversation";
import { Image } from "@/components/ai-elements/image";
import {
	Reasoning,
	ReasoningContent,
	ReasoningTrigger,
	Response,
	preloadResponse,
} from "@/components/ai-elements/lazy-response";
import { Loader } from "@/components/ai-elements/loader";
import { Message, MessageContent } from "@/components/ai-elements/message";
import {
	PromptInput,
	PromptInputActionAddAttachments,
	PromptInputActionMenu,
	PromptInputActionMenuContent,
	PromptInputActionMenuTrigger,
	PromptInputAttachment,
	PromptInputAttachments,
	PromptInputBody,
	PromptInputButton,
	PromptInputSpeechButton,
	PromptInputSubmit,
	PromptInputTextarea,
	PromptInputToolbar,
	PromptInputTools,
	usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import {
	Source,
	Sources,
	SourcesContent,
	SourcesTrigger,
} from "@/components/ai-elements/sources";
import {
	Tool,
	ToolContent,
	ToolHeader,
	ToolInput,
	ToolOutput,
} from "@/components/ai-elements/tool";
import { AspectRatioIcon } from "@/components/playground/aspect-ratio-icon";
import { CreateSkillDialog } from "@/components/playground/create-skill-dialog";
import { Button } from "@/components/ui/button";
import { ImageZoom } from "@/components/ui/image-zoom";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useOrganization } from "@/hooks/useOrganization";
import { useSkills, type Skill } from "@/hooks/useSkills";
import { useAppConfig } from "@/lib/config";
import { downloadText } from "@/lib/download-text";
import {
	getRandomHeroSuggestionGroups,
	type HeroSuggestionGroup,
	type HeroSuggestions,
} from "@/lib/hero-suggestions";
import {
	getModelImageConfig,
	GPT_IMAGE_SIZES,
	isSvgMediaType,
} from "@/lib/image-gen";
import { parseImagePartToDataUrl } from "@/lib/image-utils";
import {
	parsePlaygroundMessageMetadata,
	type PlaygroundMessageMetadata,
	isRecord,
} from "@/lib/message-metadata";
import { getFallbackReasoningEffortOptions } from "@/lib/model-utils";
import { parseStoredImages } from "@/lib/stored-parts";
import { cn } from "@/lib/utils";

import { LOUNGE_STREAM_INTERRUPTED_MESSAGE } from "@llmgateway/shared/lounge-stream";
import { formatNumber } from "@llmgateway/shared/number-format";

import type { ReasoningEffortOption, ApiModel } from "@/lib/fetch-models";
import type { RetrySave } from "@/lib/lounge-replies";
import type { PropsWithChildren } from "react";

const REASONING_EFFORT_LABELS: Record<ReasoningEffortOption, string> = {
	none: "None",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "X-High",
	max: "Max",
};

function getCaretCoordinates(
	textarea: HTMLTextAreaElement,
	position: number,
): { top: number; left: number; height: number } {
	const div = document.createElement("div");
	const style = window.getComputedStyle(textarea);
	for (const prop of [
		"font-family",
		"font-size",
		"font-weight",
		"font-style",
		"letter-spacing",
		"line-height",
		"padding-top",
		"padding-right",
		"padding-bottom",
		"padding-left",
		"border-top-width",
		"border-right-width",
		"border-bottom-width",
		"border-left-width",
		"box-sizing",
		"word-spacing",
	]) {
		div.style.setProperty(prop, style.getPropertyValue(prop));
	}
	div.style.position = "absolute";
	div.style.top = "0";
	div.style.left = "0";
	div.style.visibility = "hidden";
	div.style.whiteSpace = "pre-wrap";
	div.style.wordBreak = "break-word";
	div.style.width = `${textarea.offsetWidth}px`;
	div.style.height = "auto";
	div.appendChild(document.createTextNode(textarea.value.slice(0, position)));
	const span = document.createElement("span");
	span.textContent = "​";
	div.appendChild(span);
	div.appendChild(document.createTextNode(textarea.value.slice(position)));
	document.body.appendChild(div);
	const result = {
		top: span.offsetTop,
		left: span.offsetLeft,
		height: span.offsetHeight,
	};
	document.body.removeChild(div);
	return result;
}

type ToolApprovalHandler = (id: string, approved: boolean) => Promise<void>;

export type OcrDocument =
	| { type: "document_url"; document_url: string; document_name?: string }
	| { type: "image_url"; image_url: string };

interface ChatUIProps {
	onToolApproval?: ToolApprovalHandler;
	messages: UIMessage[];
	models?: ApiModel[];
	savedMessages?: SavedMessage[];
	supportsImages: boolean;
	supportsAudio: boolean;
	supportsDocuments: boolean;
	supportsImageGen: boolean;
	sendMessage: (
		message: UIMessage,
		options?: ChatRequestOptions,
	) => Promise<void>;
	selectedModel: string;
	text: string;
	setText: (text: string) => void;
	status: ChatStatus;
	stop: () => void;
	regenerate?: () => void;
	speed?: { fast: boolean; setFast: (enabled: boolean) => void };
	reasoningEffort: "" | ReasoningEffortOption;
	setReasoningEffort: (value: "" | ReasoningEffortOption) => void;
	supportsReasoning: boolean;
	/**
	 * Exact reasoning_effort values the selected model supports (from the model
	 * catalog). Null/undefined when the model doesn't declare them, in which
	 * case a generic default set is shown.
	 */
	reasoningEfforts?: ReasoningEffortOption[] | null;
	imageAspectRatio:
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
		| "8:1";
	setImageAspectRatio: (
		value:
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
			| "8:1",
	) => void;
	imageSize: string;
	setImageSize: (value: string) => void;
	alibabaImageSize: string;
	setAlibabaImageSize: (value: string) => void;
	imageQuality: string;
	setImageQuality: (value: string) => void;
	imageModeration: string;
	setImageModeration: (value: string) => void;
	imageCount: 1 | 2 | 3 | 4;
	setImageCount: (value: 1 | 2 | 3 | 4) => void;
	supportsWebSearch: boolean;
	webSearchEnabled: boolean;
	setWebSearchEnabled: (value: boolean) => void;
	availableRegions?: string[];
	selectedRegion?: string;
	onRegionChange?: (region: string) => void;
	onUserMessage?: (
		content: string,
		requestType: "chat" | "ocr",
		images?: Array<{
			type: "image_url";
			image_url: {
				url: string;
			};
		}>,
		audio?: Array<{
			type: "audio";
			url: string;
			mediaType: string;
			name?: string;
		}>,
		documents?: Array<{
			type: "file";
			url: string;
			mediaType: string;
			name?: string;
		}>,
	) => Promise<{ id: string } | undefined>;
	onEditUserMessage?: (message: UIMessage, content: string) => Promise<boolean>;
	isOcr?: boolean;
	onOcrMessage?: (
		document: OcrDocument,
		userMessage: { id: string; parts: UIMessage["parts"] },
	) => Promise<void>;
	/** Set while the last OCR request can be sent again. */
	onOcrRetry?: () => void;
	ocrPending?: boolean;
	isLoading?: boolean;
	onRetryLoad?: () => void;
	turnPending: boolean;
	retrySave?: RetrySave;
	error?: string | null;
	interrupted?: boolean;
	finishReason?: string | null;
	floatingInput?: boolean;
	speechKey: string;
	isTemporaryChat?: boolean;
	forkChat?: () => void | Promise<void>;
	isForkingChat?: boolean;
	activeSkills?: Skill[];
	onSelectSkill?: (skill: Skill) => void;
	onRemoveSkill?: (skillId: string) => void;
	heroSuggestions?: HeroSuggestions;
}

// js-combine-iterations: Extract message parts in a single pass instead of multiple filter() calls
interface ExtractedParts {
	textParts: string[];
	imageParts: any[];
	audioParts: any[];
	documentParts: any[];
	toolParts: (ToolUIPart | DynamicToolUIPart)[];
	reasoningContent: string;
	sourceParts: any[];
}

function isDocumentMediaType(mediaType: string | null | undefined): boolean {
	// A "document" is anything that isn't an image or audio. We forward the
	// MIME to the gateway verbatim and let the provider reject it if it's not
	// supported — `UnsupportedDocumentFormatError` surfaces those rejections
	// as a clean 400 with the actual MIME the provider refused.
	if (!mediaType) {
		return true;
	}
	if (mediaType.startsWith("image/") || mediaType.startsWith("audio/")) {
		return false;
	}
	return true;
}

function getDocumentMediaType(mediaType: string | null | undefined): string {
	return mediaType && isDocumentMediaType(mediaType)
		? mediaType
		: "application/octet-stream";
}

function extractMessageParts(parts: any[]): ExtractedParts {
	const textParts: string[] = [];
	const imageParts: any[] = [];
	const audioParts: any[] = [];
	const documentParts: any[] = [];
	const toolParts: (ToolUIPart | DynamicToolUIPart)[] = [];
	const reasoningParts: string[] = [];
	const sourceParts: any[] = [];

	for (const p of parts) {
		if (p.type === "text") {
			textParts.push(p.text);
		} else if (p.type === "reasoning") {
			reasoningParts.push(p.text);
		} else if (isToolUIPart(p)) {
			toolParts.push(p);
		} else if (p.type === "source-url") {
			sourceParts.push(p);
		} else if (
			(p.type === "image_url" && p.image_url?.url) ||
			(p.type === "file" && p.mediaType?.startsWith("image/"))
		) {
			imageParts.push(p);
		} else if (p.type === "file" && p.mediaType?.startsWith("audio/")) {
			audioParts.push(p);
		} else if (p.type === "file" && isDocumentMediaType(p.mediaType)) {
			documentParts.push(p);
		}
	}

	return {
		textParts,
		imageParts,
		audioParts,
		documentParts,
		toolParts,
		reasoningContent: reasoningParts.join(""),
		sourceParts,
	};
}

function getFinishReasonLabel(reason: string): string {
	switch (reason) {
		case "stopped":
			return "Stopped";
		case "interrupted":
			return LOUNGE_STREAM_INTERRUPTED_MESSAGE;
		case "length":
			return "Response reached the maximum token limit";
		case "content-filter":
		case "content_filter":
			return "Response was filtered by content policy";
		default:
			return `Generation stopped: ${reason}`;
	}
}

const smallCostFormat = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 6,
	maximumFractionDigits: 6,
});
const costFormat = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 4,
});

function formatTokenCount(value?: number): string {
	return value === undefined ? "-" : formatNumber(value);
}

function formatCost(value?: number): string {
	if (value === undefined) {
		return "-";
	}
	if (value > 0 && value < 0.000001) {
		return "<$0.000001";
	}
	return (value < 0.01 ? smallCostFormat : costFormat).format(value);
}

function getMessageImageGridClass(imageCount: number, alignEnd = false) {
	return cn(
		"mt-3 gap-3",
		imageCount === 1
			? "grid grid-cols-1"
			: cn(
					"flex max-w-full flex-row flex-wrap",
					alignEnd ? "justify-end" : "justify-start",
				),
		alignEnd && imageCount === 1 && "justify-items-end",
	);
}

function getUserMessageWidthClass(imageCount: number, isEditing?: boolean) {
	if (isEditing) {
		return "w-full max-w-full";
	}

	return imageCount > 1 ? "w-fit max-w-[80%] min-w-64" : "w-fit max-w-[80%]";
}

function getMessageImageClass(
	imageCount: number,
	singleImageClassName: string,
) {
	return cn(
		"border rounded-lg object-cover",
		imageCount === 1
			? singleImageClassName
			: "size-24 aspect-square sm:size-28",
	);
}

function MessageMetadataPopover({
	metadata,
	modelName,
}: {
	modelName?: string;
	metadata: PlaygroundMessageMetadata;
}) {
	const { organization, isLoading, isError } = useOrganization();
	const config = useAppConfig();
	const isChatPlanLog =
		organization?.kind === "chat" &&
		organization.id === metadata.organizationId;
	const [open, setOpen] = useState(false);
	const discount = metadata.discount;
	const logId = metadata.logId;
	const organizationId = metadata.organizationId;
	const projectId = metadata.projectId;
	const usage = metadata.usage;
	const rows = [
		["Total cost", formatCost(usage?.totalCost)],
		["Input tokens", formatTokenCount(usage?.inputTokens)],
		["Cached input tokens", formatTokenCount(usage?.cachedInputTokens)],
		["Output tokens", formatTokenCount(usage?.outputTokens)],
		["Used model", metadata.usedModel ?? "-"],
		...(metadata.firstTextMs !== undefined
			? [["First text", `${formatNumber(metadata.firstTextMs)} ms`]]
			: []),
		...(metadata.durationMs !== undefined
			? [["Generation time", `${formatNumber(metadata.durationMs)} ms`]]
			: []),
	] as const;
	// Which model answered and what it cost, readable without opening the
	// popover.
	const summary = [
		modelName ?? metadata.usedModel?.split("/").pop(),
		usage?.totalCost === undefined ? undefined : formatCost(usage.totalCost),
	]
		.filter(Boolean)
		.join(" · ");

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Tooltip>
				<TooltipTrigger asChild>
					<PopoverTrigger asChild>
						<Button
							aria-label={
								summary
									? `Show response metadata: ${summary}`
									: "Show response metadata"
							}
							className="relative min-h-9 h-auto min-w-9 max-w-full gap-1.5 p-1.5 text-muted-foreground hover:text-foreground"
							size="sm"
							type="button"
							variant="ghost"
						>
							<Info aria-hidden className="size-3" />
							{summary ? (
								<span className="max-w-72 whitespace-normal text-left text-xs font-normal break-words">
									{summary}
								</span>
							) : null}
						</Button>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent>
					<p>Response metadata</p>
				</TooltipContent>
			</Tooltip>
			<PopoverContent align="start" className="w-80 p-3">
				<div className="space-y-2 text-xs">
					<p className="font-medium">Response metadata</p>
					<div className="space-y-1.5">
						{rows.map(([label, value]) => (
							<div
								className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-3"
								key={label}
							>
								<span className="text-muted-foreground">{label}</span>
								<span className="break-words text-right font-mono">
									{value}
								</span>
							</div>
						))}
						{discount !== null && discount !== undefined && discount > 0 && (
							<div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-3">
								<span className="text-muted-foreground">Discount</span>
								<span className="flex items-center justify-end gap-1 font-mono text-emerald-500">
									<TrendingDown className="h-3 w-3" />
									{(discount * 100).toFixed(0)}% off
								</span>
							</div>
						)}
						{logId && organizationId && projectId && (
							<div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-3">
								<span className="text-muted-foreground">Activity log</span>
								<span className="flex items-center justify-end">
									{isChatPlanLog || isLoading || isError ? (
										<Tooltip>
											<TooltipTrigger asChild>
												<span tabIndex={0}>
													<Button
														type="button"
														variant="ghost"
														size="icon"
														className="size-6"
														disabled
														aria-label="Activity log unavailable"
													>
														<ExternalLinkIcon className="size-3" />
													</Button>
												</span>
											</TooltipTrigger>
											<TooltipContent>
												<p>
													{isLoading
														? "Checking log access…"
														: isError
															? "Unable to check log access. Reload and try again."
															: "Log details are unavailable on the Chat plan. Switch to a pay-as-you-go organization for future logs."}
												</p>
											</TooltipContent>
										</Tooltip>
									) : (
										<a
											href={`${config.uiUrl}/dashboard/${organizationId}/${projectId}/activity/${logId}`}
											aria-label="View activity log"
											target="_blank"
											rel="noopener noreferrer"
											className="text-muted-foreground hover:text-foreground"
										>
											<ExternalLinkIcon className="h-3 w-3" />
										</a>
									)}
								</span>
							</div>
						)}
					</div>
				</div>
			</PopoverContent>
		</Popover>
	);
}

function MessageTool({
	state,
	children,
}: PropsWithChildren<{ state: ToolUIPart["state"] }>) {
	const [open, setOpen] = useState(state === "approval-requested");
	useEffect(() => {
		setOpen(state === "approval-requested");
	}, [state]);
	return (
		<Tool open={open} onOpenChange={setOpen}>
			{children}
		</Tool>
	);
}

// rerender-memo: Memoize message component to prevent re-renders when only streaming status changes
const AssistantMessage = memo(
	({
		message,
		modelNames,
		previous,
		isLastMessage,
		status,
		regenerate,
		busy,
		finishReason,
		error,
		forkChat,
		isForkingChat,
		onToolApproval,
		isPublic,
	}: {
		message: UIMessage;
		modelNames?: Map<string, string>;
		previous?: SavedMessage[];
		isLastMessage: boolean;
		status: string;
		regenerate?: () => void;
		busy?: boolean;
		finishReason?: string | null;
		error?: string | null;
		forkChat?: () => void | Promise<void>;
		isForkingChat?: boolean;
		onToolApproval?: ToolApprovalHandler;
		isPublic?: boolean;
	}) => {
		// useMemo for extracted parts to avoid recomputation
		const { textParts, imageParts, toolParts, reasoningContent, sourceParts } =
			useMemo(() => {
				return extractMessageParts(message.parts);
			}, [message.parts]);
		const metadata = useMemo(
			() => parsePlaygroundMessageMetadata(message.metadata),
			[message.metadata],
		);
		const textContent = textParts.join("\n\n");

		return (
			<div className="message-item">
				{reasoningContent ? (
					<Reasoning
						className="w-full"
						defaultOpen={
							status === "streaming" && isLastMessage && textContent === ""
						}
						isStreaming={
							status === "streaming" && isLastMessage && textContent === ""
						}
					>
						<ReasoningTrigger />
						<ReasoningContent isPublic={isPublic}>
							{reasoningContent}
						</ReasoningContent>
					</Reasoning>
				) : null}

				{toolParts.map((tool) => (
					<MessageTool key={tool.toolCallId} state={tool.state}>
						<ToolHeader
							title={getToolName(tool)
								.replaceAll("__", " · ")
								.replaceAll("_", " ")}
							type={tool.type as `tool-${string}`}
							state={tool.state}
						/>
						<ToolContent>
							<ToolInput input={tool.input} />
							{tool.state === "approval-requested" &&
								tool.approval &&
								onToolApproval &&
								isLastMessage && (
									<div className="flex gap-2 px-4 pb-4">
										<Button
											size="sm"
											disabled={busy || status !== "ready"}
											onClick={() =>
												void onToolApproval(tool.approval.id, true)
											}
										>
											Allow once
										</Button>
										<Button
											size="sm"
											variant="outline"
											disabled={busy || status !== "ready"}
											onClick={() =>
												void onToolApproval(tool.approval.id, false)
											}
										>
											Deny
										</Button>
									</div>
								)}
							<ToolOutput
								errorText={"errorText" in tool ? tool.errorText : undefined}
								output={"output" in tool ? tool.output : undefined}
							/>
						</ToolContent>
					</MessageTool>
				))}

				{textContent ? (
					<Response
						isStreaming={status === "streaming" && isLastMessage}
						isPublic={isPublic}
					>
						{textContent}
					</Response>
				) : null}

				{imageParts.length > 0 ? (
					<ReplyImages imageParts={imageParts} />
				) : isLastMessage && status === "streaming" ? (
					<div className="mt-3">
						<Loader />
					</div>
				) : null}

				{sourceParts.length > 0 ? (
					<Sources>
						<SourcesTrigger count={sourceParts.length} />
						<SourcesContent>
							{sourceParts.map((part, i) => (
								<Source
									key={`${message.id}-source-${i}`}
									href={part.url}
									title={part.title ?? part.url}
								/>
							))}
						</SourcesContent>
					</Sources>
				) : null}

				{metadata?.connectorsUnavailable && (
					<p className="mt-2 text-xs text-muted-foreground">
						Answered without connectors. Check Connectors before asking about
						data from your apps.
					</p>
				)}
				{metadata?.stopped && !finishReason && (
					<p className="text-xs text-muted-foreground">Stopped</p>
				)}
				{isLastMessage && (error || finishReason) && (
					<div
						role="alert"
						className="mt-2 flex items-center gap-2 rounded-md border border-yellow-200 bg-yellow-50 px-3 py-2 text-xs text-yellow-800 dark:border-yellow-800 dark:bg-yellow-950 dark:text-yellow-200"
					>
						<AlertTriangle className="size-3.5 shrink-0" />
						<span>
							{error || (finishReason && getFinishReasonLabel(finishReason))}
						</span>
					</div>
				)}

				{previous && (
					<details className="mt-2 text-sm">
						<summary className="cursor-pointer text-muted-foreground">
							Previous replies ({previous.length})
						</summary>
						{previous.map((reply) => (
							<PreviousReply key={reply.id} reply={reply} />
						))}
					</details>
				)}
				{(metadata ||
					textContent ||
					imageParts.length > 0 ||
					isLastMessage) && (
					<Actions className="mt-2 flex-wrap">
						{metadata ? (
							<MessageMetadataPopover
								metadata={metadata}
								modelName={modelNames?.get(
									metadata.usedModel?.split("/").pop()?.split(":")[0] ?? "",
								)}
							/>
						) : null}
						{status !== "streaming" ? (
							<>
								{regenerate && isLastMessage ? (
									<Action
										disabled={busy}
										onClick={() => regenerate()}
										label="Retry"
										tooltip="Regenerate response"
									>
										<RefreshCcw className="size-3" />
									</Action>
								) : null}
								{forkChat ? (
									<Action
										disabled={isForkingChat}
										onClick={() => {
											void forkChat();
										}}
										label="Fork chat"
										tooltip="Fork chat"
									>
										{isForkingChat ? (
											<Loader2 className="size-3 animate-spin" />
										) : (
											<GitFork className="size-3" />
										)}
									</Action>
								) : null}
								{textContent && (
									<>
										<Action
											onClick={() => void copyText(textContent)}
											label="Copy answer"
											tooltip="Copy answer"
										>
											<Copy className="size-3" />
										</Action>
										<Action
											label="Download answer"
											tooltip="Download Markdown"
											onClick={() =>
												downloadText(textContent, "answer.md", "text/markdown")
											}
										>
											<Download className="size-3" />
										</Action>
									</>
								)}
							</>
						) : null}
						{status !== "streaming" && <ReportReply messageId={message.id} />}
					</Actions>
				)}
			</div>
		);
	},
);

// rerender-memo: Memoize user message component
const UserMessage = memo(
	({
		message,
		isLastMessage: _isLastMessage,
		status: _status,
		canEdit,
		isEditing,
		onEditStart,
		onEditCancel,
		onEditConfirm,
		isOcr,
	}: {
		message: UIMessage;
		isLastMessage: boolean;
		status: string;
		canEdit?: boolean;
		isEditing?: boolean;
		onEditStart?: () => void;
		onEditCancel?: () => void;
		onEditConfirm?: (content: string) => Promise<void>;
		isOcr?: boolean;
	}) => {
		const { textParts, imageParts, audioParts, documentParts } = useMemo(
			() => extractMessageParts(message.parts),
			[message.parts],
		);
		const initialText = textParts.join("\n");
		const [editText, setEditText] = useState(initialText);
		const [isSaving, setIsSaving] = useState(false);

		useEffect(() => {
			if (isEditing) {
				setEditText(initialText);
			}
		}, [initialText, isEditing]);

		const handleEditConfirm = async () => {
			if (!canEdit || !onEditConfirm || isSaving) {
				return;
			}
			if (!editText.trim() && imageParts.length === 0) {
				return;
			}
			setIsSaving(true);
			try {
				await onEditConfirm(editText);
			} finally {
				setIsSaving(false);
			}
		};

		return (
			<Message from={message.role} className="message-item group/user-message">
				<div
					className={cn(
						"flex flex-col items-end",
						getUserMessageWidthClass(imageParts.length, isEditing),
					)}
				>
					<MessageContent
						className={cn("!max-w-full", isEditing && "w-full px-5 py-4")}
						variant="flat"
					>
						{isEditing ? (
							<div className="flex w-full min-w-0 flex-col gap-3">
								<Textarea
									aria-label="Edit message"
									value={editText}
									disabled={isSaving}
									onChange={(event) => setEditText(event.currentTarget.value)}
									className="min-h-24 w-full min-w-0 resize-y bg-background text-foreground"
									autoFocus
								/>
								<p className="text-xs text-muted-foreground">
									If there are later replies, Lounge saves the previous version
									as a separate chat before editing.
								</p>
								<div className="flex flex-wrap justify-end gap-2">
									<Button
										type="button"
										size="sm"
										variant="secondary"
										onClick={onEditCancel}
										disabled={isSaving}
										className="rounded-full"
									>
										Cancel
									</Button>
									<Button
										type="button"
										size="sm"
										onClick={() => void handleEditConfirm()}
										disabled={
											!canEdit ||
											isSaving ||
											(!editText.trim() && imageParts.length === 0)
										}
										className="rounded-full"
									>
										Send
									</Button>
								</div>
							</div>
						) : (
							<>
								{textParts.map((t, idx) => (
									// Keeps pasted code and line breaks as typed.
									<div key={idx} className="whitespace-pre-wrap break-words">
										{t.length > 1200 ? (
											<details>
												<summary className="cursor-pointer">
													{t.slice(0, 240)}… Show full message (
													{formatNumber(t.length)} characters)
												</summary>
												{t}
											</details>
										) : (
											t
										)}
									</div>
								))}
							</>
						)}
						{imageParts.length > 0 && (
							<div
								className={getMessageImageGridClass(imageParts.length, true)}
							>
								{imageParts.map((part: any, idx: number) => {
									const { base64Only, mediaType } =
										parseImagePartToDataUrl(part);
									if (!base64Only) {
										return null;
									}
									return (
										<ImageZoom key={idx}>
											<Image
												base64={base64Only}
												mediaType={mediaType}
												alt={part.name ?? "Uploaded image"}
												className={getMessageImageClass(
													imageParts.length,
													"h-[300px] aspect-auto",
												)}
											/>
										</ImageZoom>
									);
								})}
							</div>
						)}
						{audioParts.length > 0 && (
							<div className="mt-3 flex flex-col gap-2">
								{audioParts.map((part: any, idx: number) => (
									<audio
										key={idx}
										controls
										src={part.url}
										className="w-full max-w-md"
										aria-label={
											part.name ?? part.filename ?? "Audio attachment"
										}
									>
										<track kind="captions" />
									</audio>
								))}
							</div>
						)}
						{documentParts.length > 0 && (
							<div className="mt-3 flex flex-wrap gap-2">
								{documentParts.map((part: any, idx: number) => {
									const name = part.name ?? part.filename ?? "Document";
									const mediaType: string = part.mediaType ?? "";
									return (
										<a
											key={idx}
											href={part.url}
											download={name}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm hover:bg-muted transition-colors max-w-xs"
											title={`${name} (${mediaType || "document"})`}
										>
											<FileText className="size-4 shrink-0 opacity-70" />
											<span className="truncate">{name}</span>
										</a>
									);
								})}
							</div>
						)}
					</MessageContent>
					{!isEditing && !isOcr ? (
						<Actions className="mt-2 opacity-0 transition-opacity group-hover/user-message:opacity-100 focus-within:opacity-100">
							{canEdit ? (
								<Action
									onClick={onEditStart}
									label="Edit and retry"
									tooltip="Edit and retry from here"
								>
									<Undo2 className="size-3" />
								</Action>
							) : null}
							<Action
								onClick={() => void copyText(initialText)}
								label="Copy message"
								tooltip="Copy message"
							>
								<Copy className="size-3" />
							</Action>
						</Actions>
					) : null}
				</div>
			</Message>
		);
	},
);

const VirtualUserMessageItem = memo(
	({
		message,
		isLastMessage,
		status,
		canEdit,
		isEditing,
		setEditingMessageId,
		onEditUserMessage,
		isOcr,
	}: {
		message: UIMessage;
		isLastMessage: boolean;
		status: string;
		canEdit: boolean;
		// A boolean rather than the editing id: the id would re-render every
		// memoized row whenever any one row enters or leaves edit mode.
		isEditing: boolean;
		setEditingMessageId: (id: string | null) => void;
		onEditUserMessage?: (
			message: UIMessage,
			content: string,
		) => Promise<boolean>;
		isOcr?: boolean;
	}) => {
		const handleEditStart = useCallback(
			() => setEditingMessageId(message.id),
			[setEditingMessageId, message.id],
		);
		const handleEditCancel = useCallback(
			() => setEditingMessageId(null),
			[setEditingMessageId],
		);
		const handleEditConfirm = useCallback(
			async (content: string) => {
				if (canEdit && (await onEditUserMessage?.(message, content))) {
					setEditingMessageId(null);
				}
			},
			[canEdit, onEditUserMessage, setEditingMessageId, message],
		);

		return (
			<UserMessage
				message={message}
				isLastMessage={isLastMessage}
				status={status}
				canEdit={canEdit}
				isEditing={isEditing}
				onEditStart={handleEditStart}
				onEditCancel={handleEditCancel}
				onEditConfirm={handleEditConfirm}
				isOcr={isOcr}
			/>
		);
	},
);
VirtualUserMessageItem.displayName = "VirtualUserMessageItem";

const MESSAGE_ESTIMATE_SIZE = 74;
const LOADER_HEIGHT = 52;

// Streamdown wraps a markdown image in block markup even inside a paragraph
// or a link. The HTML parser repairs that nesting, so hydrating it fails.
function hasMarkdownImage(message: UIMessage) {
	return (
		message.role === "assistant" &&
		message.parts.some(
			(part) => part.type === "text" && part.text.includes("!["),
		)
	);
}

function ChatSubmit({
	busy,
	empty,
	pending,
}: {
	busy: boolean;
	empty: boolean;
	pending: boolean;
}) {
	const { files } = usePromptInputAttachments();
	return (
		<PromptInputSubmit
			status={pending ? "submitted" : "ready"}
			disabled={busy || (empty && !files.length)}
		/>
	);
}
async function copyText(text: string) {
	try {
		await navigator.clipboard.writeText(text);
		toast.success("Copied to clipboard");
	} catch {
		toast.error(
			"Clipboard access is unavailable. Select the text to copy it manually.",
			{
				action: {
					label: "Download",
					onClick: () => downloadText(text, "message.md", "text/markdown"),
				},
			},
		);
	}
}

function ReportReply({ messageId }: { messageId: string }) {
	const [note, setNote] = useState("");
	const body = ["Lounge reply: " + messageId, note.trim()].join("\n\n");
	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="size-9 p-1.5 text-muted-foreground"
					aria-label="Report reply"
					title="Report reply"
				>
					<Flag className="size-3" />
				</Button>
			</PopoverTrigger>
			<PopoverContent
				aria-label="Report reply"
				className="w-80 max-w-[calc(100vw-2rem)] space-y-3 text-sm"
			>
				<label className="block font-medium">
					What went wrong?
					<textarea
						className="mt-2 block w-full resize-y rounded-md border bg-background p-2 text-sm font-normal"
						rows={3}
						maxLength={500}
						placeholder="Describe the issue without personal details"
						value={note}
						onChange={(event) => setNote(event.target.value)}
					/>
				</label>
				<p className="text-xs text-muted-foreground">
					Only your note and the reply ID go into the draft. Review it in your
					email app before sending to contact@llmgateway.io.
				</p>
				<Button asChild size="sm">
					<a
						href={
							"mailto:contact@llmgateway.io?subject=Lounge%20reply%20feedback&body=" +
							encodeURIComponent(body)
						}
					>
						Open email draft
					</a>
				</Button>
			</PopoverContent>
		</Popover>
	);
}

interface SavedMessage {
	id: string;
	role: string;
	content: string | null;
	images?: string | null;
	documents?: string | null;
	reasoning?: string | null;
	metadata?: unknown;
}

function isChatPrompt(message: SavedMessage) {
	if (isRecord(message.metadata)) {
		if (typeof message.metadata.ocr === "boolean") {
			return !message.metadata.ocr;
		}
		if (message.metadata.revisedPrompt === true) {
			return true;
		}
	}
	return !!message.content?.trim() || !(message.images || message.documents);
}

function ReplyImages({
	imageParts,
}: {
	imageParts: { name?: string; type: string }[];
}) {
	return (
		<div className={getMessageImageGridClass(imageParts.length)}>
			{imageParts.map((part, idx) => {
				const { base64Only, mediaType } = parseImagePartToDataUrl(part);
				if (!base64Only) {
					return null;
				}
				return (
					<ImageZoom key={idx}>
						<Image
							base64={base64Only}
							mediaType={mediaType}
							alt={part.name ?? "Generated image"}
							className={getMessageImageClass(
								imageParts.length,
								// An icon's own size can be as small as 24px.
								isSvgMediaType(mediaType)
									? "h-[300px] p-4 object-contain"
									: "max-h-[400px] object-contain",
							)}
						/>
					</ImageZoom>
				);
			})}
		</div>
	);
}
function PreviousReply({ reply }: { reply: SavedMessage }) {
	const images = useMemo(() => {
		try {
			return reply.images ? parseStoredImages(reply.images) : [];
		} catch {
			return [];
		}
	}, [reply.images]);
	const cost = parsePlaygroundMessageMetadata(reply.metadata)?.usage?.totalCost;
	return (
		<div className="my-2 space-y-2 rounded-md border p-3 whitespace-pre-wrap break-words">
			{reply.reasoning && (
				<details>
					<summary>Reasoning</summary>
					{reply.reasoning}
				</details>
			)}
			{reply.content}
			{images.length > 0 && <ReplyImages imageParts={images} />}
			{!images.length && !reply.reasoning && !reply.content && (
				<span>Reply content unavailable</span>
			)}
			{cost !== undefined && (
				<div className="text-xs text-muted-foreground">{formatCost(cost)}</div>
			)}
		</div>
	);
}

// In document flow, not virtualized: no caller windows this list, and a
// virtualizer's estimated offsets overlap every row in the server HTML until
// hydration measures them. A boundary keeps a failed hydration to its message.
export function ReadOnlyChatMessages({
	messages,
	isPublic,
}: {
	messages: UIMessage[];
	isPublic?: boolean;
}) {
	return (
		<div className="h-full flex-1 overflow-y-auto" role="log">
			<div className="mx-auto max-w-4xl">
				{messages.map((message) => {
					const content =
						message.role === "assistant" ? (
							<AssistantMessage
								message={message}
								isLastMessage={false}
								status="ready"
								finishReason={null}
								isPublic={isPublic}
							/>
						) : (
							<UserMessage
								message={message}
								isLastMessage={false}
								status="ready"
							/>
						);
					return (
						<div key={message.id} className="px-4 py-2">
							{hasMarkdownImage(message) ? (
								<Suspense fallback={null}>{content}</Suspense>
							) : (
								content
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}

export const ChatUI = ({
	onToolApproval,
	messages,
	models,
	savedMessages,
	supportsImages,
	supportsAudio,
	supportsDocuments,
	supportsImageGen,
	sendMessage,
	selectedModel,
	text,
	setText,
	status,
	stop,
	regenerate,
	speed,
	reasoningEffort,
	setReasoningEffort,
	supportsReasoning,
	reasoningEfforts,
	imageAspectRatio,
	setImageAspectRatio,
	imageSize,
	setImageSize,
	alibabaImageSize,
	setAlibabaImageSize,
	imageQuality,
	setImageQuality,
	imageModeration,
	setImageModeration,
	imageCount,
	setImageCount,
	supportsWebSearch,
	webSearchEnabled,
	setWebSearchEnabled,
	availableRegions = [],
	selectedRegion,
	onRegionChange,
	onUserMessage,
	onEditUserMessage,
	isOcr = false,
	onOcrMessage,
	onOcrRetry,
	ocrPending = false,
	isLoading = false,
	onRetryLoad,
	turnPending,
	retrySave,
	error = null,
	interrupted = false,
	finishReason = null,
	floatingInput = false,
	speechKey,
	isTemporaryChat = false,
	forkChat,
	isForkingChat = false,
	activeSkills = [],
	onSelectSkill,
	onRemoveSkill,
	heroSuggestions: initialHeroSuggestions,
}: ChatUIProps) => {
	// Which size/quality controls a model exposes lives in getModelImageConfig,
	// shared with the image playground so both surfaces offer the same options.
	const {
		isGptImage,
		usesPixelDimensions,
		availableSizes,
		supportsQuality,
		svgOnly,
		availableQualities: qualityOptions,
		supportsModeration,
		availableModerations: moderationOptions,
	} = getModelImageConfig(selectedModel);

	const moderationSelect = supportsModeration ? (
		<Select value={imageModeration} onValueChange={setImageModeration}>
			<SelectTrigger size="sm" className="min-w-[150px]">
				<SelectValue placeholder="Moderation" />
			</SelectTrigger>
			<SelectContent>
				{moderationOptions.map((m) => (
					<SelectItem key={m} value={m}>
						Moderation: {m}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	) : null;

	const [activeGroup, setActiveGroup] = useState<HeroSuggestionGroup>("Create");
	const [heroSuggestions] = useState(
		() => initialHeroSuggestions ?? getRandomHeroSuggestionGroups(),
	);
	// Warm the lazily loaded markdown stack after hydration so the first
	// assistant message renders without waiting for its chunk.
	useEffect(() => preloadResponse(), []);
	const visibleHeroSuggestionGroups: HeroSuggestionGroup[] = supportsImageGen
		? ["Image gen"]
		: ["Create", "Explore", "Code"];
	const activeSuggestionGroup: HeroSuggestionGroup = supportsImageGen
		? "Image gen"
		: visibleHeroSuggestionGroups.includes(activeGroup)
			? activeGroup
			: "Create";
	const { docsUrl } = useAppConfig();
	const priorReplies = useMemo(() => {
		const previous = new Map<string, SavedMessage[]>();
		let alternatives: SavedMessage[] = [];
		const history = savedMessages ?? [];
		for (let index = 0; index < history.length; index++) {
			const msg = history[index];
			if (msg.role !== "assistant") {
				alternatives = [];
				continue;
			}
			if (history[index + 1]?.role === "assistant") {
				alternatives.push(msg);
			} else if (alternatives.length) {
				previous.set(msg.id, alternatives);
			}
		}
		return previous;
	}, [savedMessages]);
	const modelNames = useMemo(
		() => new Map(models?.map((model) => [model.id, model.name ?? model.id])),
		[models],
	);
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const inputRef = useRef<HTMLDivElement | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const [inputHeight, setInputHeight] = useState(0);
	const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
	const [isAtEnd, setIsAtEnd] = useState(true);

	const virtualizer = useVirtualizer({
		count: messages.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => MESSAGE_ESTIMATE_SIZE,
		getItemKey: (index) => messages[index]!.id,
		anchorTo: "end",
		followOnAppend: true,
		scrollEndThreshold: 80,
		overscan: 6,
	});

	const virtualizerRef = useRef(virtualizer);
	virtualizerRef.current = virtualizer;

	const wasAtEndRef = useRef(true);

	const handleScroll = useCallback(() => {
		const el = scrollRef.current;
		const virtNext = virtualizerRef.current.isAtEnd(80);
		const domNext = el
			? el.scrollHeight - el.scrollTop - el.clientHeight < 80
			: virtNext;
		wasAtEndRef.current = domNext;
		setIsAtEnd((prev) => (prev === domNext ? prev : domNext));
	}, []);

	const scrollToEnd = useCallback(() => {
		virtualizerRef.current.scrollToEnd();
	}, []);

	const [skillTriggerOpen, setSkillTriggerOpen] = useState(false);
	const [skillTriggerPos, setSkillTriggerPos] = useState({ top: 0, left: 0 });
	const [skillTriggerFilter, setSkillTriggerFilter] = useState("");
	const skillTriggerIndexRef = useRef(-1);

	const handleSkillTriggerSelect = useCallback(
		(skill: Skill) => {
			const before = text.slice(0, skillTriggerIndexRef.current);
			const after = text.slice(
				skillTriggerIndexRef.current + 1 + skillTriggerFilter.length,
			);
			setText(before + after);
			onSelectSkill?.(skill);
			setSkillTriggerOpen(false);
			skillTriggerIndexRef.current = -1;
			setTimeout(() => textareaRef.current?.focus(), 0);
		},
		[text, skillTriggerFilter, setText, onSelectSkill],
	);

	const updateInputHeight = useCallback(() => {
		if (inputRef.current) {
			setInputHeight(inputRef.current.offsetHeight);
		}
	}, []);

	useEffect(() => {
		if (!floatingInput) {
			return;
		}
		updateInputHeight();
		const observer = new ResizeObserver(updateInputHeight);
		if (inputRef.current) {
			observer.observe(inputRef.current);
		}
		return () => observer.disconnect();
	}, [floatingInput, updateInputHeight]);

	useEffect(() => {
		if (!floatingInput) {
			return;
		}
		const handleSelectionChange = () => {
			const input = inputRef.current;
			if (!input) {
				return;
			}
			const selection = window.getSelection();
			if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
				return;
			}
			const range = selection.getRangeAt(0);
			if (!range.intersectsNode(input)) {
				return;
			}
			if (input.contains(range.startContainer)) {
				return;
			}
			try {
				const trimmed = range.cloneRange();
				trimmed.setEndBefore(input);
				selection.removeAllRanges();
				if (!trimmed.collapsed) {
					selection.addRange(trimmed);
				}
			} catch {
				selection.removeAllRanges();
			}
		};
		document.addEventListener("selectionchange", handleSelectionChange);
		return () =>
			document.removeEventListener("selectionchange", handleSelectionChange);
	}, [floatingInput]);
	// Centralized busy/active gates: isBusy blocks new submissions; isActive
	// governs the Stop button which should only show while a request is in flight.
	const isActive = status === "streaming" || status === "submitted";
	const isBusy =
		isLoading || turnPending || isActive || ocrPending || !!retrySave;
	const canEditUserMessages =
		!isBusy && !isTemporaryChat && !!onEditUserMessage;

	const replyCost = useMemo(() => {
		if (isActive) {
			return null;
		}
		const replies = new Map<string, PlaygroundMessageMetadata["usage"]>();
		for (const message of [...(savedMessages ?? []), ...messages]) {
			if (message.role !== "assistant") {
				continue;
			}
			const usage = parsePlaygroundMessageMetadata(message.metadata)?.usage;
			const saved = replies.get(message.id);
			if (!saved) {
				replies.set(message.id, usage);
				continue;
			}
			if (!usage) {
				continue;
			}
			const steps = Math.max(saved.steps ?? 1, usage.steps ?? 1);
			const price =
				usage.totalCost !== undefined &&
				(saved.totalCost === undefined ||
					(usage.steps ?? 1) >= (saved.steps ?? 1))
					? usage
					: saved;
			replies.set(message.id, {
				steps,
				totalCost: price.totalCost,
				pricedSteps: price.pricedSteps,
			});
		}
		let total = 0;
		let priced = 0;
		let steps = 0;
		replies.forEach((usage) => {
			steps += usage?.steps ?? 1;
			if (usage?.totalCost !== undefined) {
				priced += usage.pricedSteps ?? 1;
				total += usage.totalCost;
			}
		});
		if (!priced) {
			return null;
		}
		const label =
			priced === steps
				? "Chat total"
				: "Cost for " + priced + " of " + steps + " requests";
		return (
			<span className="mr-2 inline-block font-medium tabular-nums text-foreground">
				{label}: {formatCost(total)}
			</span>
		);
	}, [isActive, messages, savedMessages]);

	const toastSendError = (e: unknown) => {
		toast.error(
			`Could not send message. ${e instanceof Error ? e.message : ""}`.trim(),
		);
	};

	const handlePromptSubmit = async (
		textContent: string,
		files?: Array<{
			url?: string | null;
			mediaType?: string | null;
			filename?: string | null;
		}>,
	): Promise<boolean> => {
		if (isBusy) {
			return false;
		}

		try {
			const content = textContent ?? "";
			if (!content.trim() && !files?.length) {
				return false;
			}

			const hasFiles = !!files?.length;
			const filesWithUrl = (files ?? []).filter(
				(f): f is typeof f & { url: string } => !!f.url,
			);
			const imageFiles = supportsImages
				? filesWithUrl.filter((f) => f.mediaType?.startsWith("image/"))
				: [];
			const audioFiles = supportsAudio
				? filesWithUrl.filter((f) => f.mediaType?.startsWith("audio/"))
				: [];
			const documentFiles = supportsDocuments
				? filesWithUrl.filter((f) => isDocumentMediaType(f.mediaType))
				: [];

			const parts: any[] = [];
			const imagesToSave =
				supportsImages && hasFiles
					? imageFiles.map((f) => ({
							type: "image_url" as const,
							image_url: { url: f.url },
						}))
					: undefined;

			const audioToSave =
				supportsAudio && hasFiles
					? audioFiles.map((f) => ({
							type: "audio" as const,
							url: f.url,
							mediaType: f.mediaType!,
							...(f.filename ? { name: f.filename } : {}),
						}))
					: undefined;

			const documentsToSave =
				supportsDocuments && hasFiles
					? documentFiles.map((f) => ({
							type: "file" as const,
							url: f.url,
							mediaType: getDocumentMediaType(f.mediaType),
							...(f.filename ? { name: f.filename } : {}),
						}))
					: undefined;

			if (content.trim()) {
				parts.push({ type: "text", text: content });
			}

			// Attach user images/files as AI SDK "file" parts so vision /
			// image-generation models can actually consume them.
			for (const file of [...imageFiles, ...audioFiles]) {
				parts.push({
					type: "file",
					url: file.url,
					mediaType: file.mediaType,
					name: file.filename,
				});
			}

			for (const file of documentFiles) {
				parts.push({
					type: "file",
					url: file.url,
					mediaType: getDocumentMediaType(file.mediaType),
					name: file.filename,
				});
			}

			// OCR models do not use the chat-completions stream. Require an attached
			// PDF/image, persist the user message, then run OCR via the dedicated
			// /v1/ocr endpoint with the same message parts so the upload renders
			// immediately instead of only after a reload.
			if (isOcr && onOcrMessage) {
				// Only a PDF/document or image can be OCR'd — reject audio/other.
				const ocrFile = files?.find(
					(f) =>
						f.url &&
						(isDocumentMediaType(f.mediaType) ||
							f.mediaType?.startsWith("image/")),
				);
				if (!ocrFile?.url) {
					toast.error("Attach a PDF or image to run OCR.");
					return false;
				}

				const document = isDocumentMediaType(ocrFile.mediaType)
					? {
							type: "document_url" as const,
							document_url: ocrFile.url,
							...(ocrFile.filename ? { document_name: ocrFile.filename } : {}),
						}
					: { type: "image_url" as const, image_url: ocrFile.url };

				const savedMessage = onUserMessage
					? await onUserMessage(
							content,
							"ocr",
							imagesToSave,
							audioToSave,
							documentsToSave,
						)
					: undefined;

				if (onUserMessage && !savedMessage) {
					return false;
				}

				setText("");
				void onOcrMessage(document, {
					id: savedMessage?.id ?? crypto.randomUUID(),
					parts,
				}).catch(toastSendError);
				return true;
			}

			if (parts.length === 0) {
				return false;
			}

			const generatedMessageId = crypto.randomUUID();
			let savedMessage: { id: string } | undefined;

			// Ensure the chat exists + user message is persisted BEFORE streaming starts.
			// Otherwise `onFinish` may run before `chatIdRef` is set, and we can't save the AI response.
			if (
				onUserMessage &&
				(content.trim() ||
					imagesToSave?.length ||
					audioToSave?.length ||
					documentsToSave?.length)
			) {
				savedMessage =
					(await onUserMessage(
						content,
						"chat",
						imagesToSave,
						audioToSave,
						documentsToSave,
					)) ?? undefined;
			}

			if (onUserMessage && !savedMessage) {
				return false;
			}

			setText("");
			// Call sendMessage which will handle adding the user message and API request
			void sendMessage(
				{
					id: savedMessage?.id ?? generatedMessageId,
					role: "user",
					parts,
				},
				{
					body: {
						model: selectedModel,
					},
				},
			).catch(toastSendError);
			return true;
		} catch (e) {
			toastSendError(e);
			return false;
		}
	};
	const virtualItems = virtualizer.getVirtualItems();
	const totalSize = virtualizer.getTotalSize();

	const showSubmittedLoader = status === "submitted" || ocrPending;
	const extraScrollHeight = showSubmittedLoader ? LOADER_HEIGHT : 0;
	const forkSavedChat = isBusy ? undefined : forkChat;
	const last = messages.at(-1);
	const saved =
		last?.role === "user"
			? savedMessages?.findLast((message) => message.id === last.id)
			: undefined;
	const canRetryAsChat = !saved || isChatPrompt(saved);
	const retryPrompt = isOcr
		? onOcrRetry
		: canRetryAsChat
			? regenerate
			: undefined;
	const promptError = interrupted ? LOUNGE_STREAM_INTERRUPTED_MESSAGE : error;

	useEffect(() => {
		if (messages.length > 0 && wasAtEndRef.current) {
			requestAnimationFrame(() => virtualizerRef.current.scrollToEnd());
		}
	}, [totalSize, messages.length, inputHeight]);

	useEffect(() => {
		if (status === "submitted") {
			requestAnimationFrame(() => virtualizerRef.current.scrollToEnd());
		}
		if (status === "ready" && virtualizerRef.current.isAtEnd(80)) {
			virtualizerRef.current.scrollToEnd();
		}
	}, [status]);

	const promptActions = last?.role === "user" &&
		(promptError || forkSavedChat) && (
			<div
				role={promptError ? "alert" : undefined}
				className={cn(
					"mb-2 flex flex-wrap items-center gap-x-2 rounded-md border pr-2 pl-4 text-xs",
					promptError
						? "border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
						: "bg-muted/40 text-muted-foreground",
				)}
			>
				<span className="flex min-w-0 items-center gap-2 py-2 wrap-anywhere">
					{promptError && <AlertTriangle className="size-3.5 shrink-0" />}
					{promptError || "No reply saved."}
				</span>
				<div className="ml-auto flex items-center font-medium">
					{retryPrompt && (
						<button
							type="button"
							className="min-h-10 px-2 underline disabled:opacity-50"
							disabled={isBusy || isForkingChat}
							onClick={() => retryPrompt()}
						>
							Retry
						</button>
					)}
					{forkSavedChat && (
						<button
							type="button"
							className="min-h-10 px-2 underline disabled:opacity-50"
							disabled={isForkingChat}
							onClick={() => void forkSavedChat()}
						>
							Fork chat
						</button>
					)}
				</div>
			</div>
		);

	const messagesContent =
		isLoading && messages.length === 0 ? (
			<div className="flex items-center justify-center h-full">
				{onRetryLoad ? (
					<div
						role="alert"
						className="flex flex-col items-center gap-3 text-sm text-muted-foreground"
					>
						Could not load the conversation.
						<Button type="button" variant="outline" onClick={onRetryLoad}>
							Retry loading chat
						</Button>
					</div>
				) : (
					<Loader />
				)}
			</div>
		) : messages.length === 0 ? (
			<AnimatePresence mode="wait" initial={false}>
				<motion.div
					key={isTemporaryChat ? "temporary-chat-empty" : "regular-chat-empty"}
					initial={{ opacity: 0, scale: 0.96 }}
					animate={{ opacity: 1, scale: 1 }}
					exit={{ opacity: 0, scale: 0.96 }}
					transition={{
						opacity: { duration: 0.06, ease: "easeOut" },
						scale: { duration: 0.14, ease: "easeOut" },
					}}
					className={`mx-auto w-full max-w-3xl ${
						isTemporaryChat
							? "flex flex-1 items-center justify-center py-10"
							: "py-10"
					}`}
				>
					<motion.div
						className={`${isTemporaryChat ? "mb-0" : "mb-6"} text-center`}
						layout
						transition={{ duration: 0.14, ease: "easeOut" }}
					>
						<h2 className="text-3xl font-semibold tracking-tight">
							{isTemporaryChat
								? "Temporary Chat"
								: isOcr
									? "Extract text from documents"
									: "How can I help you?"}
						</h2>
						<AnimatePresence initial={false}>
							{isTemporaryChat ? (
								<motion.p
									key="temporary-subtitle"
									initial={{ opacity: 0, scale: 0.97 }}
									animate={{ opacity: 1, scale: 1 }}
									exit={{ opacity: 0, scale: 0.97 }}
									transition={{
										opacity: { duration: 0.06, ease: "easeOut" },
										scale: { duration: 0.12, ease: "easeOut" },
									}}
									className="mt-2 text-sm text-muted-foreground"
								>
									Temporary chats will not appear in your chat history.
								</motion.p>
							) : isOcr ? (
								<motion.p
									key="ocr-subtitle"
									initial={{ opacity: 0, scale: 0.97 }}
									animate={{ opacity: 1, scale: 1 }}
									exit={{ opacity: 0, scale: 0.97 }}
									transition={{
										opacity: { duration: 0.06, ease: "easeOut" },
										scale: { duration: 0.12, ease: "easeOut" },
									}}
									className="mt-2 text-sm text-muted-foreground"
								>
									Upload a PDF or image and the text will be extracted as
									markdown.
								</motion.p>
							) : null}
						</AnimatePresence>
					</motion.div>
					<AnimatePresence initial={false}>
						{isTemporaryChat || isOcr ? null : (
							<motion.div
								key="regular-chat-suggestions"
								initial={{ opacity: 0, height: 0, scale: 0.97 }}
								animate={{ opacity: 1, height: "auto", scale: 1 }}
								exit={{ opacity: 0, height: 0, scale: 0.97 }}
								transition={{
									opacity: { duration: 0.06, ease: "easeOut" },
									height: { duration: 0.16, ease: "easeOut" },
									scale: { duration: 0.14, ease: "easeOut" },
								}}
								className="overflow-hidden"
							>
								<p className="mb-4 text-center text-sm text-muted-foreground">
									Chat with one model or compare replies side by side.
								</p>
								{visibleHeroSuggestionGroups.length > 1 ? (
									<div className="mb-6 flex justify-center gap-2">
										{visibleHeroSuggestionGroups.map((key) => (
											<Button
												key={key}
												size="sm"
												variant={
													activeSuggestionGroup === key
														? "default"
														: "secondary"
												}
												aria-pressed={activeSuggestionGroup === key}
												onClick={() => setActiveGroup(key)}
												className="rounded-full"
											>
												{key}
											</Button>
										))}
									</div>
								) : null}
								<AnimatePresence mode="wait" initial={false}>
									<motion.div
										key={activeSuggestionGroup}
										role="group"
										aria-label="Prompt suggestions"
										initial={{ opacity: 0 }}
										animate={{ opacity: 1 }}
										exit={{ opacity: 0 }}
										transition={{ duration: 0.07, ease: "easeOut" }}
										className="space-y-2"
									>
										{heroSuggestions[activeSuggestionGroup].map((s, index) => (
											<motion.button
												key={s}
												type="button"
												initial={{ opacity: 0, y: -6 }}
												animate={{ opacity: 1, y: 0 }}
												transition={{
													duration: 0.12,
													delay: index * 0.025,
													ease: "easeOut",
												}}
												onClick={() => {
													void handlePromptSubmit(s);
												}}
												className="w-full rounded-md border px-4 py-3 text-left text-sm hover:bg-muted/60"
											>
												{s}
											</motion.button>
										))}
									</motion.div>
								</AnimatePresence>
							</motion.div>
						)}
					</AnimatePresence>
				</motion.div>
			</AnimatePresence>
		) : (
			<>
				{virtualItems.map((item) => {
					const m = messages[item.index]!;
					const isLastMessage = item.index === messages.length - 1;

					return (
						<div
							key={item.key}
							data-index={item.index}
							role="article"
							aria-label={`${m.role === "user" ? "You" : "Assistant"}, message ${item.index + 1}`}
							ref={virtualizer.measureElement}
							className="px-4"
							style={{
								position: "absolute",
								top: 0,
								left: 0,
								transform: `translateY(${item.start}px)`,
								width: "100%",
							}}
						>
							{m.role === "assistant" ? (
								<AssistantMessage
									message={m}
									previous={priorReplies.get(m.id)}
									error={
										isLastMessage && status === "error" && !interrupted
											? error
											: null
									}
									modelNames={modelNames}

									isLastMessage={isLastMessage}
									status={isLastMessage ? status : "ready"}
									regenerate={regenerate}
									busy={isLastMessage && isBusy}
									finishReason={
										isLastMessage
											? interrupted
												? "interrupted"
												: finishReason
											: null
									}
									forkChat={isLastMessage ? forkSavedChat : undefined}
									isForkingChat={isForkingChat}
									onToolApproval={retrySave ? undefined : onToolApproval}
								/>
							) : (
								<VirtualUserMessageItem
									message={m}
									isLastMessage={isLastMessage}
									status={isLastMessage ? status : "ready"}
									canEdit={
										canEditUserMessages && (!isLastMessage || !!retryPrompt)
									}
									isEditing={editingMessageId === m.id}
									setEditingMessageId={setEditingMessageId}
									onEditUserMessage={onEditUserMessage}
									isOcr={isOcr}
								/>
							)}
							{isLastMessage && editingMessageId !== m.id && promptActions}
						</div>
					);
				})}
				{(status === "submitted" || ocrPending) && (
					<div
						style={{
							position: "absolute",
							top: 0,
							left: 0,
							transform: `translateY(${virtualizer.getTotalSize()}px)`,
							width: "100%",
						}}
						className="px-4 mt-3"
					>
						<Loader />
					</div>
				)}
			</>
		);

	const inputArea = (
		<div
			ref={floatingInput ? inputRef : undefined}
			className={
				floatingInput
					? "absolute bottom-0 left-0 right-0 z-10 px-0 pb-0 sm:px-4 pointer-events-none select-none"
					: "shrink-0 px-4 pb-[max(env(safe-area-inset-bottom),1rem)] pt-2 bg-background border-t select-none"
			}
		>
			<motion.div
				layout
				className={
					floatingInput
						? "mx-auto w-full max-w-4xl px-0 pb-0 pt-2 bg-background sm:px-4 pointer-events-auto"
						: undefined
				}
				transition={{ duration: 0.18, ease: "easeOut" }}
			>
				{retrySave && (
					<div
						role="alert"
						className="mb-2 flex items-center gap-2 rounded-md border bg-muted px-3 py-2 text-sm"
					>
						<AlertTriangle className="size-4 shrink-0" />
						{retrySave === "conflict" ? (
							<span>
								This chat changed in another tab. Copy this reply, then reload
								the page.
							</span>
						) : (
							<>
								<span>Reply not saved. Keep this tab open.</span>
								<button
									type="button"
									className="ml-auto shrink-0 font-medium underline"
									onClick={retrySave}
								>
									Retry save
								</button>
							</>
						)}
					</div>
				)}
				<PromptInput
					key={`prompt-input-${supportsImages ? "img" : ""}${supportsAudio ? "aud" : ""}${supportsDocuments ? "doc" : ""}`}
					className={
						floatingInput
							? "[&_[data-slot=input-group]]:rounded-none [&_[data-slot=input-group]]:border-x-0 [&_[data-slot=input-group]]:border-b-0 sm:[&_[data-slot=input-group]]:rounded-md sm:[&_[data-slot=input-group]]:border"
							: undefined
					}
					accept={
						supportsDocuments
							? undefined
							: [
									supportsImages ? "image/*" : null,
									supportsAudio ? "audio/*" : null,
								]
									.filter(Boolean)
									.join(",") || undefined
					}
					multiple
					globalDrop={supportsImages || supportsAudio || supportsDocuments}
					aria-busy={isBusy}
					onSubmit={async (message) => {
						if (
							!(await handlePromptSubmit(message.text ?? "", message.files))
						) {
							throw new Error("not sent");
						}
					}}
				>
					<PromptInputBody>
						{activeSkills.length > 0 && (
							<div className="w-full flex flex-wrap gap-1.5 px-2 pt-2">
								{activeSkills.map((skill) => (
									<SkillChip
										key={skill.id}
										skill={skill}
										onRemove={() => onRemoveSkill?.(skill.id)}
									/>
								))}
							</div>
						)}
						<PromptInputAttachments>
							{(attachment) => <PromptInputAttachment data={attachment} />}
						</PromptInputAttachments>
						{isOcr ? (
							<p className="w-full px-3 py-3 text-left text-sm text-muted-foreground">
								Upload a PDF or image to extract its text.
							</p>
						) : (
							<PromptInputTextarea
								ref={textareaRef}
								value={text}
								onChange={(e) => {
									const value = e.currentTarget.value;
									const cursor = e.currentTarget.selectionStart ?? value.length;
									setText(value);
									const textUpToCursor = value.slice(0, cursor);
									const match = textUpToCursor.match(
										/(?:^|(?<=\s))@([a-zA-Z_-]*)$/,
									);
									if (match) {
										const idx = cursor - match[0].length;
										skillTriggerIndexRef.current = idx;
										setSkillTriggerFilter(match[1].toLowerCase());
										setSkillTriggerOpen(true);
										if (textareaRef.current) {
											const coords = getCaretCoordinates(
												textareaRef.current,
												idx,
											);
											const rect = textareaRef.current.getBoundingClientRect();
											setSkillTriggerPos({
												top:
													rect.top + coords.top - textareaRef.current.scrollTop,
												left: rect.left + coords.left,
											});
										}
									} else {
										setSkillTriggerOpen(false);
										skillTriggerIndexRef.current = -1;
									}
								}}
								placeholder="Message"
								disabled={isLoading}
							/>
						)}
					</PromptInputBody>
					<PromptInputToolbar className="@container flex-wrap">
						<PromptInputTools>
							{(supportsImages || supportsAudio || supportsDocuments) && (
								<PromptInputActionMenu>
									<PromptInputActionMenuTrigger />
									<PromptInputActionMenuContent>
										<PromptInputActionAddAttachments
											label={(() => {
												const parts: string[] = [];
												if (supportsImages) {
													parts.push("photos");
												}
												if (supportsAudio) {
													parts.push("audio");
												}
												if (supportsDocuments) {
													parts.push("documents");
												}
												if (parts.length === 0) {
													return undefined;
												}
												if (parts.length === 1) {
													return `Add ${parts[0]}`;
												}
												const last = parts.pop();
												return `Add ${parts.join(", ")} or ${last}`;
											})()}
										/>
										<p className="max-w-60 px-2 py-1.5 text-xs text-muted-foreground">
											{supportsDocuments
												? "Document support and size limits depend on the provider."
												: "For documents, choose a model with the Documents / PDF filter."}
											{!supportsWebSearch && !isOcr
												? " For web results, use the Web Search filter."
												: ""}
										</p>
									</PromptInputActionMenuContent>
								</PromptInputActionMenu>
							)}
							{!isOcr && (
								<PromptInputSpeechButton
									key={speechKey}
									onTranscriptionChange={setText}
									textareaRef={textareaRef}
								/>
							)}
							{supportsWebSearch && (
								<PromptInputButton
									aria-label="Web search"
									title={
										webSearchEnabled ? "Turn off web search" : "Search the web"
									}
									aria-pressed={webSearchEnabled}
									variant={webSearchEnabled ? "default" : "ghost"}
									onClick={() => setWebSearchEnabled(!webSearchEnabled)}
								>
									<GlobeIcon size={16} />
								</PromptInputButton>
							)}
							{!isOcr && (
								<SkillPickerButton
									onSelectSkill={onSelectSkill}
									activeSkills={activeSkills}
								/>
							)}
						</PromptInputTools>
						<div className="ml-auto flex items-center gap-1 @lg:gap-2">
							{speed && (
								<Select
									value={speed.fast ? "priority" : "standard"}
									onValueChange={(value) => speed.setFast(value === "priority")}
								>
									<SelectTrigger
										size="sm"
										aria-label="Response speed"
										className={cn(
											"gap-1 px-2 @lg:gap-2 @lg:px-3",
											speed.fast &&
												"border-amber-500/50 bg-amber-500/10 dark:bg-amber-400/10",
										)}
									>
										<Zap
											className={cn(
												"size-4",
												speed.fast &&
													"fill-current text-amber-700 dark:text-amber-400",
											)}
										/>
										<span className="hidden @lg:inline">
											{speed.fast ? "Fast" : "Standard"}
										</span>
									</SelectTrigger>
									<SelectContent align="end">
										<SelectItem value="standard">Standard</SelectItem>
										<SelectItem value="priority">
											Fast{" "}
											<span className="text-xs text-muted-foreground">
												Higher cost
											</span>
										</SelectItem>
									</SelectContent>
								</Select>
							)}
							{availableRegions.length > 0 && (
								<Select
									value={selectedRegion ?? "__default__"}
									onValueChange={(val) =>
										onRegionChange?.(val === "__default__" ? "" : val)
									}
								>
									<SelectTrigger
										size="sm"
										className="min-w-0 gap-1 px-2 @lg:min-w-[120px] @lg:gap-2 @lg:px-3"
										aria-label="Region"
									>
										<MapPin size={16} className="shrink-0" />
										<span className="hidden @lg:contents">
											<SelectValue placeholder="Default" />
										</span>
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="__default__">Default</SelectItem>
										{availableRegions.map((r) => (
											<SelectItem key={r} value={r}>
												{r}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							)}
							{supportsReasoning && (
								<Select
									value={reasoningEffort ? reasoningEffort : "off"}
									onValueChange={(val) =>
										setReasoningEffort(
											val === "off"
												? ""
												: ((val as ReasoningEffortOption) ?? ""),
										)
									}
								>
									<SelectTrigger
										size="sm"
										className="min-w-0 gap-1 px-2 @lg:min-w-[120px] @lg:gap-2 @lg:px-3"
										aria-label="Reasoning effort"
									>
										<Brain size={16} className="shrink-0" />
										<span className="hidden @lg:contents">
											<SelectValue placeholder="Reasoning" />
										</span>
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="off">Auto</SelectItem>
										{(
											reasoningEfforts ??
											getFallbackReasoningEffortOptions(selectedModel)
										).map((effort) => (
											<SelectItem key={effort} value={effort}>
												{REASONING_EFFORT_LABELS[effort]}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							)}
							{supportsImageGen && !usesPixelDimensions && (
								<>
									<Select
										value={imageAspectRatio}
										onValueChange={(val) =>
											setImageAspectRatio(
												val as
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
													| "8:1",
											)
										}
									>
										<SelectTrigger size="sm" className="min-w-[110px]">
											<SelectValue placeholder="Aspect ratio" />
										</SelectTrigger>
										<SelectContent>
											{[
												"auto",
												"1:1",
												"9:16",
												"16:9",
												"3:4",
												"4:3",
												"3:2",
												"2:3",
												"5:4",
												"4:5",
												"21:9",
												"1:4",
												"4:1",
												"1:8",
												"8:1",
											].map((r) => (
												<SelectItem key={r} value={r}>
													<span className="flex items-center gap-2">
														<AspectRatioIcon ratio={r} />
														{r === "auto" ? "Auto" : r}
													</span>
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									<Select value={imageSize} onValueChange={setImageSize}>
										<SelectTrigger size="sm" className="min-w-[80px]">
											<SelectValue placeholder="Resolution" />
										</SelectTrigger>
										<SelectContent>
											{availableSizes.map((size) => (
												<SelectItem key={size} value={size}>
													{size}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									{supportsQuality && (
										<Select
											value={imageQuality}
											onValueChange={setImageQuality}
										>
											<SelectTrigger size="sm" className="min-w-[100px]">
												<SelectValue placeholder="Quality" />
											</SelectTrigger>
											<SelectContent>
												{qualityOptions.map((q) => (
													<SelectItem key={q} value={q}>
														{q.charAt(0).toUpperCase() + q.slice(1)}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									)}
									{moderationSelect}
								</>
							)}
							{supportsImageGen && usesPixelDimensions && isGptImage && (
								<>
									<Select
										value={alibabaImageSize}
										onValueChange={setAlibabaImageSize}
									>
										<SelectTrigger size="sm" className="min-w-[130px]">
											<SelectValue placeholder="Resolution" />
										</SelectTrigger>
										<SelectContent>
											{GPT_IMAGE_SIZES.map((size) => (
												<SelectItem key={size} value={size}>
													{size === "auto" ? "Auto" : size}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									<Select value={imageQuality} onValueChange={setImageQuality}>
										<SelectTrigger size="sm" className="min-w-[100px]">
											<SelectValue placeholder="Quality" />
										</SelectTrigger>
										<SelectContent>
											{qualityOptions.map((q) => (
												<SelectItem key={q} value={q}>
													{q.charAt(0).toUpperCase() + q.slice(1)}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									{moderationSelect}
								</>
							)}
							{supportsImageGen && usesPixelDimensions && !isGptImage && (
								<>
									<Select
										value={alibabaImageSize}
										onValueChange={setAlibabaImageSize}
									>
										<SelectTrigger size="sm" className="min-w-[130px]">
											<SelectValue placeholder="Image Size" />
										</SelectTrigger>
										<SelectContent>
											{availableSizes.map((size) => (
												<SelectItem key={size} value={size}>
													{size}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									{supportsQuality && (
										<Select
											value={imageQuality}
											onValueChange={setImageQuality}
										>
											<SelectTrigger size="sm" className="min-w-[100px]">
												<SelectValue placeholder="Quality" />
											</SelectTrigger>
											<SelectContent>
												{qualityOptions.map((q) => (
													<SelectItem key={q} value={q}>
														{q.charAt(0).toUpperCase() + q.slice(1)}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									)}
								</>
							)}
							{supportsImageGen && !svgOnly && (
								<Select
									value={String(imageCount)}
									onValueChange={(val) =>
										setImageCount(Number(val) as 1 | 2 | 3 | 4)
									}
								>
									<SelectTrigger size="sm" className="min-w-[90px]">
										<SelectValue placeholder="Count" />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="1">1 image</SelectItem>
										<SelectItem value="2">2 images</SelectItem>
										<SelectItem value="3">3 images</SelectItem>
										<SelectItem value="4">4 images</SelectItem>
									</SelectContent>
								</Select>
							)}
							{isActive ? (
								<PromptInputSubmit
									type="button"
									aria-label="Stop"
									status="streaming"
									onClick={(event) => {
										event.preventDefault();
										stop();
									}}
								/>
							) : (
								<ChatSubmit
									busy={isBusy}
									empty={!text.trim()}
									pending={!retrySave && (turnPending || ocrPending)}
								/>
							)}
						</div>
					</PromptInputToolbar>
				</PromptInput>
				<SkillTriggerMenu
					open={skillTriggerOpen}
					position={skillTriggerPos}
					filter={skillTriggerFilter}
					onSelect={handleSkillTriggerSelect}
					onClose={() => setSkillTriggerOpen(false)}
				/>
				<AnimatePresence initial={false}>
					{!isTemporaryChat && messages.length > 0 && (
						<p className="px-2 pt-1.5 text-center text-xs text-muted-foreground">
							{replyCost}
							AI can make mistakes. Check important information.
						</p>
					)}
					{isTemporaryChat ? (
						<motion.p
							key="temporary-chat-disclosure"
							initial={{ opacity: 0, y: 8 }}
							animate={{ opacity: 1, y: 0 }}
							exit={{ opacity: 0, y: 8 }}
							transition={{ duration: 0.16, ease: "easeOut" }}
							className="px-1 pt-2 pb-3 text-center text-xs text-muted-foreground"
						>
							{replyCost}
							This chat won’t appear in Lounge history. Billing, organization
							activity logs and safety retention may still apply.{" "}
							<a
								href={`${docsUrl}/learn/playground#temporary-chats`}
								target="_blank"
								rel="noopener noreferrer"
								className="underline underline-offset-2"
							>
								What gets saved?
							</a>
						</motion.p>
					) : null}
				</AnimatePresence>
			</motion.div>
		</div>
	);

	const jumpToStart = isAtEnd &&
		messages.at(-1)?.role === "assistant" &&
		(virtualizer.scrollOffset ?? 0) > (virtualItems.at(-1)?.start ?? 0) + 48 &&
		(virtualItems.at(-1)?.size ?? 0) > 500 && (
			<Button
				type="button"
				size="sm"
				variant="outline"
				className="absolute top-2 right-4 z-10 rounded-full"
				onClick={() =>
					virtualizerRef.current.scrollToIndex(messages.length - 1, {
						align: "start",
					})
				}
			>
				Start of reply
			</Button>
		);
	const virtualScrollContextValue = useMemo(
		() => ({ isAtEnd, scrollToEnd }),
		[isAtEnd, scrollToEnd],
	);

	if (floatingInput) {
		return (
			<VirtualScrollContext value={virtualScrollContextValue}>
				<div className="relative flex flex-col h-full min-h-0">
					<div
						ref={scrollRef}
						className="flex-1 overflow-y-auto"
						onScroll={handleScroll}
						role="log"
						aria-label="Conversation"
						style={
							messages.length > 0
								? { paddingBottom: `${inputHeight + 16}px` }
								: undefined
						}
					>
						<div
							className={`mx-auto max-w-4xl relative ${
								messages.length === 0
									? "flex min-h-full w-full items-center justify-center px-4"
									: ""
							}`}
							style={
								messages.length > 0
									? { height: virtualizer.getTotalSize() + extraScrollHeight }
									: { minHeight: "100%" }
							}
						>
							{messagesContent}
						</div>
					</div>
					{jumpToStart}
					<ConversationScrollButton />
					{inputArea}
				</div>
			</VirtualScrollContext>
		);
	}

	return (
		<VirtualScrollContext value={virtualScrollContextValue}>
			<div className="relative flex flex-col h-full min-h-0">
				<div
					ref={scrollRef}
					className="flex-1 overflow-y-auto min-h-0"
					onScroll={handleScroll}
					role="log"
					aria-label="Conversation"
				>
					<div
						className={`mx-auto max-w-4xl relative ${
							messages.length === 0
								? "flex min-h-full items-center justify-center px-4"
								: ""
						}`}
						style={
							messages.length > 0
								? { height: virtualizer.getTotalSize() + extraScrollHeight }
								: { minHeight: "100%" }
						}
					>
						{messagesContent}
					</div>
				</div>
				{jumpToStart}
				<ConversationScrollButton />
				{inputArea}
			</div>
		</VirtualScrollContext>
	);
};

function SkillChip({
	skill,
	onRemove,
}: {
	skill: Skill;
	onRemove?: () => void;
}) {
	return (
		<div className="inline-flex items-center gap-1.5 rounded-md border bg-muted px-2 py-1 text-xs font-medium">
			<ScrollTextIcon className="h-3 w-3 text-muted-foreground" />
			<span>{skill.name}</span>
			{onRemove && (
				<button
					type="button"
					onClick={onRemove}
					className="text-muted-foreground hover:text-foreground ml-0.5 rounded"
					aria-label="Remove skill"
				>
					<XIcon className="h-3 w-3" />
				</button>
			)}
		</div>
	);
}

function SkillPickerButton({
	onSelectSkill,
	activeSkills = [],
}: {
	onSelectSkill?: (skill: Skill) => void;
	activeSkills?: Skill[];
}) {
	const [open, setOpen] = useState(false);
	const [createOpen, setCreateOpen] = useState(false);
	const router = useRouter();
	const { data } = useSkills();
	const skills = (data?.skills as Skill[] | undefined) ?? [];
	const enabledSkills = skills.filter((s) => s.enabled);
	const activeIds = new Set(activeSkills.map((s) => s.id));

	return (
		<>
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger asChild>
					<PromptInputButton
						variant={activeSkills.length > 0 ? "default" : "ghost"}
						aria-label="Select a skill"
					>
						<ScrollTextIcon size={16} />
					</PromptInputButton>
				</PopoverTrigger>
				<PopoverContent
					aria-label="Select a skill"
					align="start"
					className="w-64 p-1"
				>
					<div className="mb-1 flex items-center justify-between px-2 py-1">
						<span className="text-xs font-medium text-muted-foreground">
							Select a skill
						</span>
						<div className="flex items-center gap-0.5">
							<button
								type="button"
								className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
								aria-label="View all skills"
								title="View all skills"
								onClick={() => router.push("/skills")}
							>
								<ExternalLinkIcon className="h-3.5 w-3.5" />
							</button>
							<button
								type="button"
								className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
								aria-label="Create skill"
								title="Create skill"
								onClick={() => setCreateOpen(true)}
							>
								<PlusIcon className="h-3.5 w-3.5" />
							</button>
						</div>
					</div>
					<p className="px-2 py-1 text-xs text-muted-foreground">
						Apply saved instructions to this chat.
					</p>
					{enabledSkills.length === 0 ? (
						<p className="px-2 py-3 text-center text-xs text-muted-foreground">
							No skills yet. Click + to create one.
						</p>
					) : (
						enabledSkills.map((skill) => {
							const isActive = activeIds.has(skill.id);
							return (
								<button
									key={skill.id}
									type="button"
									className="flex w-full items-start gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-muted"
									disabled={isActive}
									onClick={() => {
										onSelectSkill?.(skill);
										setOpen(false);
									}}
								>
									<ScrollTextIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
									<div className="min-w-0 flex-1">
										<div className="truncate font-medium">{skill.name}</div>
										{skill.description && (
											<div className="truncate text-xs text-muted-foreground">
												{skill.description}
											</div>
										)}
									</div>
									{isActive && (
										<span className="ml-auto text-xs text-muted-foreground">
											✓
										</span>
									)}
								</button>
							);
						})
					)}
				</PopoverContent>
			</Popover>
			<CreateSkillDialog open={createOpen} onOpenChange={setCreateOpen} />
		</>
	);
}

function SkillTriggerMenu({
	open,
	position,
	filter,
	onSelect,
	onClose,
}: {
	open: boolean;
	position: { top: number; left: number };
	filter: string;
	onSelect: (skill: Skill) => void;
	onClose: () => void;
}) {
	const { data } = useSkills();
	const [highlight, setHighlight] = useState(0);
	const filtered = useMemo(
		() =>
			((data?.skills as Skill[] | undefined) ?? []).filter(
				(s) => s.enabled && (!filter || s.name.toLowerCase().includes(filter)),
			),
		[data, filter],
	);

	useEffect(() => {
		setHighlight(0);
	}, [filter]);

	useEffect(() => {
		if (!open || filtered.length === 0) {
			return;
		}
		const handler = (e: KeyboardEvent) => {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setHighlight((h) => (h + 1) % Math.max(filtered.length, 1));
			} else if (e.key === "ArrowUp") {
				e.preventDefault();
				setHighlight(
					(h) =>
						(h - 1 + Math.max(filtered.length, 1)) %
						Math.max(filtered.length, 1),
				);
			} else if (e.key === "Enter") {
				e.preventDefault();
				if (filtered[highlight]) {
					onSelect(filtered[highlight]);
				}
			} else if (e.key === "Escape") {
				onClose();
			}
		};
		window.addEventListener("keydown", handler, true);
		return () => window.removeEventListener("keydown", handler, true);
	}, [open, filtered, highlight, onSelect, onClose]);

	if (!open || filtered.length === 0) {
		return null;
	}

	const ITEM_HEIGHT = 52;
	const itemsHeight = filtered.length * ITEM_HEIGHT;
	const menuHeight = Math.min(itemsHeight + 8, 240);

	return createPortal(
		<div
			style={{
				position: "fixed",
				top: position.top - menuHeight - 6,
				left: position.left,
				zIndex: 9999,
				width: 240,
			}}
			className="rounded-md border bg-popover p-1 shadow-md"
		>
			{filtered.map((skill, i) => (
				<button
					key={skill.id}
					type="button"
					className={cn(
						"flex w-full items-start gap-2 rounded-md px-2 py-2 text-left text-sm transition-colors",
						i === highlight ? "bg-muted" : "hover:bg-muted",
					)}
					onMouseEnter={() => setHighlight(i)}
					onClick={() => onSelect(skill)}
				>
					<ScrollTextIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
					<div className="min-w-0">
						<div className="truncate font-medium">{skill.name}</div>
						{skill.description && (
							<div className="truncate text-xs text-muted-foreground">
								{skill.description}
							</div>
						)}
					</div>
				</button>
			))}
		</div>,
		document.body,
	);
}
