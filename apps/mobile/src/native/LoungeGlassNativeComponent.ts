import { codegenNativeComponent } from "react-native";

import type { CodegenTypes, ViewProps } from "react-native";

export interface NativeProps extends ViewProps {
	radius?: CodegenTypes.WithDefault<CodegenTypes.Float, 0>;
	interactive?: boolean;
}

export default codegenNativeComponent<NativeProps>("LoungeGlass");
