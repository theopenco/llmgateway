# LCP optimization reference

## What is LCP?

Largest Contentful Paint (LCP) measures when the largest content element in the viewport becomes visible. This is typically:

- An `<img>` element
- An `<image>` element inside `<svg>`
- A `<video>` element with poster image
- An element with a background image via `url()`
- A block-level element containing text nodes

## LCP timeline

```
[  Server Response  ][  Resource Load  ][  Render  ]
       TTFB              Download         Paint
       └─────────────────────────────────────┘
                         LCP Time
```

## Detailed optimizations

### 1. Server response time (TTFB)

Target: < 800ms

**Causes:**

- Slow server/database queries
- No CDN/edge caching
- Inefficient backend code
- Cold starts (serverless)

**Solutions:** cache public, non-personalized pages (`export const revalidate = 60` on an App Router route, or `Cache-Control: s-maxage=60, stale-while-revalidate=300`) and keep cookie-authenticated or personalized pages `private`; remove redirects, and speed up the slow query or upstream call the trace points at.

### 2. Resource load time

**For images:**

```html
<!-- Preload only when a trace shows the LCP image is discovered late -->
<link
  rel="preload"
  as="image"
  href="/hero.webp"
  imagesrcset="/hero-400.webp 400w, /hero-800.webp 800w"
  imagesizes="100vw"
  fetchpriority="high"
/>

<!-- Modern format with fallback -->
<picture>
  <source srcset="/hero.avif" type="image/avif" />
  <source srcset="/hero.webp" type="image/webp" />
  <img
    src="/hero.jpg"
    width="1200"
    height="600"
    fetchpriority="high"
    alt="Hero"
  />
</picture>
```

**For text (web fonts):**

```css
@font-face {
  font-family: "Heading";
  src: url("/fonts/heading.woff2") format("woff2");
  font-display: swap; /* Show fallback immediately */
}
```

### 3. Render blocking resources

**Critical CSS pattern:**

```html
<head>
  <!-- Inline critical CSS -->
  <style>
    /* Only above-fold styles, < 14KB */
    .hero {
      /* ... */
    }
    .nav {
      /* ... */
    }
  </style>

  <!-- Defer non-critical CSS -->
  <link
    rel="preload"
    href="/styles.css"
    as="style"
    onload="this.onload=null;this.rel='stylesheet'"
  />
</head>
```

**Defer JavaScript:**

```html
<!-- ❌ Blocks parsing -->
<script src="/app.js"></script>

<!-- ✅ Deferred (runs after HTML parsed) -->
<script defer src="/app.js"></script>

<!-- ✅ Module (deferred by default) -->
<script type="module" src="/app.mjs"></script>
```

### 4. Client-side rendering

**Problem:** Content not in initial HTML, for example hero text fetched in `useEffect`.

**Solution:** fetch in a server component (App Router) so the HTML ships with the content, and stream slower parts:

```tsx
// app/page.tsx
import { Suspense } from "react";

export const revalidate = 3600;

export default async function Page() {
  const hero = await fetchHeroContent();
  return (
    <>
      <Hero text={hero.text} />
      <Suspense fallback={<StatsSkeleton />}>
        <Stats />
      </Suspense>
    </>
  );
}
```

A route-level `loading.tsx` streams a fallback for the whole segment.

### 5. Instant next navigations with Speculation Rules

For predictable same-origin journeys, prerendering a likely next page makes that navigation much faster. It is a navigation optimization, not a fix for the current page's LCP.

```html
<script type="speculationrules">
  {
    "prerender": [
      {
        "where": { "href_matches": "/*" },
        "eagerness": "moderate"
      }
    ]
  }
</script>
```

| `eagerness`    | Trigger                                                                           |
| -------------- | --------------------------------------------------------------------------------- |
| `conservative` | Pointer or touch down                                                             |
| `moderate`     | Desktop: 200ms hover, or earlier pointer down; mobile: viewport heuristics        |
| `eager`        | Chrome 143+: desktop 10ms hover; mobile 50ms after the anchor enters the viewport |
| `immediate`    | As soon as the rules are observed                                                 |

Start conservatively and measure hit rate, transferred bytes, server load and navigation gain before widening the rules. Recheck [Chrome's eagerness documentation](https://developer.chrome.com/docs/web-platform/prerender-pages#eagerness) before relying on timings.

Caveats:

- Each prerender costs roughly a full page load. Scope `where` (exclude logout, checkout, sign-out) and avoid `immediate` outside small sites.
- Side effects such as analytics fire when the prerender starts. Gate them on the [`prerenderingchange` event](https://developer.chrome.com/docs/web-platform/prerender-pages#detect_when_a_page_is_prerendered_or_used_for_a_full_navigation) or `document.prerendering`.
- Chromium only; other browsers ignore the script.

## Next.js (App Router)

```tsx
import Image from "next/image";

<Image src="/hero.jpg" preload fill sizes="100vw" alt="Hero" />;
```

Next 16 deprecates `priority` in favor of `preload`; use it only on the LCP image. Give every image `width` and `height`, or `fill` inside a sized parent, so it does not shift layout. Load heavy client widgets with `next/dynamic`.

## LCP checklist

- [ ] TTFB under 800ms (caching, fewer redirects, faster server work)
- [ ] LCP resource discoverable in initial HTML and prioritized; preload only if a trace shows late discovery
- [ ] LCP image sized and compressed (AVIF or WebP)
- [ ] No render-blocking script in `<head>`; critical CSS small
- [ ] Fonts use `font-display: swap`
- [ ] LCP element rendered on the server, not by client JS

## Debugging LCP

```javascript
// Identify LCP element
new PerformanceObserver((entryList) => {
  const entries = entryList.getEntries();
  const lastEntry = entries[entries.length - 1];

  console.log("LCP:", {
    element: lastEntry.element,
    time: lastEntry.startTime,
    size: lastEntry.size,
    url: lastEntry.url,
    renderTime: lastEntry.renderTime,
    loadTime: lastEntry.loadTime,
  });
}).observe({ type: "largest-contentful-paint", buffered: true });
```

## Common issues

| Issue                        | Evidence to confirm                                             | Typical fix                                                                     |
| ---------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| LCP resource discovered late | Large resource load delay in `LCPBreakdown` or `LCPDiscovery`   | Put it in initial HTML, add priority, and preload only when still necessary     |
| Large image transfer         | Resource load duration and response bytes dominate              | Resize/compress and choose an appropriate format                                |
| Render-blocking CSS          | `RenderBlocking` insight and long render delay                  | Remove unused rules, split non-critical CSS, or inline only proven critical CSS |
| Slow TTFB                    | `DocumentLatency` insight or LCP TTFB subpart dominates         | Cache, reduce redirects, or optimize server work                                |
| Client-rendered LCP          | LCP element absent from initial HTML and render delay dominates | SSR, static rendering, or earlier rendering                                     |

Do not attach generic millisecond savings to these fixes. Measure the relevant LCP subpart before and after under equivalent conditions.
