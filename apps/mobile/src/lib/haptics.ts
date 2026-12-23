import NativeLoungeDevice from "@/native/NativeLoungeDevice";

export type Haptic =
	"light" | "medium" | "selection" | "success" | "warning" | "error";

export function haptic(kind: Haptic) {
	NativeLoungeDevice.haptic(kind);
}
