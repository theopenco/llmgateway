import { useEffect, useRef, useState } from "react";
import { Dimensions, Keyboard, KeyboardAvoidingView, View } from "react-native";

import { styles } from "./styles";

import type { ComponentRef, PropsWithChildren } from "react";

/** Whether a keyboard, or an iPad's shortcut bar, covers the bottom edge. */
export function useKeyboardShown() {
	const [shown, setShown] = useState(() => Keyboard.isVisible());
	useEffect(() => {
		const show = Keyboard.addListener(
			"keyboardWillShow",
			({ endCoordinates }) =>
				setShown(endCoordinates.screenY < Dimensions.get("window").height),
		);
		const hide = Keyboard.addListener("keyboardWillHide", () =>
			setShown(false),
		);
		return () => {
			show.remove();
			hide.remove();
		};
	}, []);
	return shown;
}

/**
 * The part of a screen above the keyboard. The inner view shrinks with it, so
 * a composer pinned to the bottom edge stays in sight while typing.
 */
export function KeyboardFrame({ children }: PropsWithChildren) {
	const frameRef = useRef<ComponentRef<typeof View>>(null);
	const [top, setTop] = useState(0);
	return (
		<View
			ref={frameRef}
			style={styles.screen}
			onLayout={() => frameRef.current?.measureInWindow((_x, y) => setTop(y))}
		>
			<KeyboardAvoidingView
				behavior="padding"
				keyboardVerticalOffset={top}
				style={{ flex: 1 }}
			>
				<View style={{ flex: 1 }}>{children}</View>
			</KeyboardAvoidingView>
		</View>
	);
}
