import { TurboModuleRegistry } from "react-native";

import type { TurboModule } from "react-native";

export interface Spec extends TurboModule {
	/** For example "1.1 (9)". */
	appVersion: () => string;
	haptic: (kind: string) => void;
	saveToPhotos: (path: string, video: boolean) => Promise<void>;
}

export default TurboModuleRegistry.getEnforcing<Spec>("NativeLoungeDevice");
