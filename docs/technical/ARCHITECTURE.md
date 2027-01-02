# Architecture Documentation

## System Overview

Routista is a client-side heavy Next.js application that leverages external APIs for mapping and routing. Image and shape processing happens entirely in the browser (images never leave the device). Route generation requires server-side API calls to Radar, with routes cached temporarily for performance.

## Data Flow

1.  **Image Upload** (`ImageUpload.tsx`)
    *   User uploads an image.
    *   Image is drawn to an off-screen Canvas.
    *   `imageProcessing.ts` extracts the shape as a series of normalized coordinates (0-1).

3.  **Shape Editor** (`ShapeEditor.tsx`)
    *   **Manual Drawing**: Allows users to draw a polygon on a blank canvas.
    *   **Overlay Editing**: Allows users to edit the automatically extracted shape (move points, drag corners) overlaid on the original image.
    *   **Simplification**: Shapes extracted from images are simplified using the Douglas-Peucker algorithm to reduce noise (points on straight lines) while preserving key vertices.

4.  **Area Selection** (`AreaSelector.tsx`)
    *   User selects a center point (lat/lng) and a radius (meters).
    *   `geoUtils.ts` scales the normalized shape points to real-world coordinates based on this center and radius.

5.  **Route Generation** (`routeGenerator.ts`)
    *   The scaled points are simplified (Ramer-Douglas-Peucker) to reduce API load.
    *   Points are sent to the internal API route (`/api/radar/directions`).
    *   The API route proxies the request to the Radar API in chunks to respect limits and avoid CORS.
    *   Radar returns navigable paths between the points.
    *   For walking and cycling, river crossings are repaired so the route uses bridges rather than Radar's ferry ways (issue #47).
    *   Segments are stitched together to form a continuous `LineString`.

6.  **Visualization** (`ResultMap.tsx`)
    *   The original shape (scaled) and the generated route are overlaid on a Leaflet map.
    *   Accuracy is calculated by comparing the two shapes.

## Core Components

### Frontend (`src/components`)
*   **Map Components**: Wrappers around `react-leaflet` to handle map state and interactions.
*   **UI Components**: Reusable UI elements (Buttons, Inputs) styled with Tailwind CSS.
*   **`ShapeEditor.tsx`**: A vector-based editor for creating and modifying polygon shapes using SVG. Handles point manipulation (add, drag, delete) and aspect ratio locking.

