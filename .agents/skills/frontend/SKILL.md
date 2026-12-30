---
name: frontend
description: Build and change LLM Gateway Next.js frontends — apps/ui, apps/playground, apps/code, apps/airside, and ee/admin — including API calls, data fetching, navigation, dashboard routes, dialogs and popovers, charts, number formatting, and user settings. Use when editing React components or pages in those apps, adding a dashboard page, calling the API from the UI, or formatting displayed values.
---

# Frontend

## Data

- Call the Hono API only through the generated typed client: `useFetchClient()` or `useApi()` from `@/lib/fetch-client`. Regenerate it by running the `generate` script in `apps/api`, then in the app. Utility functions take the client as a parameter from the calling component.
- Backend logic lives in `apps/api`; frontends add no Next.js API routes and no server actions that call the API. A server action adds a hop with its own timeout, rejects instead of returning (leaving loading state stuck), and breaks after a deploy. Server actions are only for what the API cannot do, such as setting the app's own httpOnly cookies.
- Server components may read through the server API client (`createServerApiClient`) for SSR. Every write runs in the browser via `$api.useMutation`, followed by `router.refresh()` or a query invalidation.
- In `ee/admin`, a global `MutationCache` toasts every failed mutation: set `meta.errorMessage` for its wording, or `meta.inlineError` (or an `onError`) when the call site renders the error itself.
- Fetch data with TanStack Query, not `useEffect`.
- `api.useInfiniteQuery` cursor pagination: pass `initialPageParam: ""`, never `undefined` — openapi-react-query defaults an undefined page param to `0` and sends `cursor=0`, which some endpoints (e.g. guardrail violations) treat as a real id and answer with an empty first page. `""` goes out as an empty `cursor=`, so the endpoint must read an empty cursor as none.
- Capability flags from the API are `false` when unset (non-null columns), while `@llmgateway/models` definitions leave them `undefined`. Use `||` for fallbacks between flags on API data.
- Store user settings that are not in the database in cookies so SSR sees them.
- In `apps/playground`, call the function from `useRefreshCredits()` after a request that bills usage, whether or not what follows it succeeds, so the sidebar balance follows it. The history save hooks in `usePlaygroundHistory.ts` already do, from `onSettled`.
- In `apps/playground`, send `playgroundProjectHeaders(selectedProject?.id)` on every request to a billable `/api` route, and read the key in the route with `resolvePlaygroundKey(req)` (`lib/playground-key.ts`). Browser cookies are shared by every tab, so without the header a request bills whichever project another tab used last.
- Analytics gets a page's path and campaign parameters only (`@llmgateway/shared/page-address`, an allowlist). Start PostHog with `initPostHog`, or wrap a direct `posthog.init` config in `withCleanAddresses`.
- Frontend gates are UX only; the API endpoint enforces auth, verification, and permissions itself.

## Navigation and layout

- Use `next/link` for internal links and `next/navigation`'s router for programmatic navigation. Exception: `apps/playground`'s public shares (`/share/:id`) have a content policy that belongs to the document, so enter and leave them with a full page load.
- Keep inline links in prose attached to nearby words with a non-breaking space or a short `whitespace-nowrap` wrapper.
- New org-level dashboard pages live under `apps/ui/src/app/dashboard/[orgId]/org/`; every other segment there is parsed as a `projectId`.
- Portaled popovers inside a `Dialog` use the shared `DialogSafePopover` (`packages/shared/src/components/ui/popover.tsx`), which stays inside the dialog's scroll lock.

## Bundle size

- In a server component or other server-only module, import from a `@llmgateway/shared/<module>` subpath (`carrier-mark`, `system-banner-loader`, …) when one exists. A server-side import through the `@llmgateway/shared` or `@llmgateway/shared/components` barrel can register every client component in the barrel for that route, and the route then ships all of them.
- To see what a route ships, add `--analyze` to the app's `next build` (Turbopack apps; `apps/docs` builds with webpack). The report lands in `.next/diagnostics/analyze`.

## Display

- Format counts and chart values with `formatNumber`, `formatCompactNumber`, and `formatChartValue` from `@llmgateway/shared/number-format`. Keep date, currency, and CSV formatting separate.
- Show image and video prices through `getMediaPricing` from `@llmgateway/shared/media-pricing`, which follows the billing rules; never format the raw `perImagePrice` or `perSecondPrice` maps.
- Format chart tooltip values with `ChartTooltipContent`'s `valueFormatter`; `formatter` replaces the whole row and drops series labels.
- Chart tooltips list rows by value, largest first. `ChartTooltipContent` already does this; a custom tooltip must order its rows with `sortTooltipPayload` or `sortByValueDesc` from `@llmgateway/shared/chart-tooltip`.

## UI verification

- Before calling any UI change done, load each changed route with browser automation in light and dark mode, at desktop and mobile (about 390px) widths, and look at every screenshot. In `apps/ui` the theme follows the system by default (`next-themes`, storage key `theme`): set that key to `light` or `dark` for each theme, then reload, since a stored value overrides `prefers-color-scheme` emulation.
- Click every CTA and link you added or touched. Not done until both themes and the mobile layout were viewed.
- For accessibility or performance work, use the `accessibility` and `core-web-vitals` skills.

Before a PR, follow the screenshot rules in the `pull-request` skill.
