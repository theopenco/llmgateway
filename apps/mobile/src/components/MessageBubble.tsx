import Clipboard from "@react-native-clipboard/clipboard";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Image, Linking, Pressable, Share, Text, View } from "react-native";

import { GeneratedImageView } from "@/components/GeneratedImageView";
import { HiddenNotice } from "@/components/HiddenNotice";
import { ImageViewer } from "@/components/ImageViewer";
import { Markdown } from "@/components/Markdown";
import { ReportSheet } from "@/components/ReportSheet";
import { Sources } from "@/components/Sources";
import { toast } from "@/components/Toast";
import { ToolCalls } from "@/components/ToolCalls";
import {
	colors,
	ErrorNotice,
	Icon,
	IconButton,
	Menu,
	ModelMark,
	styles,
} from "@/components/ui";
import { useModels } from "@/hooks/use-models";
import { exportFile } from "@/lib/export-file";
import { inlineImage, isSvg } from "@/lib/export-image";
import { haptic } from "@/lib/haptics";
import { findModel, modelName } from "@/lib/models";
import { useSafety } from "@/lib/safety";
import { radius } from "@/lib/theme";

import { readReplyUsage } from "@llmgateway/shared/lounge-stream";
import { formatNumber } from "@llmgateway/shared/number-format";

import type { Attachment, ChatMessage } from "@/api/chat-messages";
import type { ReportSubject } from "@/api/reports";

function FileAttachment({ attachment }: { attachment: Attachment }) {
	const open = useMutation({
		mutationFn: async () => {
			if (attachment.url.startsWith("data:")) {
				const match = attachment.url.match(/^data:[^;]+;base64,(.*)$/s);
				if (!match) {
					throw new Error("This attachment cannot be exported.");
				}
				await exportFile({ base64: match[1], name: attachment.name }, "files");
			} else if (/^https?:\/\//i.test(attachment.url)) {
				await Linking.openURL(attachment.url);
			} else {
				throw new Error("This attachment cannot be opened.");
			}
		},
	});
	return (
		<View style={{ gap: 8 }}>
			<Pressable
				role="button"
				aria-label={`${attachment.url.startsWith("data:") ? "Save" : "Open"} ${attachment.name}`}
				disabled={open.isPending}
				onPress={() => open.mutate()}
				style={({ pressed }) => ({
					flexDirection: "row",
					alignItems: "center",
					gap: 10,
					minHeight: 48,
					paddingHorizontal: 12,
					borderRadius: radius.medium,
					borderCurve: "continuous",
					backgroundColor: colors.panel,
					opacity: pressed || open.isPending ? 0.6 : 1,
				})}
			>
				<Icon
					name={
						attachment.mediaType.startsWith("audio/") ? "audio" : "document"
					}
					size={20}
					color="gold"
				/>
				<Text
					numberOfLines={1}
					style={[styles.body, { fontSize: 15, flexShrink: 1 }]}
				>
					{attachment.name}
				</Text>
				<Icon name="download" size={15} color="muted" />
			</Pressable>
			<ErrorNotice error={open.error} />
		</View>
	);
}

function Pictures({
	attachments,
	report,
}: {
	attachments: Attachment[];
	report?: (attachment: Attachment) => ReportSubject;
}) {
	const safety = useSafety();
	const [open, setOpen] = useState<number>();
	const shown = attachments.filter((item) => !safety.items.includes(item.id));
	const single = shown.length === 1;
	return (
		<>
			{shown.length < attachments.length && <HiddenNotice noun="picture" />}
			<View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
				{shown.map((attachment, index) => {
					const picture = inlineImage(attachment.url);
					return (
						<Pressable
							key={attachment.id}
							role="button"
							aria-label={`Open ${attachment.name}`}
							onPress={() => setOpen(index)}
							style={({ pressed }) => ({
								width: single ? 260 : 140,
								maxWidth: "100%",
								aspectRatio: 1,
								borderRadius: radius.medium,
								borderCurve: "continuous",
								overflow: "hidden",
								backgroundColor: colors.surface,
								opacity: pressed ? 0.7 : 1,
							})}
						>
							{picture && isSvg(picture) ? (
								<GeneratedImageView image={picture} label={attachment.name} />
							) : (
								<Image
									accessibilityLabel={attachment.name}
									source={{ uri: attachment.url }}
									resizeMode="cover"
									style={{ width: "100%", height: "100%" }}
								/>
							)}
						</Pressable>
					);
				})}
			</View>
			<ImageViewer
				images={shown.map((attachment) => ({
					url: attachment.url,
					label: attachment.name,
					report: report?.(attachment),
				}))}
				index={open}
				onClose={() => setOpen(undefined)}
			/>
		</>
	);
}

