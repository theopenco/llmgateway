import { codegenNativeComponent } from "react-native";

import type { CodegenTypes, ViewProps } from "react-native";

type MenuItem = Readonly<{
	id: string;
	title: string;
	subtitle?: string;
	icon?: string;
	checked?: boolean;
	destructive?: boolean;
	disabled?: boolean;
	/** Items sharing a section are divided from the others. */
	section?: string;
	/** Items sharing a submenu title open in a nested menu. */
	submenu?: string;
	submenuIcon?: string;
}>;

type SelectEvent = Readonly<{ id: string }>;

type TapEvent = Readonly<{ longPress: boolean }>;

export interface NativeProps extends ViewProps {
	items: ReadonlyArray<MenuItem>;
	title?: string;
	disabled?: boolean;
	/** Tapping runs `onTap` and a long press opens the menu. */
	opensOnLongPress?: boolean;
	onSelect?: CodegenTypes.DirectEventHandler<SelectEvent>;
	onTap?: CodegenTypes.DirectEventHandler<TapEvent>;
}

export default codegenNativeComponent<NativeProps>("LoungeMenu");
