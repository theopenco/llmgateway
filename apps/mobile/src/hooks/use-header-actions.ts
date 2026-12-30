import { NavigationContext } from "@react-navigation/native";
import { use, useLayoutEffect, useRef } from "react";

import type { ReactNode } from "react";

/**
 * Puts actions in the navigation bar, or hands them back where there is none.
 * The bar renders outside this tree, so `state` lists what the actions show.
 */
export function useHeaderActions(
	actions: ReactNode,
	state: readonly unknown[],
) {
	const navigation = use(NavigationContext);
	const latestRef = useRef(actions);
	latestRef.current = actions;
	const key = JSON.stringify(state);
	useLayoutEffect(() => {
		const current = latestRef.current;
		navigation?.setOptions({ headerRight: () => current });
	}, [navigation, key]);
	return navigation ? undefined : actions;
}
