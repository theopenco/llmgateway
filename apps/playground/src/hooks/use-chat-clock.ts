"use client";

import { useMemo, useSyncExternalStore } from "react";

const MINUTE = 60_000;

function currentMinute() {
	return Math.floor(Date.now() / MINUTE) * MINUTE;
}

// One timer and one listener pair shared by every subscriber, instead of a
// set of each per mounted component.
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;

function refresh() {
	listeners.forEach((listener) => listener());
}

function start() {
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

function subscribe(listener: () => void) {
	listeners.add(listener);
	stop ??= start();
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0 && stop) {
			stop();
			stop = null;
		}
	};
}

export function useChatClock() {
	const timestamp = useSyncExternalStore(subscribe, currentMinute, () => 0);
	return useMemo(() => new Date(timestamp), [timestamp]);
}
