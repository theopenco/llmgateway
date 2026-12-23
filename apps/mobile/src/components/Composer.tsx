import { useRef, useState } from "react";
import {
	Image,
	Keyboard,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
	useColorScheme,
	useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { colors, Glass, Icon, IconButton, Menu, styles } from "@/components/ui";
import { fieldId } from "@/components/ui/Field";
import { useKeyboardShown } from "@/components/ui/KeyboardFrame";
import { usePalette } from "@/lib/colors";
import { haptic } from "@/lib/haptics";
import { radius, readingWidth } from "@/lib/theme";

import type { IconName, MenuAction } from "@/components/ui";
import type { ComponentRef, ReactNode, RefObject } from "react";

export interface ComposerAttachment {
	id: string;
	name: string;
	mediaType: string;
	url: string;
	/** What a picture is for, shown beside it. */
	caption?: string;
}

function AttachmentTile({
	item,
	disabled,
	onRemove,
}: {
	item: ComposerAttachment;
	disabled?: boolean;
	onRemove: () => void;
}) {
	const palette = usePalette();
	const picture = item.mediaType.startsWith("image/");
	return (
		<View
			style={{
				flexDirection: "row",
				alignItems: "center",
				height: 60,
				borderRadius: radius.medium,
				borderCurve: "continuous",
				overflow: "hidden",
				backgroundColor: colors.surface,
				borderWidth: StyleSheet.hairlineWidth,
				borderColor: palette.subtle,
			}}
		>
			{picture ? (
				<>
					<Image
						source={{ uri: item.url }}
						accessibilityLabel={item.caption ?? item.name}
						style={{ width: 60, height: 60 }}
					/>
					{!!item.caption && (
						<Text
							style={[styles.caption, { color: colors.text, paddingLeft: 10 }]}
						>
							{item.caption}
						</Text>
					)}
				</>
			) : (
				<View
					style={{
						flexDirection: "row",
						alignItems: "center",
						gap: 8,
						paddingLeft: 12,
						maxWidth: 190,
					}}
				>
					<Icon
						name={
							item.mediaType.startsWith("audio/")
								? "audio"
								: item.mediaType.startsWith("video/")
									? "video"
									: "document"
						}
						size={20}
						color="gold"
					/>
					<Text
						numberOfLines={2}
						style={[styles.caption, { color: colors.text, flexShrink: 1 }]}
					>
						{item.name}
					</Text>
				</View>
			)}
			<IconButton
				name="close"
				size={34}
				iconSize={12}
				disabled={disabled}
				accessibilityLabel={`Remove ${item.caption ?? item.name}`}
				onPress={onRemove}
			/>
		</View>
	);
}

/** The writing surface at the bottom of a conversation or a studio. */
export function Composer({
	inputRef,
	label,
	placeholder,
	value,
	onChangeText,
	editable = true,
	attachments = [],
	onRemoveAttachment,
	notice,
	options,
	menuLabel = "Add to message",
	menu,
	menuBusy,
	accessory,
	working,
	onStop,
	stopLabel = "Stop response",
	onSend,
	sendLabel = "Send message",
	sendIcon = "arrow-up",
	canSend,
	idleAction,
	onHeight,
	onFocusChange,
	hideInput,
}: {
	inputRef?: RefObject<ComponentRef<typeof TextInput> | null>;
	label: string;
	placeholder: string;
	value: string;
	onChangeText: (value: string) => void;
	editable?: boolean;
	attachments?: ComposerAttachment[];
	onRemoveAttachment?: (id: string) => void;
	/** Shown above the surface: errors, disclosures, unsaved work. */
	notice?: ReactNode;
	/** Chips for the model and its settings. */
	options?: ReactNode;
	menuLabel?: string;
	menu?: (MenuAction | false | undefined)[];
	menuBusy?: boolean;
	/** Extra buttons before the send button. */
	accessory?: ReactNode;
	working?: boolean;
	onStop?: () => void;
	stopLabel?: string;
	onSend: () => void;
	sendLabel?: string;
	sendIcon?: IconName;
	canSend: boolean;
	/** Replaces the send button while there is nothing to send. */
	idleAction?: ReactNode;
	onHeight?: (height: number) => void;
	onFocusChange?: (focused: boolean) => void;
	hideInput?: boolean;
}) {
	const scheme = useColorScheme();
	const insets = useSafeAreaInsets();
	const covered = useKeyboardShown();
	const { height, fontScale } = useWindowDimensions();
	const compact = height < 500;
	const [typing, setTyping] = useState(false);
	// An input keeps its old height when it is emptied from code or when the
	// text size changes, so it is replaced.
	const [filled, setFilled] = useState(!!value);
	const [turn, setTurn] = useState(0);
	if (filled !== !!value) {
		setFilled(!!value);
		if (!value && !typing) {
			setTurn(turn + 1);
		}
	}
	const ownRef = useRef<ComponentRef<typeof TextInput>>(null);
	return (
		<View
			pointerEvents="box-none"
			onLayout={({ nativeEvent }) => onHeight?.(nativeEvent.layout.height)}
			style={{
				position: "absolute",
				left: 0,
				right: 0,
				bottom: 0,
				paddingHorizontal: 12,
				paddingTop: 6,
				paddingBottom: covered ? 8 : Math.max(12, insets.bottom),
				gap: 8,
			}}
		>
			<View
				pointerEvents="box-none"
				style={{
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
					gap: 8,
				}}
			>
				{notice}
				<Glass radius={28} style={{ padding: 7, gap: 2 }}>
					{!!attachments.length && (
						<ScrollView
							horizontal
							showsHorizontalScrollIndicator={false}
							keyboardShouldPersistTaps="handled"
							contentContainerStyle={{ gap: 8, padding: 5 }}
						>
							{attachments.map((item) => (
								<AttachmentTile
									key={item.id}
									item={item}
									disabled={working}
									onRemove={() => onRemoveAttachment?.(item.id)}
								/>
							))}
						</ScrollView>
					)}
					{!hideInput && (
						<TextInput
							key={`${turn}-${fontScale}`}
							ref={inputRef ?? ownRef}
							testID={fieldId(label)}
							aria-label={label}
							placeholder={placeholder}
							placeholderTextColor={colors.placeholder}
							keyboardAppearance={scheme === "dark" ? "dark" : "light"}
							multiline
							editable={editable}
							value={value}
							onChangeText={onChangeText}
							onFocus={() => {
								setTyping(true);
								onFocusChange?.(true);
							}}
							onBlur={() => {
								setTyping(false);
								onFocusChange?.(false);
							}}
							style={{
								color: colors.text,
								fontSize: 17,
								lineHeight: 23,
								paddingHorizontal: 11,
								paddingTop: 9,
								paddingBottom: 9,
								minHeight: 42,
								maxHeight: compact ? 70 : 168,
							}}
						/>
					)}
					{options && (
						<ScrollView
							horizontal
							showsHorizontalScrollIndicator={false}
							keyboardShouldPersistTaps="handled"
							contentContainerStyle={{
								gap: 6,
								paddingHorizontal: 5,
								paddingBottom: 5,
							}}
						>
							{options}
						</ScrollView>
					)}
					<View style={[styles.row, { gap: 2 }]}>
						{menu && (
							<Menu label={menuLabel} actions={menu} disabled={menuBusy}>
								<View
									style={{
										width: 42,
										height: 42,
										alignItems: "center",
										justifyContent: "center",
										opacity: menuBusy ? 0.4 : 1,
									}}
								>
									<Icon name="plus" size={23} weight="medium" />
								</View>
							</Menu>
						)}
						{typing && (
							<IconButton
								name="chevron-down"
								size={42}
								iconSize={18}
								color="muted"
								accessibilityLabel="Dismiss keyboard"
								onPress={Keyboard.dismiss}
							/>
						)}
						<View style={{ flex: 1 }} />
						{accessory}
						{working && onStop ? (
							<IconButton
								name="stop"
								variant="filled"
								size={42}
								iconSize={17}
								accessibilityLabel={stopLabel}
								onPress={() => {
									haptic("medium");
									onStop();
								}}
							/>
						) : !canSend && idleAction ? (
							idleAction
						) : (
							<IconButton
								name={sendIcon}
								variant="gold"
								size={42}
								iconSize={20}
								accessibilityLabel={sendLabel}
								disabled={!canSend}
								busy={working}
								onPress={() => {
									haptic("light");
									Keyboard.dismiss();
									setTyping(false);
									onFocusChange?.(false);
									onSend();
								}}
							/>
						)}
					</View>
				</Glass>
			</View>
		</View>
	);
}
