import { useState } from "react";
import { Pressable, Text } from "react-native";

import type { NativeProps } from "@/native/LoungeMenuNativeComponent";

/** Stands in for the system menu: a press opens it, then items are buttons. */
export default function MockMenu({
	items,
	onSelect,
	onTap,
	opensOnLongPress,
	disabled,
	accessibilityLabel,
	accessibilityState,
	testID,
	children,
}: NativeProps) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Pressable
				role="button"
				testID={testID}
				accessibilityLabel={accessibilityLabel}
				accessibilityState={accessibilityState}
				disabled={disabled}
				onPress={(event) => {
					if (opensOnLongPress) {
						void onTap?.(event as never);
					} else {
						setOpen(true);
					}
				}}
				onLongPress={() => setOpen(true)}
			>
				{children}
			</Pressable>
			{open &&
				items.map((item) => (
					<Pressable
						key={item.id}
						role="menuitem"
						accessibilityLabel={
							item.submenu ? `${item.submenu}: ${item.title}` : item.title
						}
						accessibilityState={{
							checked: item.checked,
							disabled: item.disabled,
						}}
						disabled={item.disabled}
						onPress={() => {
							setOpen(false);
							void onSelect?.({ nativeEvent: { id: item.id } } as never);
						}}
					>
						<Text>{item.title}</Text>
					</Pressable>
				))}
		</>
	);
}
