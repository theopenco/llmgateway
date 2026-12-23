import { useId } from "react";
import {
	InputAccessoryView,
	Keyboard,
	StyleSheet,
	Text,
	TextInput,
	View,
	useColorScheme,
} from "react-native";

import { colors, usePalette } from "@/lib/colors";
import { radius } from "@/lib/theme";

import { Button, IconButton } from "./Button";
import { Icon } from "./Icon";
import { styles } from "./styles";

import type { ComponentRef, ReactNode, Ref } from "react";
import type { TextInputProps } from "react-native";

/** What the end-to-end flows call a field. */
export function fieldId(label: string) {
	return `field-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

export function Field({
	label,
	hint,
	accessory,
	inputRef,
	...props
}: TextInputProps & {
	label: string;
	hint?: string;
	inputRef?: Ref<ComponentRef<typeof TextInput>>;
	/** A button inside the field, at its end. */
	accessory?: ReactNode;
}) {
	const accessoryId = useId();
	const scheme = useColorScheme();
	const palette = usePalette();
	// These keyboards have no key that puts them away.
	const needsDone = props.multiline || props.keyboardType?.endsWith("-pad");
	return (
		<View style={{ gap: 7 }}>
			<Text style={[styles.muted, { fontWeight: "500" }]}>{label}</Text>
			<View style={{ justifyContent: "center" }}>
				<TextInput
					ref={inputRef}
					inputAccessoryViewID={needsDone ? accessoryId : undefined}
					keyboardAppearance={scheme === "dark" ? "dark" : "light"}
					testID={fieldId(label)}
					aria-label={label}
					placeholderTextColor={colors.placeholder}
					returnKeyType={props.multiline ? undefined : "done"}
					autoComplete="off"
					textContentType="none"
					{...props}
					style={[
						{
							borderWidth: 1,
							borderColor: palette.border,
							backgroundColor: colors.panel,
							color: colors.text,
							borderRadius: radius.medium,
							borderCurve: "continuous",
							paddingHorizontal: 14,
							paddingVertical: 13,
							fontSize: 16,
							minHeight: 50,
						},
						!!accessory && { paddingRight: 52 },
						props.style,
					]}
				/>
				{!!accessory && (
					<View style={{ position: "absolute", right: 4 }}>{accessory}</View>
				)}
			</View>
			{!!hint && <Text style={styles.caption}>{hint}</Text>}
			{needsDone && (
				<InputAccessoryView nativeID={accessoryId}>
					<View
						style={{
							backgroundColor: colors.panel,
							borderTopWidth: StyleSheet.hairlineWidth,
							borderTopColor: palette.subtle,
							paddingHorizontal: 8,
							paddingVertical: 4,
							alignItems: "flex-end",
						}}
					>
						<Button
							title="Done"
							accessibilityLabel="Done typing"
							quiet
							compact
							onPress={Keyboard.dismiss}
						/>
					</View>
				</InputAccessoryView>
			)}
		</View>
	);
}

export function SearchField({
	label,
	value,
	onChangeText,
	placeholder = "Search",
	autoFocus,
}: {
	label: string;
	value: string;
	onChangeText: (value: string) => void;
	placeholder?: string;
	autoFocus?: boolean;
}) {
	const scheme = useColorScheme();
	return (
		<View
			style={{
				flexDirection: "row",
				alignItems: "center",
				gap: 8,
				paddingLeft: 12,
				paddingRight: value ? 0 : 12,
				minHeight: 42,
				borderRadius: radius.medium,
				borderCurve: "continuous",
				backgroundColor: colors.surface,
			}}
		>
			<Icon name="search" size={17} color="muted" weight="medium" />
			<TextInput
				testID={fieldId(label)}
				aria-label={label}
				value={value}
				onChangeText={onChangeText}
				placeholder={placeholder}
				placeholderTextColor={colors.placeholder}
				keyboardAppearance={scheme === "dark" ? "dark" : "light"}
				autoCapitalize="none"
				autoCorrect={false}
				autoComplete="off"
				textContentType="none"
				autoFocus={autoFocus}
				returnKeyType="search"
				style={{
					flex: 1,
					color: colors.text,
					fontSize: 16,
					paddingVertical: 9,
				}}
			/>
			{!!value && (
				<IconButton
					name="close"
					size={36}
					iconSize={13}
					color="muted"
					accessibilityLabel="Clear search"
					onPress={() => onChangeText("")}
				/>
			)}
		</View>
	);
}
