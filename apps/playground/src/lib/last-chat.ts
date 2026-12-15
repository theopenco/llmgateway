// Where the chat page was last, so pages opened from it can link back to
// the same conversation. Written on the client only; a reload forgets it.
let lastChat = "/";

export function rememberChat(href: string) {
	lastChat = href;
}

export function getLastChat() {
	return lastChat;
}
