// View state (id/model/compare/level) is written through the History API: a
// write never cancels a router navigation that is still committing,
// `window.location` is current for the next effect, and — unlike
// router.replace/push — it does not refetch the RSC payload, which re-runs
// every fetch on the page. Next keeps useSearchParams in sync with native
// pushState/replaceState. Use the router only when the server must re-read
// the params (e.g. orgId/projectId changes).
export function writeSearchParams(
	params: URLSearchParams,
	mode: "push" | "replace" = "replace",
) {
	const qs = params.toString();
	const url = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
	if (url === `${window.location.pathname}${window.location.search}`) {
		return;
	}
	if (mode === "push") {
		window.history.pushState(window.history.state, "", url);
	} else {
		window.history.replaceState(window.history.state, "", url);
	}
}
