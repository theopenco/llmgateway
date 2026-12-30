import LoungeMenu from "@/native/LoungeMenuNativeComponent";

import { symbolName } from "./Icon";

import type { IconName } from "./Icon";
import type { PropsWithChildren } from "react";
import type { StyleProp, ViewStyle } from "react-native";

export interface MenuAction {
	title: string;
	onPress: () => void;
	subtitle?: string;
	icon?: IconName;
	checked?: boolean;
	destructive?: boolean;
	disabled?: boolean;
	/** Actions sharing a section are divided from the others. */
	section?: string;
	/** Actions sharing a submenu title open in a nested menu. */
	submenu?: string;
	submenuIcon?: IconName;
}

/** Wraps its content in a system pull-down menu, or a long-press menu. */
export function Menu({
	label,
	value,
	title,
	actions,
	onPress,
	disabled,
	testID,
	style,
	children,
}: PropsWithChildren<{
	label: string;
	value?: string;
	title?: string;
	actions: (MenuAction | false | undefined)[];
	/** When set, a tap runs this and a long press opens the menu. */
	onPress?: () => void;
	disabled?: boolean;
	testID?: string;
	style?: StyleProp<ViewStyle>;
}>) {
	const visible = actions.filter((action) => !!action);
	return (
		<LoungeMenu
			accessible
			accessibilityRole="button"
			accessibilityLabel={value ? `${label}: ${value}` : label}
			accessibilityHint={
				onPress && visible.length
					? "Touch and hold for more options"
					: undefined
			}
			accessibilityState={{ disabled: !!disabled }}
			testID={testID}
			title={title ?? ""}
			disabled={disabled}
			opensOnLongPress={!!onPress}
			items={visible.map((action, index) => ({
				id: String(index),
				title: action.title,
				subtitle: action.subtitle ?? "",
				icon: action.icon ? symbolName(action.icon) : "",
				checked: !!action.checked,
				destructive: !!action.destructive,
				disabled: !!action.disabled,
				section: action.section ?? "",
				submenu: action.submenu ?? "",
				submenuIcon: action.submenuIcon ? symbolName(action.submenuIcon) : "",
			}))}
			onSelect={({ nativeEvent }) => visible[Number(nativeEvent.id)]?.onPress()}
			onTap={() => onPress?.()}
			style={style}
		>
			{children}
		</LoungeMenu>
	);
}
