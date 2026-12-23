import { codegenNativeComponent } from "react-native";

import type { CodegenTypes, ColorValue, ViewProps } from "react-native";

export interface NativeProps extends ViewProps {
	name: string;
	/** Used when the system has no symbol called `name`. */
	fallback?: string;
	pointSize?: CodegenTypes.WithDefault<CodegenTypes.Float, 20>;
	weight?: CodegenTypes.WithDefault<
		"light" | "regular" | "medium" | "semibold" | "bold",
		"regular"
	>;
	tint?: ColorValue;
}

export default codegenNativeComponent<NativeProps>("LoungeSymbol");
