# Agent Context Map

This file maps concepts and features to their source of truth in the codebase. Use this to quickly locate the relevant files for a task without searching.

## 🗺️ Concept Index

| Concept | Primary File(s) | Description |
| :--- | :--- | :--- |
| **Dev Setup** | `docs/technical/DEV_SETUP.md` | Complete environment setup guide with API keys, tools, troubleshooting. |
| **Routing Logic** | `src/lib/routeGenerator.ts` | Calls Radar API, handles batching, stitching, and error handling. |
| **Shape Extraction** | `src/lib/imageProcessing.ts`, `src/lib/imageProcessingCore.ts` | Canvas wrapper + platform-agnostic algorithms (Otsu, boundary tracing). |
| **Geo Calculations** | `src/lib/geoUtils.ts` | Distance, scaling, simplification, and accuracy scoring. Pure functions. |
| **Route Quality Metrics** | `src/lib/routeQuality.ts` | Pure measurements of a generated route: long edges, length ratio, per-leg detours, self-overlap, spur count. See `docs/technical/ISSUE_47_BASELINE.md`. |
| **Spur Cleanup** | `src/lib/routeCleanup.ts` | Splices out-and-back excursions out of a routed polyline — the branch into a side street that turns round and comes straight back. See `docs/technical/SPUR_CLEANUP.md`. |
| **Water Geometry** | `src/lib/waterGeometry.ts` | Pure point-in-water and route-in-water queries over OSM water polygons. Used to tell a bridge crossing from a route travelling along a river (issue #47). |
| **River Crossings** | `src/lib/riverCrossing.ts` | Moves waypoints out of water onto bridges, and pins crossings into legs that still travel on water. See `docs/technical/ISSUE_47_BASELINE.md`. |
| **Route Progress Stream** | `src/lib/routeProgress.ts` | NDJSON progress protocol for `/api/radar/directions` (river-check stage) and the delayed "crosses a river" notice. |
| **OSM Water Data** | `src/lib/overpassService.ts` | Fetches water polygons and bridges from Overpass, cached in Redis for 30 days. Only called when a route shows signs of using a ferry. |
| **Main UI Flow** | `src/app/[locale]/create/CreateClient.tsx` | State machine for the "Create" wizard (Upload -> Area -> Mode -> Result). |
| **Map Visualization** | `src/components/ResultMap.tsx` | Displays the generated route and original shape on Leaflet. |
| **Leaflet Patches** | `src/lib/leafletPatches.ts` | Guards Leaflet 1.9's zoom-animation fallback timer from crashing after `map.remove()` (Sentry ROUTISTA-4). Imported by every map component. |
| **Image Upload** | `src/components/ImageUpload.tsx` | Handles file drop and preview. **See Testing Note below.** |
| **Area Selection** | `src/components/AreaSelector.tsx` | Map interface for choosing center point and radius. |
| **GPX Export** | `src/lib/gpxGenerator.ts` | Converts Route data to GPX XML format. |
| **Social Sharing** | `src/components/ShareModal.tsx`, `src/lib/shareImageGenerator.ts` | Branded image generation for social media. See `docs/features/SHARE.md`. |
| **Strava Integration** | `src/components/StravaButton.tsx`, `src/lib/gpxGenerator.ts`, `tests/components/StravaButton.test.tsx` | **Enabled — manual GPX import.** Downloads a GPX and opens Strava's route-import page (no OAuth/API; direct route push remains impossible, see #22). See `docs/features/STRAVA_INTEGRATION.md`. |
| **Route Caching** | `src/lib/radarService.ts` | Caches routes in Upstash Redis (24h TTL). |
| **SEO (canonical, hreflang, sitemap)** | `src/lib/seo.ts`, `src/i18n/pageMetadata.ts`, `src/app/sitemap.ts`, `src/app/robots.ts`, `src/config/site.ts` | Self-canonical + hreflang per page, localized titles, crawler files. See ARCHITECTURE.md "Internationalisation & SEO". |
| **i18n Routing** | `src/i18n/routing.ts`, `src/middleware.ts` | `localePrefix: 'as-needed'`: English unprefixed, `/en/*` 308s to it, other locales prefixed. |
| **Rate Limiting** | `src/lib/apiRateLimit.ts`, `src/lib/rateLimit.ts` | IP-based rate limiting (10 req/min) using Upstash Redis, applied inside the `/api/radar/*` route handlers. |
| **Error Tracking** | `instrumentation-client.ts`, `sentry.*.config.ts`, `src/lib/sentryDataCollection.ts`, `src/app/global-error.tsx`, `tests/unit/sentryConfig.test.ts` | Sentry SDK for client/server/edge error capture. Disabled off-Vercel (`environment: development`) to keep local runs out of the Free-plan quota. The client config drops browser-extension noise (`ignoreErrors` / `denyUrls`, Sentry ROUTISTA-5). Replay skips the shape editor's Undo button in rage-click detection (`slowClickIgnoreSelectors`, ROUTISTA-B). All three pin `dataCollection` to the SDK 10 defaults (no user info or client IP, IP and proxy names denied) instead of relying on SDK defaults. All three set `attachStacktrace: false` so message issues are titled by their text, and `next.config.ts` keeps server code unminified (`turbopackMinify.server: false`) so server frames carry real function names. See ARCHITECTURE.md for what SDK 10 sends regardless. |
| **Product Analytics** | `src/lib/analytics.ts`, `src/lib/posthogClient.ts`, `src/components/PostHogProvider.tsx` | PostHog analytics with typed events and automatic pageview tracking. |
| **Testing Hooks** | `src/app/[locale]/create/CreateClient.tsx` | Contains hidden `data-testid` controls and `window.__routistaTestHelpers`. |
| **Unit Tests** | `tests/unit/*.test.ts` | Pure function tests for `src/lib/` modules. Run with `npm test`. |
| **Test Coverage** | `vitest.config.ts` | Coverage config. Run `npm run test:coverage` for reports. |
| **Code Quality (SonarCloud)** | `sonar-project.properties`, `.github/workflows/security.yml` | Static analysis, coverage tracking. Dashboard: sonarcloud.io |
| **Code Quality (CodeRabbit)** | `.coderabbit.yaml` | AI-powered PR code reviews. Free for open source. |
| **Translations** | `messages/[locale].json` | i18n strings for all pages. Supported locales: `en` (English), `de` (German), `pl` (Polish), `da` (Danish). Page titles and descriptions live in `metadata.{home,about,create}`. |
| **Page Structure** | `src/app/[locale]/[page]/page.tsx` | All pages support dynamic locale routing via Next.js App Router with next-intl. |
| **Page Layouts** | `src/app/[locale]/layout.tsx` | Root layout that sets up i18n providers and metadata. |
| **UI Variant Config** | `src/config.ts`, `src/components/ABTestProvider.tsx` | Feature flag for UI variant (A or B). See `docs/features/UI_VARIANTS.md`. |
| **App Configuration** | `src/config.ts`, `src/config/` | Centralized config: routing tolerances, API settings, geo constants, image processing, feature toggles (`stravaEnabled`, `uiVariant`). |
| **Deployment & Hosting** | `docs/technical/ARCHITECTURE.md` (Deployment section) | Vercel setup, environments (Production/Preview), env vars. |
| **Nightly Maintenance** | `scripts/nightly/`, `tests/unit/nightlyRules.test.ts`, `tests/unit/nightlyDeploy.test.ts` | Unattended nightly job on the Mac mini: Dependabot, Sentry, security alerts, `npm audit`. `merge.mjs` is its only way to merge, `deploy.mjs` gets the merge live. See `docs/technical/NIGHTLY_MAINTENANCE.md`. |
| **Cloud Session Skills** | `.claude/hooks/sync-cloud-skills.sh`, `.claude/settings.json` | `SessionStart` hook that clones the personal skills repo into `.claude/skills/` on cloud session VMs only. See `docs/technical/CLOUD_SESSIONS.md`. |

## 📂 File Tree & Purpose

### Configuration (`src/config/`)
*   `routing.ts`: Transport modes, simplification tolerances, route presets.
*   `image.ts`: Image processing constants (dimensions, thresholds).
*   `api.ts`: Radar API settings, cache TTL, rate limiting.
*   `geo.ts`: Geographic constants (earth radius, accuracy settings).
*   `site.ts`: `SITE_URL` (canonical www origin) and `SITE_NAME`.
*   `../config.ts`: Main entry point, re-exports all config modules.

### Core Logic (`src/lib/`)
*   `routeGenerator.ts`: **CRITICAL**. The "brain" that finds the route (client-side wrapper).
*   `radarService.ts`: **CRITICAL**. Server-side service that proxies Radar API calls. Includes route caching.
*   `rateLimit.ts`: Rate limiting helper using Upstash Redis.
*   `geoUtils.ts`: **CRITICAL**. Math heavy. Handles coordinate geometry.
*   `routeQuality.ts`: Route measurement metrics. Pure, no I/O.
*   `routeCleanup.ts`: Out-and-back spur removal. Pure, no I/O.
*   `waterGeometry.ts`: Water polygon queries. Pure, no I/O.
*   `riverCrossing.ts`: Bridge selection and river crossing repair. Pure, no I/O.
*   `overpassService.ts`: OSM water and bridge fetching, with Redis caching and a hedged race across fallback Overpass instances (`queryWithFallback`).
*   `redisClient.ts`: Shared Upstash Redis client. Returns null when unconfigured.
*   `apiRequest.ts`: Request-body validation for the API routes: `readJsonObject`, `isCoordinateList`, `badRequest`. Malformed requests get a 400 and stay out of Sentry.
*   `routeErrors.ts`: `NoRouteError`, the `code` the directions endpoint returns with a failure, and the client's `RouteRequestError`.
*   `imageProcessingCore.ts`: **CRITICAL**. Platform-agnostic shape extraction algorithms (Otsu, boundary tracing).
*   `imageProcessing.ts`: **CRITICAL**. Browser wrapper for image processing (uses Canvas API + core).
*   `gpxGenerator.ts`: Utility for file export.
*   `shareImageGenerator.ts`: Branded image generation for social sharing. Uses `leaflet-image` + Canvas API.
*   `analytics.ts`: Type-safe PostHog analytics wrapper. See Analytics Events below.
*   `posthogClient.ts`: Idempotent `initPostHog()`, called before every capture because PostHog drops events captured before init. Also `isLocalhost()`.
*   `seo.ts`: Localized URLs, canonical/hreflang alternates and page metadata. Pure, no I/O.
*   `sentryDataCollection.ts`: The Sentry `dataCollection` policy shared by the three Sentry configs. Must list every category.

### Infrastructure (root)
*   `src/middleware.ts`: i18n routing only. Keep it in `src/`, next to `app/`. Placed in the repo root, `next dev` ignores it and `/` is a 404. Upgrades next-intl's `/en/*` prefix-strip redirect to 308. Its matcher skips `/api`, `_next`, `_vercel`, the Sentry tunnel `/monitoring` (see `next.config.ts`), the generated icons and every path with a dot (`robots.txt`, `sitemap.xml`, static files, bot probes). Each middleware run bills Vercel Active CPU.
*   `instrumentation-client.ts`: Client-side Sentry initialization. Must use this filename —
    Turbopack builds ignore the older `sentry.client.config.ts`.
*   `src/instrumentation.ts` (in `src/`, not the root): Loads the server/edge Sentry config via `register()` and reports request errors via `onRequestError` (the SDK's `captureRequestError`, which flushes before the function is suspended). Next.js only picks it up next to the app dir (`src/app`); at the root it was left out of Vercel's server functions and server-side Sentry never started.
*   `sentry.server.config.ts`: Server-side Sentry initialization.
*   `sentry.edge.config.ts`: Edge runtime Sentry initialization.
*   `next.config.ts`: Next.js config wrapped with Sentry (`withSentryConfig` from `@sentry/nextjs/config`).
*   `shims/fast-glob/`: Stands in for `fast-glob` under `@next/eslint-plugin-next` (via `package.json` `overrides`), on top of `tinyglobby`, so the unpatched `braces` advisory stays out of the tree. See `docs/technical/DEV_SETUP.md` ("CI fails with a security audit advisory").

### Analytics (`src/lib/`, `src/components/`)
*   `analytics.ts`: Type-safe event tracking with localhost protection and timing utilities.
*   `PostHogProvider.tsx`: PostHog initialization and pageview tracking for App Router.
*   `SupportButton.tsx`: Client component for Buy Me a Coffee with analytics tracking.

### Documentation (`docs/`)
*   `README.md`: Documentation index and overview.
*   `features/`: Feature-specific documentation (user-facing features).
*   `technical/`: Technical documentation (architecture, testing, debugging).

### Tests (`tests/`)
*   `routeAccuracy.test.ts`: End-to-end route accuracy against live Radar. Skipped unless `RUN_LIVE_ROUTE_TESTS=1`.
*   `integration/riverScenarios.test.ts`: Route quality across the scenario matrix, replayed from recorded Radar responses. Offline and deterministic.
*   `live/riverScenarios.live.test.ts`: The same scenarios against live Radar, to catch upstream drift. Gated by `RUN_LIVE_ROUTE_TESTS=1`.
*   `capture/captureFixtures.test.ts`: Records Radar responses. Gated by `CAPTURE_FIXTURES=1`, run via `npm run fixtures:routes`.
*   `capture/captureWater.test.ts`: Records OSM water and bridges from Overpass. Same gate.
*   `utils/mockOverpass.ts`: Serves committed OSM fixtures in place of live Overpass calls.
*   `fixtures/scenarios.ts`: The scenario matrix — shape, place, and mode per case.
*   `fixtures/baseline.json`: Committed route quality metrics per scenario. Refresh with `npm run test:baseline`.
*   `fixtures/radar/`, `fixtures/water/`: Recorded Radar responses and OSM water/bridge geometry.
*   `utils/shapes.ts`: Deterministic parametric shapes (heart, star, circle, square).
*   `utils/routeMeasurement.ts`: Shared scenario measurement for the offline and live suites.
*   `utils/routeInvariants.ts`: What a good route is, checked both ways per scenario.
*   `utils/pathBuilders.ts`: Paths with exactly known spacing for the geometry unit suites.
*   `unit/`: Unit tests for pure functions in `src/lib/`.
    *   `gpxGenerator.test.ts`: GPX XML generation tests.
    *   `geoUtils.test.ts`: Distance, route length, simplification tests.
    *   `imageProcessingCore.test.ts`: Otsu algorithm, boundary tracing tests.
    *   `shareImageGenerator.test.ts`: Mobile detection, platform URL tests.
    *   `radarService.test.ts`: Coordinate hashing tests.
    *   `rateLimit.test.ts`: Rate limiting logic tests.
    *   `apiRequest.test.ts`: `readJsonObject` (400 for malformed or non-object JSON), `isCoordinateList`, `badRequest`.
    *   `apiRateLimit.test.ts`: `withRateLimit` wrapper: headers on allowed requests, 429 + Sentry warning on blocked ones.
    *   `middleware.test.ts`: Middleware matcher (API, Sentry tunnel, dotted paths and static assets excluded), handler routing, and the 308 `/en` prefix strip.
    *   `instrumentation.test.ts`: `src/instrumentation.ts` stays in `src/` (no root copy), `register()` loads the server or edge config per runtime, and `onRequestError` is the SDK's `captureRequestError`.
    *   `sentryConfig.test.ts`: The client/server/edge Sentry configs set `environment` from `NEXT_PUBLIC_VERCEL_ENV` and stay disabled locally (`development`) but enabled on preview and production. The client config drops browser-extension errors (ROUTISTA-5), checked through the SDK's real event filter. All three pass the shared `dataCollection` policy, which must list every category. All three turn off `attachStacktrace`.
    *   `nextConfig.test.ts`: `next.config.ts` keeps server code unminified (`experimental.turbopackMinify.server: false`).
    *   `messages.test.ts`: All `messages/*.json` files have the same keys.
    *   `seo.test.ts`: Localized URLs, canonical/hreflang alternates, page metadata.
    *   `sitemap.test.ts`: Sitemap entries and robots rules.
    *   `routeGenerator.test.ts`: Route generation client tests.
    *   `routeProgress.test.ts`: NDJSON stream parsing and delayed notice.
    *   `radarFixtures.test.ts`: fixture replay matching (tolerates float noise between Node versions).
    *   `utils.test.ts`: Utility function tests.
    *   `analytics.test.ts`: Analytics service tests (tracking, localhost, timing).
    *   `nightlyRules.test.ts`: What the nightly job may merge, whose answers it accepts, when a Sentry issue or an `npm audit` warning returns.
    *   `nightlyDeploy.test.ts`: The nightly job requests a deployment Vercel missed, and rolls back only what may be live.
    *   `fastGlobShim.test.ts`: The ESLint plugin resolves `fast-glob` to `shims/fast-glob`, and literal directories aren't expanded.
*   `integration/exampleImages.test.ts`: Every built-in example image yields a usable shape.
*   `components/`: Component tests using React Testing Library.
    *   `AboutPage.test.tsx`: Every entry in the feature list has a dark mode text color.
    *   `CreateClient.test.tsx`: The create wizard: both variants, error messages, image URL cleanup, GPX download.
    *   `ImageUpload.test.tsx`: File upload, drag-drop, preview tests.
    *   `ModeSelector.test.tsx`: Transport mode selection tests.
    *   `ShapeEditor.test.tsx`: Undo, clear, adding points, save/cancel; Undo matches Replay's `slowClickIgnoreSelectors` (ROUTISTA-B).
    *   `ShareModal.test.tsx`: Social sharing modal tests.
    *   `StravaButton.test.tsx`: Manual export flow tests (GPX download + opens Strava import page).
*   `api/`: API route tests.
    *   `radar-autocomplete.test.ts`: Autocomplete endpoint: results, 400 for a bad query or body (not sent to Sentry), 500 + Sentry for Radar failures.
    *   `radar-directions.test.ts`: Directions endpoint: results, 400 for a bad body or `coordinates` (not sent to Sentry), 500 + Sentry for Radar failures.
*   `utils/nodeImageProcessing.ts`: Node.js wrapper for image processing (uses Sharp + core).
*   `e2e/`: Playwright scripts run by hand against a deployment. See `docs/technical/AUTOMATED_TESTING.md`.

### Components (`src/components/`)
*   `CreateClient.tsx`: **CRITICAL**. The main page logic. Has UI variant conditional rendering.
*   `ImageUpload.tsx`: Drag-and-drop UI.
*   `AreaSelector.tsx`: Interactive map for area picking. Mode props optional (variant B).
*   `ResultMap.tsx`: Final output display. Exposes `getMap()` ref for sharing.
*   `ModeSelector.tsx`: Walking/Cycling/Driving cards. Used in variant A only.
*   `ShareModal.tsx`: Social sharing UI. Platform selection, copy/download/share actions.
*   `StravaButton.tsx`: Export-to-Strava button. Manual flow: downloads GPX + opens Strava's route-import page.
*   `ABTestProvider.tsx`: UI variant context provider. See `docs/features/UI_VARIANTS.md`.
*   `SupportButton.tsx`: Buy Me a Coffee button with analytics tracking.

### Pages (`src/app/`)
*   `[locale]/create/page.tsx`: Wrapper for `CreateClient`.
*   `[locale]/about/page.tsx`: About page.
*   `[locale]/page.tsx`: Landing page.
*   `sitemap.ts`, `robots.ts`: Crawler files at the app root (outside `[locale]`).

Every page exports `generateMetadata` via `getPageMetadata` (`src/i18n/pageMetadata.ts`).

## 📊 Analytics Events

The following custom events are tracked via PostHog (see `src/lib/analytics.ts`):

| Event | Trigger Location | Properties |
| :--- | :--- | :--- |
| `wizard_started` | `CreateClient.tsx` mount | - |
| `shape_selected` | Image upload, example select, shape draw | `source`, `point_count` |
| `area_selected` | Generate button click | `radius_meters`, `transport_mode` |
| `generation_request` | Start of route generation | `point_count`, `radius_meters`, `transport_mode` |
| `generation_result` | Route generation complete | `status`, `latency_ms`, `route_length_km?`, `accuracy_percent?`, `error_message?` |
| `gpx_exported` | Download button click | `route_length_km`, `accuracy_percent`, `transport_mode` |
| `social_share` | Share modal actions | `platform`, `action` |
| `support_click` | Buy Me a Coffee button | `location` |

**Note**: Events are skipped on localhost to keep production data clean.

## 🤖 Agent Instructions

### Testing & Automation
*   **NEVER** try to interact with the OS file picker.
*   **ALWAYS** use the hidden test controls in `CreateClient.tsx` for image uploads.
*   **USE** `window.__routistaTestHelpers.loadTestImage()` or `loadImageFromDataURL()`.
*   **REFER** to `docs/technical/TESTING_STRATEGY.md` for the full testing guide.

### Architecture
*   **Data Flow**: Image -> Points (0-1) -> Scaled Geo Points (Lat/Lng) -> Route (LineString).
*   **State**: Local state in `CreateClient.tsx` drives the wizard.

### Context7 MCP - Up-to-date Library Docs
Use Context7 MCP for current documentation on project dependencies:

| Library | Context7 ID | Use Case |
| :--- | :--- | :--- |
| next-intl | `/amannn/next-intl` | i18n, useTranslations, App Router i18n |
| Leaflet | `/leaflet/leaflet` | Map rendering, markers, events |
| Next.js | `/vercel/next.js` | App Router, server components |
| Tailwind CSS | `tailwindcss.com/docs` | Utility classes, config |
| Lucide | `/lucide-icons/lucide` | Icon names, React usage |

**Usage**: `mcp_context7_get-library-docs` with `context7CompatibleLibraryID` and `topic`.

## 📚 Documentation Structure

### Feature Documentation (`docs/features/`)
User-facing feature descriptions with implementation details:

| Document | Feature |
| :--- | :--- |
| `IMAGE_UPLOAD.md` | Image upload, shape extraction |
| `AREA_SELECTION.md` | Map-based location selection |
| `TRANSPORT_MODES.md` | Walking, cycling, driving modes |
| `ROUTE_GENERATION.md` | Shape-to-route matching algorithm |
| `ROUTE_EXPORT.md` | GPX download functionality |
| `SHARE.md` | Social media sharing |
| `STRAVA_INTEGRATION.md` | Strava export via manual GPX import |
| `UI_VARIANTS.md` | A/B test variants configuration |

### Technical Documentation (`docs/technical/`)
Architecture and developer guides:

| Document | Purpose |
| :--- | :--- |
| `DEV_SETUP.md` | **Start here** - Complete dev environment setup |
| `ARCHITECTURE.md` | System overview, data flow, infrastructure |
| `TESTING_STRATEGY.md` | Test pyramid, coverage requirements, browser automation |
| `DEBUGGING.md` | Console logs, troubleshooting |
| `CONTEXT_MAP.md` | This file - concept-to-file mapping |
| `CLOUD_SESSIONS.md` | Personal skills in cloud sessions: the SessionStart hook, its setup, and why a hook |
| `NIGHTLY_MAINTENANCE.md` | The nightly maintenance job: answering, pausing, merge rules, setup |
