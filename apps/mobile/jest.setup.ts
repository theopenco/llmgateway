import "react-native-gesture-handler/jestSetup";

jest.mock("react-native/Libraries/Settings/NativeSettingsManager", () => ({
	getConstants: () => ({ settings: {} }),
	setValues: jest.fn(),
	deleteValues: jest.fn(),
}));
jest.mock("react-native-worklets", () =>
	jest.requireActual("react-native-worklets/src/mock"),
);
jest.mock("react-native-reanimated", () =>
	jest.requireActual("react-native-reanimated/mock"),
);
jest.mock("react-native-audio-api", () =>
	jest.requireActual("react-native-audio-api/mock"),
);
jest.mock("react-native-webview", () => ({ WebView: () => null }));
jest.mock(
	"react-native-safe-area-context",
	() =>
		jest.requireActual<{ default: unknown }>(
			"react-native-safe-area-context/jest/mock",
		).default,
);
jest.mock("react-native-keychain", () => ({
	ACCESSIBLE: { WHEN_UNLOCKED_THIS_DEVICE_ONLY: "unlocked" },
	getGenericPassword: jest.fn(async () => false),
	setGenericPassword: jest.fn(async () => true),
	resetGenericPassword: jest.fn(async () => true),
}));
jest.mock("react-native-image-picker", () => ({
	launchCamera: jest.fn(),
	launchImageLibrary: jest.fn(),
}));
jest.mock("@react-navigation/native", () => ({
	NavigationContext: jest
		.requireActual<{ createContext: (value: undefined) => unknown }>("react")
		.createContext(undefined),
	useIsFocused: jest.fn(() => true),
	usePreventRemove: jest.fn(),
}));
jest.mock("@/native/NativeLoungeDevice", () => ({
	__esModule: true,
	default: {
		appVersion: () => "1.0 (1)",
		haptic: jest.fn(),
		saveToPhotos: jest.fn(),
	},
}));
jest.mock("@/native/LoungeSymbolNativeComponent", () => ({
	__esModule: true,
	default: () => null,
}));
jest.mock("@/native/LoungeGlassNativeComponent", () => ({
	__esModule: true,
	default: jest.requireActual("react-native").View,
}));
jest.mock("@/native/LoungeMenuNativeComponent", () =>
	jest.requireActual("./jest/menu"),
);
