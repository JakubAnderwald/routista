# Debugging Guide

## Console Logging

The application includes comprehensive logging to track the shape-to-route pipeline. Open browser DevTools (F12) → Console to see logs.

### Log Prefixes

| Prefix | Source File | What It Shows |
|--------|-------------|---------------|
| `[extractShapeFromImage]` | `imageProcessing.ts` | Image processing, boundary tracing, uniform point sampling |
| `[geoUtils]` | `geoUtils.ts` | Geo coordinate simplification (Douglas-Peucker) |
| `[RadarService]` | `radarService.ts` | API calls, chunking, route stitching |
| `[CreateClient]` | `CreateClient.tsx` | Overall flow, input/output stats |

### Typical Log Flow

```
[extractShapeFromImage] Found component 1 with 2847 boundary points at 45,120
[extractShapeFromImage] Found 1 total component(s)
[extractShapeFromImage] Combined path has 2847 points
[extractShapeFromImage] Sampled 151 points (requested: 150)

[CreateClient] Starting route generation...
[CreateClient] Input: 151 shape points, center: [51.5050, -0.0900], radius: 2000m, mode: cycling-regular
[CreateClient] Scaled to 151 geo points

[geoUtils] simplifyPoints: 151 → 118 points (closed: true, tolerance: 0.0001 → 0.000005)

[RadarService] Simplification: 151 → 118 points (tolerance: 0.0001, mode: cycling-regular)
[RadarService] Routing 45 waypoints in 5 chunk(s)
[RadarService] Processing chunk 1/5 with 11 points
[RadarService] Processing chunk 2/5 with 11 points
...
[RadarService] Route generated: 1247 route points, 8.45km, 28min

[CreateClient] Route complete: 8.45km, 87% accuracy
```

### Diagnosing Poor Accuracy

If accuracy is low (< 80%), check the logs for:

1. **Over-simplification**: Look at point counts through the pipeline
   - `extractShapeFromImage`: Should output ~151 points (150 + 1 to close loop)
   - `geoUtils simplifyPoints`: Should preserve at least 50% of input points
   - If points drop to < 10, the shape is being over-simplified