export function AttachmentList({
	attachments,
	report,
	isPublic,
}: {
	attachments: Attachment[];
	report?: (attachment: Attachment) => ReportSubject;
	/** Anyone may have picked them: a picture from the web only opens on a tap. */
	isPublic?: boolean;
}) {
	const isPicture = (item: Attachment) =>
		item.mediaType.startsWith("image/") &&
		(!isPublic || item.url.startsWith("data:"));
	const pictures = attachments.filter(isPicture);
	return (
		<>
			{pictures.length > 0 && (
				<Pictures attachments={pictures} report={report} />
			)}
			{attachments
				.filter((item) => !isPicture(item))
				.map((attachment) => (
					<FileAttachment key={attachment.id} attachment={attachment} />
				))}
		</>
	);
}

function text(value: unknown) {
	return typeof value === "string" && value ? value : undefined;
}

function Reasoning({
	children,
	isPublic,
}: {
	children: string;
	isPublic?: boolean;
}) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Pressable
				role="button"
				aria-label={open ? "Hide reasoning" : "Show reasoning"}
				aria-expanded={open}
				style={[styles.row, { minHeight: 36, gap: 7, alignSelf: "flex-start" }]}
				onPress={() => setOpen(!open)}
			>
				<Icon name="brain" size={16} color="gold" weight="medium" />
				<Text style={[styles.muted, { fontWeight: "600" }]}>Reasoning</Text>
				<Icon
					name={open ? "chevron-down" : "chevron-right"}
					color="muted"
					size={12}
					weight="semibold"
				/>
			</Pressable>
			{open && (
				<View
					style={{
						paddingLeft: 12,
						borderLeftWidth: 2,
						borderLeftColor: colors.subtle,
					}}
				>
					<Markdown isPublic={isPublic}>{children}</Markdown>
				</View>
			)}
		</>
	);
}

/** Who wrote the reply. */
export function Author({ model }: { model: string }) {
	const models = useModels();
	const entry = findModel(models.data?.models, model);
	return (
		<View style={[styles.row, { gap: 8, minHeight: 26 }]}>
			<ModelMark auto={model === "auto"} family={entry?.family} size={24} />
			<Text
				numberOfLines={1}
				style={[styles.muted, { fontWeight: "600", flexShrink: 1 }]}
			>
				{modelName(models.data?.models, model)}
			</Text>
		</View>
	);
}

