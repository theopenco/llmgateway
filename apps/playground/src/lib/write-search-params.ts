// Write client-only view state (id/model/compare/level) without refetching RSC.
// Use the router when the server must re-read params (e.g. orgId/projectId).
// A History API write can interrupt a pending router navigation; guard writes
// where the two can overlap.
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
