// View state (id/model/compare/level) is written through the History API: a
// write never cancels a router navigation that is still committing,
// `window.location` is current for the next effect, and — unlike
// router.replace/push — it does not refetch the RSC payload, which re-runs
// every fetch on the page. Use the router only when the server must re-read
// the params (e.g. orgId/projectId changes).
//
// The state argument must be null: Next's patched pushState/replaceState
// treats a state object carrying its own `__NA` marker (which
// window.history.state always has on a Next entry) as an internal call and
// skips the useSearchParams/usePathname sync. Given null, Next copies its
// internal markers onto the new entry and dispatches the sync.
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
		window.history.pushState(null, "", url);
	} else {
		window.history.replaceState(null, "", url);
	}
}