export function MessageBubble({
	message,
	onEdit,
	onRetry,
	onFork,
	onToolAnswer,
	busy,
	reportable = true,
	isPublic,
}: {
	message: ChatMessage;
	onEdit?: () => void;
	onRetry?: () => void;
	onFork?: () => void;
	onToolAnswer?: (id: string, approved: boolean) => void;
	busy?: boolean;
	reportable?: boolean;
	isPublic?: boolean;
}) {
	const safety = useSafety();
	const [copied, setCopied] = useState<string>();
	const [showPrevious, setShowPrevious] = useState(false);
	const [reporting, setReporting] = useState<ReportSubject>();
	const share = useMutation({
		mutationFn: () => Share.share({ message: message.content ?? "" }),
	});
	const save = useMutation({
		mutationFn: async () => {
			const file = { name: "answer.md", text: message.content ?? "" };
			if (await exportFile(file, "files")) {
				toast("Saved to Files");
			}
		},
	});
	const isUser = message.role === "user";
	const model =
		text(message.metadata?.usedModel) ?? text(message.metadata?.model);
	const usage = readReplyUsage(message.metadata?.usage);
	const duration =
		typeof message.metadata?.durationMs === "number"
			? `${(message.metadata.durationMs / 1000).toFixed(1)} s`
			: undefined;
	const details = [
		usage?.outputTokens !== undefined &&
			`${formatNumber((usage.inputTokens ?? 0) + usage.outputTokens)} tokens`,
		duration,
	]
		.filter(Boolean)
		.join(" · ");
	const requestId = text(message.metadata?.requestId);
	const subject: ReportSubject = {
		kind: "reply",
		name: model ?? "AI reply",
		reference: message.id,
		requestId,
		excerpt: message.content ?? undefined,
	};
	const copy = () => {
		Clipboard.setString(message.content ?? "");
		setCopied(message.content ?? "");
		haptic("light");
	};
	if (safety.items.includes(message.id)) {
		return <HiddenNotice noun="reply" />;
	}
	return (
		<View style={{ alignItems: isUser ? "flex-end" : "stretch", gap: 2 }}>
			{!isUser && model && <Author model={model} />}
			<View
				style={{
					maxWidth: isUser ? "86%" : "100%",
					paddingHorizontal: isUser ? 15 : 0,
					paddingVertical: isUser ? 10 : 4,
					borderRadius: 22,
					borderBottomRightRadius: isUser ? 7 : 22,
					borderCurve: "continuous",
					backgroundColor: isUser ? colors.goldSoft : "transparent",
					gap: 10,
				}}
			>
				{!!message.reasoning && (
					<Reasoning isPublic={isPublic}>{message.reasoning}</Reasoning>
				)}
				<ToolCalls
					parts={message.toolParts ?? []}
					busy={busy}
					onAnswer={onToolAnswer}
				/>
				{!!message.content &&
					(isUser ? (
						<Text selectable style={[styles.body, { fontSize: 16.5 }]}>
							{message.content}
						</Text>
					) : (
						<Markdown isPublic={isPublic}>{message.content}</Markdown>
					))}
				<AttachmentList
					attachments={message.attachments}
					isPublic={isPublic}
					report={
						isUser || !reportable
							? undefined
							: (attachment) => ({
									kind: "image",
									name: model ?? "AI image",
									reference: attachment.id,
									requestId,
								})
					}
				/>
				<Sources sources={message.sourceLinks ?? []} />
				{!!message.previousReplies?.length && (
					<>
						<Pressable
							role="button"
							aria-expanded={showPrevious}
							style={[styles.row, { minHeight: 40, gap: 8 }]}
							onPress={() => setShowPrevious(!showPrevious)}
						>
							<Text style={[styles.muted, { fontWeight: "600" }]}>
								Previous replies ({message.previousReplies.length})
							</Text>
							<Icon
								name={showPrevious ? "chevron-down" : "chevron-right"}
								color="muted"
								size={12}
								weight="semibold"
							/>
						</Pressable>
						{showPrevious &&
							message.previousReplies.map((reply) => (
								<MessageBubble
									key={reply.id}
									message={reply}
									busy
									isPublic={isPublic}
								/>
							))}
					</>
				)}
			</View>
			<View style={[styles.row, { gap: 0, marginLeft: isUser ? 0 : -9 }]}>
				{!!message.content && (
					<IconButton
						name={copied === message.content ? "check" : "copy"}
						accessibilityLabel={
							copied === message.content ? "Copied" : "Copy message"
						}
						size={38}
						iconSize={17}
						color="muted"
						onPress={copy}
					/>
				)}
				{onEdit && (
					<IconButton
						name="edit"
						accessibilityLabel="Edit message"
						size={38}
						iconSize={17}
						color="muted"
						disabled={busy}
						onPress={onEdit}
					/>
				)}
				{onRetry && (
					<IconButton
						name="retry"
						accessibilityLabel="Retry last response"
						size={38}
						iconSize={17}
						color="muted"
						disabled={busy}
						onPress={onRetry}
					/>
				)}
				{!isUser && reportable && (
					<IconButton
						name="flag"
						accessibilityLabel="Report reply"
						size={38}
						iconSize={16}
						color="muted"
						onPress={() => setReporting(subject)}
					/>
				)}
				{!isUser && (
					<Menu
						label="Reply options"
						title={details}
						actions={[
							!!message.content && {
								title: "Share text",
								icon: "share",
								onPress: () => share.mutate(),
							},
							!!message.content && {
								title: "Save as Markdown",
								icon: "download",
								onPress: () => save.mutate(),
							},
							onFork && {
								title: "Fork from here",
								subtitle: "Continue in a copy",
								icon: "fork",
								disabled: busy,
								onPress: onFork,
							},
							!!model && {
								title: "Copy model name",
								subtitle: model,
								icon: "stack",
								onPress: () => {
									Clipboard.setString(model);
									toast("Copied");
								},
							},
						]}
					>
						<View
							style={{
								width: 38,
								height: 38,
								alignItems: "center",
								justifyContent: "center",
							}}
						>
							<Icon name="more" size={17} color="muted" weight="medium" />
						</View>
					</Menu>
				)}
			</View>
			<ErrorNotice error={share.error ?? save.error} />
			<ReportSheet
				subject={reporting}
				onClose={() => setReporting(undefined)}
			/>
		</View>
	);
}
