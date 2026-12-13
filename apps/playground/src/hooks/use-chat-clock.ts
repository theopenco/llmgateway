"use client";

import { useMemo, useSyncExternalStore } from "react";

const MINUTE = 60_000;

function currentMinute() {
	return Math.floor(Date.now() / MINUTE) * MINUTE;
}

function subscribe(refresh: () => void) {
	let timer: number;
	function schedule() {
		const elapsed = Date.now() % MINUTE;
		timer = window.setTimeout(() => {
			schedule();
			refresh();
		}, MINUTE - elapsed);
	}
	schedule();
	document.addEventListener("visibilitychange", refresh);
	window.addEventListener("pageshow", refresh);
	return () => {
		window.clearTimeout(timer);
		document.removeEventListener("visibilitychange", refresh);
		window.removeEventListener("pageshow", refresh);
	};
}

export function useChatClock() {
	const timestamp = useSyncExternalStore(subscribe, currentMinute, () => 0);
	return useMemo(() => new Date(timestamp), [timestamp]);
}
