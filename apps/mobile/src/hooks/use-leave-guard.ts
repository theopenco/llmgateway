import { NavigationContext, usePreventRemove } from "@react-navigation/native";
import { use } from "react";

import { askFirst } from "@/lib/ask-first";

import type { Question } from "@/lib/ask-first";

/** Asks before a screen is left with something on it that is not saved. */
export function useLeaveGuard(atRisk: boolean, question: Question) {
	const navigation = use(NavigationContext);
	usePreventRemove(atRisk, ({ data }) =>
		askFirst(true, question, () => navigation?.dispatch(data.action)),
	);
}
