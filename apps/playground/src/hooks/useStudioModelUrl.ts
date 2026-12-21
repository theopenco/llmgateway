import { useEffect } from "react";

export function useStudioModelUrl(models: string[], compare: boolean) {
	useEffect(() => {
		const url = new URL(window.location.href);
		const selected = compare ? models.join(",") : models[0];
		if (
			url.searchParams.get("model") === (selected || null) &&
			url.searchParams.get("compare") === (compare ? "1" : null)
		) {
			return;
		}
		if (selected) {
			url.searchParams.set("model", selected);
		} else {
			url.searchParams.delete("model");
		}
		if (compare) {
			url.searchParams.set("compare", "1");
		} else {
			url.searchParams.delete("compare");
		}
		if (url.href !== window.location.href) {
			window.history.replaceState(null, "", url);
		}
	}, [models, compare]);
}

export function replaceStudioItem(pathname: string, id: string) {
	const url = new URL(window.location.href);
	if (url.pathname !== pathname) {
		return;
	}
	url.searchParams.set("id", id);
	window.history.replaceState(null, "", url);
}