2. **Shape type detection**: Check "closed loop" vs "open shape"
   - Closed shapes (stars, hearts) get stricter simplification tolerance
   - Open shapes (letters, symbols) also get strict tolerance (fixed in issue #5)

3. **Chunk failures**: Check if all chunks process successfully
   - Missing chunks will cause gaps in the route

### Example: Debugging Issue #5 (Poor Accuracy)

The issue showed 70% accuracy for an open shape. Logs revealed:
```
[geoUtils] simplifyPoints: 45 → 3 points (closed: false, tolerance: 0.0005 → 0.0005)
```
The problem: Open shapes weren't getting adjusted tolerance, causing over-simplification to just 3 points. Fixed by applying tolerance/10 to open shapes.

## Radar API

### Mocking Responses
The `radarService.ts` file returns a mock response if no Radar API key is configured.
- **To enable mocking:** Remove `NEXT_PUBLIC_RADAR_LIVE_PK` and `NEXT_PUBLIC_RADAR_TEST_PK` from `.env.local`
- **Mock behavior:** Returns a straight line connecting the input points (as if flying) instead of following roads.

### Common API Issues
- **429 Too Many Requests:** The free tier has limits. Wait a minute or check your Radar dashboard.
- **No route found (`code: "no-route"`):** Points may be too far apart or in non-navigable areas. Try a different location or transportation mode.
- **Skipped waypoints:** `[RadarService] Skipped 1 of 140 waypoint(s) Radar could not reach` means the route left out up to 10% of the shape and the user was told.
- **Chunk failures:** Any other chunk failure fails the entire route, a `5xx` after one more try. Check console for specific error messages.

## Caching (Upstash Redis)

### Cache Logs
Look for these log messages in Vercel logs or local console:

| Log Message | Meaning |
|-------------|---------|
| `[RadarService] Cache HIT for key: ...` | Route served from cache (no API call) |
| `[RadarService] Cache MISS for key: ...` | Route not cached, calling Radar API |
| `[RadarService] Cached result with key: ...` | Successfully stored route in cache |
| `[RadarService] Redis not configured...` | No Redis env vars, caching disabled |

### Cache Key Format
```
route:{mode}:{hash}
```
- `mode`: `foot-walking`, `cycling-regular`, or `driving-car`
- `hash`: djb2 hash of coordinates (5 decimal precision)

### Debugging Cache Issues
1. **Cache not working locally:** Pull env vars with `npx vercel env pull .env.local`
2. **Same route not caching:** Coordinates must match exactly (5 decimal places)
3. **Check Redis directly:** Use Upstash console to inspect keys

## Rate Limiting

### Rate Limit Logs
| Log Message | Meaning |
|-------------|---------|
| `[RateLimit] ALLOWED: {count}/{limit}` | Request allowed |
| `[RateLimit] BLOCKED: {count}/{limit}` | Request blocked (429 returned) |
| `[RateLimit] Redis not configured...` | No Redis, rate limiting disabled |

### Testing Rate Limits
Make 11 requests in 1 minute from the same IP. The 11th should return:
```json
{
  "error": "Too many requests",
  "message": "Rate limit exceeded. Please try again later.",
  "retryAfter": 1234567890
}
```

## Sentry Error Tracking

### Verifying Sentry Works
Sentry only reports from Vercel deployments (see below), so verify on a preview URL, not on localhost:
1. Check Sentry dashboard for "Session Started" events after page load
2. Trigger an error (e.g., generate route with bad params)
3. Check Sentry Issues for the error with stack trace

To check the **server** SDK specifically, trip the rate limiter from one machine and look for
its warning. Browser events alone do not prove the server side works. This needs a deployment
with Redis, which in practice means **production**: Preview has no Redis by design (see
`DEV_SETUP.md`), so its rate limiter is off and this probe can never get a `429` there. It
also uses up the per-IP limit for everyone behind your IP (an office or home NAT) for about a
minute, so run it when nobody else on that network is using the app.

```bash
for i in $(seq 1 11); do
  curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
    --data '{}' <deployment>/api/radar/directions
done
```
The `{}` body fails validation with a `400` before Radar is called, so this costs no Radar
quota. The limit is 10 requests per minute per IP: the 11th returns `429` and should create a
`Rate limit exceeded` warning with `runtime.name: node` (see below). Never getting a `429` means
either the deployment has no Redis (a Preview, or production with Redis down: the limiter
fails open and logs `[RateLimit] Redis not configured` or `Redis error, allowing request`), or
your requests leave from rotating IPs (some proxies, VPNs and cloud sandboxes do this; the
`X-RateLimit-Remaining` header then keeps resetting to 9). Events are sent asynchronously, so
give it a few minutes. If the `429` arrives but the warning still never shows up, and other
server-side events (`runtime.name: node`) are missing too, the server SDK
is not reporting. Either `register()` is not running (check that `src/instrumentation.ts` still
sits next to `src/app`), or `sentry.server.config.ts` is not sending (check
`NEXT_PUBLIC_SENTRY_DSN`, and that `enabled` is true for that deployment's
`NEXT_PUBLIC_VERCEL_ENV`).

Malformed requests (invalid JSON, a body that is not an object, bad `coordinates` or `mode`) get a `400`
and are deliberately not reported, so they cannot serve as a probe.

### Rate Limit Blocks in Sentry
Blocked requests appear as warnings with level "warning" and message "Rate limit exceeded". Check `extra` for the path and bucket. The client's IP is deliberately left out.

### Browser-Extension Errors Are Dropped
The client SDK drops errors raised by browser extensions before sending them. These are content scripts running inside our page, such as Safari's "Invalid call to runtime.sendMessage(). Tab not found." (ROUTISTA-5). The lists are `ignoreErrors` (messages) and `denyUrls` (extension script URLs) in `instrumentation-client.ts`. If a new extension message shows up in Sentry, add a pattern there and a case to `tests/unit/sentryConfig.test.ts`. Don't add a pattern broad enough to swallow our own errors.

### Rage Clicks on Buttons That Only Change an SVG
Replay hides SVG contents (`blockAllMedia`), so fast clicks on a button that only updates an SVG are reported as a rage click even when the button works (ROUTISTA-B, the shape editor's Undo). Add such a button's `data-testid` to `slowClickIgnoreSelectors` in `instrumentation-client.ts`.

### Sentry Is Off Locally
The SDK is disabled whenever the environment is `development`: off-Vercel, where `NEXT_PUBLIC_VERCEL_ENV` is absent, and under `vercel dev`. This holds even with `NEXT_PUBLIC_SENTRY_DSN` in `.env.local`. The org is on Sentry's Free plan, so local events and replays would use up the same monthly quota as real traffic.

## Visualization

### Debugging Shape Alignment
When debugging accuracy issues, it helps to see what the algorithm sees:
- **Original Shape:** Rendered as a semi-transparent overlay (usually red/blue) on the map.
- **Matched Route:** Rendered as a solid line (usually blue/purple).
- **Discrepancies:** Look for areas where the route takes a long detour. This usually indicates a lack of roads in that specific area.

## Testing Geometric Functions
The core logic in `src/lib/geoUtils.ts` is pure and can be tested without the browser.
- Run `npm test` to execute the Vitest suite.
- Add new test cases in `tests/` if you encounter edge cases.

## Point Sampling and Simplification

The pipeline uses uniform sampling followed by Douglas-Peucker simplification:

1. **Image Processing** (`imageProcessing.ts`): Uniform sampling with `numPoints` parameter
   - Samples evenly-spaced points along the traced boundary
   - Default: 150 points (configurable)
   - Ensures consistent point count regardless of boundary complexity

2. **Geo Coordinates** (`radarService.ts` via `geoUtils.ts`): Douglas-Peucker algorithm
   - Mode-specific tolerances (in degrees):
     - `driving-car`: 0.0004° (~30-45m)
     - `cycling-regular`: 0.0001° (~7-11m)
     - `foot-walking`: 0.00005° (~4-6m)
   - Additional adjustment in `simplifyPoints`:
     - Closed loops: tolerance / 20
     - Open shapes: tolerance / 10

