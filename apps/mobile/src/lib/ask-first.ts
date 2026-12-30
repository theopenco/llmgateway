import { Alert } from "react-native";

export interface Question {
	title: string;
	message: string;
	/** What agreeing does, for example "Start over". */
	agree: string;
}

/** Does something at once, or once the person agrees to what it costs. */
export function askFirst(needed: boolean, question: Question, go: () => void) {
	if (!needed) {
		go();
		return;
	}
	Alert.alert(question.title, question.message, [
		{ text: "Cancel", style: "cancel" },
		{ text: question.agree, style: "destructive", onPress: go },
	]);
}