### Libraries (`src/lib`)
*   **`geoUtils.ts`**: Pure functions for geographic calculations (distance, scaling, accuracy).
*   **`routeGenerator.ts`**: Client side of route generation: calls `/api/radar/directions` and reads its progress stream.
*   **`imageProcessing.ts`**: Canvas manipulation, edge detection, and uniform point sampling for consistent shape extraction.
*   **`routeQuality.ts`**: Pure measurements of a generated route — long edges, length ratio, per-leg detours, self-overlap.
*   **`waterGeometry.ts`**: Pure point-in-water and route-in-water queries over OSM polygons.
*   **`riverCrossing.ts`**: Moves waypoints out of water onto bridges (issue #47).
*   **`overpassService.ts`**: Fetches OSM water and bridges, cached in Redis.

## Key Algorithms

### Shape Matching
The system doesn't "search" for a shape in the road network in the traditional sense. Instead, it:
1.  **Projects** the desired shape onto the map.
2.  **Snaps** the shape's points to the nearest road using the routing engine.
3.  **Routes** between these snapped points.

### Accuracy Calculation (`calculateRouteAccuracy`)
To objectively measure how well the route matches the shape, we use a bidirectional error metric:
1.  **Forward Error**: Average distance from each point on the *original shape* to the nearest segment of the *route*.
2.  **Backward Error**: Average distance from sampled points on the *route* to the nearest point on the *original shape*.

This prevents "cheating" where a route could just be a single point (low forward error for that point, but high backward error for the rest of the shape) or a massive scribble (low forward error, high backward error).

## State Management
State is primarily managed in the parent page (`src/app/create/page.tsx` or similar) and passed down via props. There is no global state management library (Redux/Zustand) as the application flow is linear and simple.

## Infrastructure & Scalability

### Route Caching (Upstash Redis)
- Routes are cached by hashing coordinates + mode into a cache key
- Cache TTL: 24 hours
- Reduces Radar API calls for identical requests
- Graceful fallback: App works without Redis configured

**Files:** `src/lib/radarService.ts`, `src/lib/redisClient.ts`

**Cache key is versioned** (`route:v7:`; v7 dropped routes with a gap where Radar had no route). Bump it whenever a change makes previously cached
routes wrong, or stale routes are served for up to 24 hours after a fix ships.

### OSM Water Data (Overpass, cached in Upstash Redis)
- Water polygons and bridges are fetched from public Overpass instances: overpass-api.de
  first, then overpass.private.coffee and overpass.openstreetmap.fr (`OVERPASS_URLS` overrides
  the list). The main instance is often at capacity, so the request path races them: the next
  one starts as soon as the previous fails, or after 3 s without an answer. The first usable
  answer wins and the rest are aborted. Only worldwide instances belong in the list, since a
  regional one would answer "no water" outside its area and that would be cached.
- A 200 whose `remark` says the query hit Overpass's own timeout or memory limit counts as a
  failure, not as an empty area
- Sentry hears about it only when every instance fails ("Overpass fetch failed", tagged
  `overpass.failure` by the primary's cause, with each instance's reason in `extra.failures`)
- Cache TTL: 30 days, keyed by a bounding box snapped to a ~1.1 km grid, plus a per-lambda
  in-memory cache
- Only fetched for walking and cycling routes that show signs of having used a ferry, so most
  routes never call it
- Graceful fallback: one attempt with a 35 s budget shared by all instances bounds the delay
  (public instances took 8-40 s for one query under load on 2026-11-19, so 15 s timed every one
  out), and a failure is remembered for 60 s so an outage does not make every request pay it again.
- No-data fallback: when the lookup fails, waypoints within 100 m of a ferry-length edge
  (`ferryFallbackRadiusMeters`) are dropped and the route re-routed, repeating while each pass
  cuts ferry-edge length without making the route longer; otherwise Radar's route is kept.
  Measured live with Overpass unavailable: water on the London walking heart 7.2 km -> 3.0 km,
  on the star 3.5 km -> 0.45 km; the cycling heart is left as Radar drew it.
- Background fill: a failed lookup is retried after the response (`after()`) and cached, so the
  next route in the area gets the full bridge repair. Busy instances often refuse within a
  second, so it asks again after 10, 20 and 40 s, all within one 90 s budget
  (`overpassBackgroundTimeoutMs`).
- Progress: a client sending `Accept: application/x-ndjson` to `/api/radar/directions` gets
  NDJSON (`src/lib/routeProgress.ts`): a `{"type":"progress","stage":"river-check"}` line when
  the OSM lookup starts and `river-check-done` when it ends, then one `result` or `error` line.
  The create page shows "your route crosses a river" only if the lookup is still running after
  3 s (`RIVER_CHECK_NOTICE_DELAY_MS`). Other clients still get plain JSON. The route keeps the
  platform's default duration limit (300 s on Fluid compute): a 35 s lookup plus up to five
  chunked Radar passes would not fit in 60 s.
- Responses over 800 KB are kept in the per-process cache only, which is bounded to 16 entries

**Files:** `src/lib/overpassService.ts`, `src/lib/riverCrossing.ts`.
See `docs/technical/ISSUE_47_BASELINE.md`.

### Rate Limiting
- IP-based rate limiting: 10 requests per minute per IP
- Autocomplete has its own bucket: 60 requests per minute per IP
- Sliding window kept in a Redis sorted set. One Lua script counts and records each request, so
  parallel requests cannot all pass on the same count. Applied inside each `/api/radar/*` route handler by `withRateLimit`.
  It is not in middleware: there it made every API call two billed Vercel invocations
  (middleware + function) against the Hobby plan's Active CPU cap.
- Returns 429 with `Retry-After` header when exceeded
- Blocked requests logged to Sentry, without the client's IP

**Files:** `src/lib/apiRateLimit.ts`, `src/lib/rateLimit.ts`, `src/app/api/radar/*/route.ts`

### API Request Validation
- Malformed requests get a `400` with `{ error }` and are not reported to Sentry: invalid JSON,
  a body that is not an object, a missing or empty autocomplete `query`, `coordinates` that are
  not at least two `[lat, lng]` points within ±90/±180 or more than 500 of them
  (`RADAR_API.maxRoutePoints`; every 10 can cost a Radar request), and a `mode` that is not a string.
  An unknown mode string still falls back to driving. Bots and scanners send these constantly; as `500`s they
  would fill Sentry with errors that are not ours.
- Only failures past validation go to Sentry, with the endpoint as context. The body carries a
  `code` (`src/lib/routeErrors.ts`): `no-route` (`422`) when Radar has no route for too much of the
  shape, `failed` (`500`) for anything else. Radar's own error text is logged, never returned.
- Up to 10% of a shape's waypoints (`RADAR_API.maxSkippedShare`) may be left out when Radar cannot
  reach them. The gap is routed, never joined with a straight line. The route then carries
  `properties.skippedWaypoints` and the create page says that part of the shape is simplified.
  Finding a point costs about 6 extra Radar requests, and in a longer row about 1 for each further
  point, at most 30 per route (`maxSkipSearchRequests`); beyond either limit the answer is `no-route`.
- A chunk Radar answers with a `5xx` is tried once more after 1 s (`serverErrorRetryDelayMs`).
- Each Radar request has a time limit (`RADAR_API.directionsTimeoutMs`).
- Rate limiting runs first, so malformed requests still count toward the per-IP limit.

**Files:** `src/lib/apiRequest.ts`, `src/lib/routeErrors.ts`, `src/app/api/radar/*/route.ts`

### Error Tracking (Sentry)
- Client, server, and edge runtime error capture
- Global error boundary for React errors
- API route errors captured with context
- Rate limit blocks logged as warnings
- `attachStacktrace: false` in all three configs. `@sentry/nextjs` 11 defaults it to true, and
  Sentry then titles `captureMessage` issues after the top frame's function name, minified in
  production ("im", "r4") instead of the message.
- Server code is built unminified (`experimental.turbopackMinify.server: false` in
  `next.config.ts`), so server stack frames carry real function names and grouping does not
  shift between deploys. Client and edge bundles stay minified.

Every event is tagged with `environment` (`production` / `preview` / `development`) so one
shared Sentry project can separate the three. Filter by environment in the Sentry UI.

Browser events go through the `/monitoring` tunnel (`tunnelRoute` in `next.config.ts`) so
ad-blockers do not drop them. `@sentry/nextjs` implements it as a rewrite, which only runs
if middleware lets the request through, so the `src/middleware.ts` matcher must exclude
`monitoring`. Otherwise i18n rewrites it to `/en/monitoring`, which 404s, and every client
event is lost. `tests/unit/middleware.test.ts` and the smoke suite both guard this.

The browser SDK drops browser-extension noise before it is sent. Extension content scripts
run inside the page, so their failures reach the SDK's global handlers and look like ours.
`ignoreErrors` matches known extension-runtime messages, such as Safari's "Invalid call to
runtime.sendMessage(). Tab not found." (ROUTISTA-5). These usually arrive as stackless
promise rejections. `denyUrls` drops errors whose top frame is an extension script
(`*-extension://`, or Safari's `webkit-masked-url://hidden/`). Dropping an error also skips
its error replay, which saves Free-plan quota. `tests/unit/sentryConfig.test.ts` guards both
lists.

Replay reports a rage click when repeated clicks on a button cause no DOM change. It cannot see
inside `<svg>` elements, because `blockAllMedia` blocks them, so a button that only changes an
SVG looks dead. The shape editor's Undo button is one, and is listed in
`slowClickIgnoreSelectors` (ROUTISTA-B).

What the SDK collects on its own is pinned in `src/lib/sentryDataCollection.ts` and passed as
`dataCollection` by all three configs. The values are the ones `@sentry/nextjs` 10 resolves by
default: no user info or client IP, no bodies, and IP and proxy names denied in headers,
cookies and query params. Version 11 makes every category permissive by default (client IPs,
`x-forwarded-for`, cookies, bodies). The object must list every category, because an omitted
key falls back to the permissive base, not to the old default. Its type makes `tsc` fail when
the SDK adds a category, and `tests/unit/sentryConfig.test.ts` checks the values. SDK 11's new
`mcp` and `queues` categories are already pinned off: they are spread in, because SDK 10's
type rejects them, and SDK 10 ignores them.

On SDK 10 part of this is not enforced. Server error events still carry the incoming request
body, plus the request headers and cookies unfiltered apart from the IP headers. SDK 11
applies the policy there too, so after the upgrade those events lose the body, and their
credential and `x-vercel-ip-*` headers come through as `[Filtered]`. The `query` and
`locations` params of outgoing Radar requests reach breadcrumbs and spans on both versions.

`next.config.ts` imports `withSentryConfig` from `@sentry/nextjs/config`. The root export is
deprecated in SDK 10 and removed in 11, where importing it there makes the config fail to
load.

Server and edge init runs from `src/instrumentation.ts`, which must sit in `src/` next to
`src/app`: Next.js only looks for it next to the app dir. While it sat at the repo root, the
Vercel build left it out of every server function, and a missing instrumentation module fails
silently, so `register()` never ran and no server-side error reached Sentry. Local
`next start` still loaded it, which is why that went unnoticed.
`tests/unit/instrumentation.test.ts` guards the location. Its `onRequestError` is the SDK's
`captureRequestError`, which keeps the function alive until the event is flushed; a plain
`captureException` there can be lost when Vercel suspends the function after the response.

**Files:** `instrumentation-client.ts`, `src/instrumentation.ts`, `sentry.server.config.ts`, `sentry.edge.config.ts`, `src/lib/sentryDataCollection.ts`, `src/app/global-error.tsx`, `next.config.ts`, `middleware.ts`

> Client init must live in `instrumentation-client.ts`, not `sentry.client.config.ts`. This
> project builds with Turbopack, and `@sentry/nextjs` only injects the former on that path.

### Product Analytics (PostHog)

Anonymous product analytics to understand user behavior and improve the app.

**Features:**
- Automatic pageview tracking for SPA navigation
- Custom event tracking with type-safe properties
- Localhost protection (events skipped on localhost)
- localStorage+cookie persistence for reliable tracking

**Event Flow:**
```
User Action → track() → isLocalhost? → initPostHog() (first call only) → PostHog API
                         ↓ (if localhost)
                         Console log only
```

**Key Events:**
| Event | Purpose |
|-------|---------|
| `wizard_started` | Track create page visits |
| `shape_selected` | Measure shape input methods (upload/example/draw) |
| `area_selected` | Track area configuration |
| `generation_request` | Track route generation attempts |
| `generation_result` | Measure success rate, latency, accuracy |
| `gpx_exported` | Primary conversion metric |
| `social_share` | Track sharing engagement |
| `support_click` | Track donation interest |

PostHog drops events captured before init, and React runs child mount effects before the
provider's. So every capture calls the idempotent `initPostHog()` first.

**Files:** `src/lib/analytics.ts`, `src/lib/posthogClient.ts`, `src/components/PostHogProvider.tsx`

**Dashboard:** PostHog Cloud (EU instance)

### Environment Variables
| Variable | Purpose |
|----------|---------|
| `NEXT_PUBLIC_RADAR_LIVE_PK` | Radar API key (production) |
| `NEXT_PUBLIC_RADAR_TEST_PK` | Radar API key (fallback/testing) |
| `KV_REST_API_URL` / `UPSTASH_REDIS_REST_URL` | Redis endpoint for caching |
| `KV_REST_API_TOKEN` / `UPSTASH_REDIS_REST_TOKEN` | Redis auth token |
| `NEXT_PUBLIC_SENTRY_DSN` | Sentry error tracking |
| `SENTRY_AUTH_TOKEN` | Source map uploads |
| `SENTRY_ORG` / `SENTRY_PROJECT` | Sentry project identifiers |
| `NEXT_PUBLIC_POSTHOG_KEY` | PostHog project API key (analytics) |
| `NEXT_PUBLIC_POSTHOG_HOST` | PostHog API host (eu.i.posthog.com) |

### Internationalisation & SEO

**URL scheme.** next-intl runs with `localePrefix: 'as-needed'` (`src/i18n/routing.ts`):
English, the default locale, is unprefixed (`/`, `/about`, `/create`); de, da and pl are
prefixed (`/de/about`). These are the URLs Google indexes.

**Redirects.**
- `/en/*` → unprefixed: **308**. next-intl answers every redirect with 307; `src/middleware.ts`
  upgrades this one, because a path prefix outranks the cookie and `Accept-Language`, so
  the target never varies. It has to happen in middleware rather than `next.config`
  `redirects()`: the response carries the `NEXT_LOCALE=en` cookie that lets a browser with
  a German `Accept-Language` stay on English.
- Locale detection (`/` → `/de` from cookie or `Accept-Language`): stays **307**, since it
  varies by visitor. Googlebot sends neither, so it gets English with a 200.
- Host normalisation (`routista.eu` → `www`, `http` → `https`) is a Vercel domain setting,
  not repo code.

**Canonical and hreflang.** Every indexable page exports `generateMetadata` via
`getPageMetadata` (`src/i18n/pageMetadata.ts`), which builds a self-referencing
canonical, hreflang alternates for all locales plus `x-default` (→ English), Open Graph
and a localized title from `metadata.<page>` in `messages/*.json`. URLs come from
`src/lib/seo.ts` and are absolute on `SITE_URL` (`src/config/site.ts`), so previews and
`routista.vercel.app` also point crawlers at www. The layout sets `metadataBase` and the
`%s | Routista` title template but never a canonical, which pages would inherit. The HTML
is the only hreflang source: next-intl's `Link` header is off (`alternateLinks: false`)
because it builds URLs from the request host.

**Crawler files.** `src/app/sitemap.ts` (every page × locale, with alternates) and
`src/app/robots.ts`. The middleware matcher excludes every path with a dot, `robots.txt` and
`sitemap.xml` included; otherwise i18n rewrites them to `/en/...`, which 404s.

**Unknown paths.** The `[locale]` layout calls `notFound()` for anything that isn't a
locale, so `/nonexistent.png` is a 404 rather than the home page with `lang="nonexistent.png"`.

**Files:** `src/i18n/routing.ts`, `src/middleware.ts`, `src/lib/seo.ts`, `src/i18n/pageMetadata.ts`, `src/app/sitemap.ts`, `src/app/robots.ts`, `src/config/site.ts`

## Deployment & Hosting

### Platform
- **Hosting**: Vercel (Hobby plan)
- **CI/CD**: Vercel Git Integration + GitHub Actions (lint, type check, tests, SonarCloud, production build, audits)
- **Repository**: Connected via Vercel Dashboard, auto-deploys on push

### Code Quality

#### SonarCloud
- Static code analysis on every push/PR to main
- Coverage reports uploaded from Vitest (lcov format)
- Quality gate checks for code smells, bugs, vulnerabilities
- Dashboard: https://sonarcloud.io/project/overview?id=JakubAnderwald_routista

**Files:** `sonar-project.properties`, `.github/workflows/security.yml`

#### CodeRabbit (AI Code Review)
- AI-powered code review on every PR
- Generates PR summaries, walkthroughs, and sequence diagrams
- Context-aware feedback on code changes
- Free for open source projects

**Files:** `.coderabbit.yaml`

### Environments

| Environment | Branch | URL | Purpose |
|-------------|--------|-----|---------|
| Production | `main` | www.routista.eu (apex and `routista.vercel.app` canonicalise to it) | Live user traffic |
| Preview | Any other branch | `routista-git-<branch>-*.vercel.app` | Testing before merge |

### Preview Deployments
- Automatically created for every push to non-main branches
- Each preview gets a unique URL accessible from any device (including mobile)
- Environment variables can have different values per environment (configured in Vercel Dashboard)
- PR comments from Vercel bot include preview URL

### Environment-Specific Configuration
Configure different values for Production vs Preview in Vercel Dashboard:
- **Vercel Dashboard** → Project → Settings → Environment Variables
- Each variable can have separate values for: Production, Preview, Development

## Mobile Testing Workflow (Vibe Coding)

When developing features that need mobile testing, use these prompts:

### Start a New Feature
```
Create a new branch called feature/[name] and push it to trigger a preview deployment
```

### Push Changes for Mobile Testing
```
Commit my current changes and push to the feature branch for mobile testing
```

### Check Preview URL
```
What's the Vercel preview URL for my current branch?
```
→ Pattern: `https://routista-git-[branch]-jakubanderwalds-projects.vercel.app`

### Merge to Production
```
Merge my feature branch to main and push to deploy to production
```

### Quick Iteration Loop
```
Push my changes to the feature branch so I can test on mobile
```

**Notes:**
- Preview deployments take ~1-2 minutes to build
- Same URL updates with each push
- Deleting Git branch auto-deletes deployment via GitHub Action (`.github/workflows/cleanup-vercel-deployments.yml`)

## Related Documentation

- Feature docs: `docs/features/`
- Testing: `docs/technical/AUTOMATED_TESTING.md`
- Debugging: `docs/technical/DEBUGGING.md`
- File locations: `docs/technical/CONTEXT_MAP.md`
