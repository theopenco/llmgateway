import LoungeGlass from "@/native/LoungeGlassNativeComponent";

import type { PropsWithChildren } from "react";
import type { StyleProp, ViewStyle } from "react-native";

/** Liquid Glass on iOS 26 and later, a thin material before it. */
export function Glass({
	radius,
	interactive = false,
	style,
	children,
}: PropsWithChildren<{
	radius: number;
	interactive?: boolean;
	style?: StyleProp<ViewStyle>;
}>) {
	return (
		<LoungeGlass radius={radius} interactive={interactive} style={style}>
			{children}
		</LoungeGlass>
	);
}
