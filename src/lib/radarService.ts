import { simplifyPoints, calculateDistance } from "./geoUtils";
import { edgeLengths, pathLengthMeters, RouteLegSummary } from "./routeQuality";
import { removeSpurs, spurCleanupOptionsFor } from "./routeCleanup";
import {
    BoundingBox,
    boundingBoxAreaSqKm,
    boundingBoxOf,
    buildWaterIndex,
    WaterIndex,
} from "./waterGeometry";
import { BridgeIndex, buildBridgeIndex, dropFerryWaypoints, planCrossings, repairWaterLegs } from "./riverCrossing";
import { getWaterAndBridges } from "./overpassService";
import type { RouteProgressCallback } from "./routeProgress";
import { getRedisClient } from "./redisClient";
import { NoRouteError } from "./routeErrors";
import { FeatureCollection, Feature } from "geojson";
import * as Sentry from "@sentry/nextjs";
import {
    SIMPLIFICATION_TOLERANCES,
    MODE_TO_RADAR,
    TransportMode
} from "@/config";
import { RADAR_API, CACHE, GEO, RIVER_CROSSING, ROUTE_QUALITY } from "@/config";

export interface RouteGenerationOptions {
    coordinates: [number, number][];
    mode: string;
}

export interface RadarAddress {
    latitude: number;
    longitude: number;
    formattedAddress: string;
}

export interface AutocompleteResponse {
    addresses: RadarAddress[];
}

/**
 * Creates a hash string from coordinates array for cache key generation.
 * Uses a simple but effective hash that captures coordinate precision.
 * @internal Exported for testing purposes
 */
export function hashCoordinates(coordinates: [number, number][]): string {
    // Round to 5 decimal places (~1m precision) and create a stable string representation
    const coordString = coordinates
        .map(([lat, lng]) => `${lat.toFixed(5)},${lng.toFixed(5)}`)
        .join('|');
    
    // Simple hash function (djb2 algorithm)
    let hash = 5381;
    for (let i = 0; i < coordString.length; i++) {
        hash = ((hash << 5) + hash) + coordString.charCodeAt(i);
        hash = hash & hash; // Convert to 32bit integer
    }
    return Math.abs(hash).toString(36);
}

/**
 * Radar returns a `legs` array with one entry per consecutive waypoint pair.
 * This turns those into the compact per-leg summaries attached to the route
 * under `features[0].properties.legs`, used for route quality diagnostics.
 *
 * Chunks overlap by design, so the same leg can arrive twice; the first
 * summary for a given index wins.
 *
 * @param legs - Raw `legs` array from a Radar directions response.
 * @param chunkStart - Index in `waypoints` of the chunk's first point.
 * @param waypoints - The full waypoint list the route was requested for.
 * @param into - Map to accumulate summaries into, keyed by leg start index.
 * @param paths - Map to accumulate leg geometry into, keyed the same way.
 */
function collectLegSummaries(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    legs: any[] | undefined,
    chunkStart: number,
    waypoints: [number, number][],
    into: Map<number, RouteLegSummary>,
    paths?: Map<number, [number, number][]>
): void {
    if (!Array.isArray(legs)) return;

    legs.forEach((leg, offset) => {
        const index = chunkStart + offset;
        if (into.has(index)) return;

        const from = waypoints[index];
        const to = waypoints[index + 1];
        if (!from || !to) return;

        const points: [number, number][] = (leg?.geometry?.coordinates ?? []).map(
            ([lng, lat]: [number, number]) => [lat, lng] as [number, number]
        );
        const edges = edgeLengths(points);
        paths?.set(index, points);

        into.set(index, {
            index,
            straightMeters: calculateDistance(from, to),
            routedMeters: leg?.distance?.value ?? 0,
            maxEdgeMeters: edges.length === 0 ? 0 : Math.max(...edges),
            points: points.length,
        });
    });
}

/**
 * Splits waypoints into chunks small enough for one Radar request.
 *
 * Consecutive chunks share exactly one waypoint, which is the point stitching
 * later drops. Sharing two — as this did before — made the router travel the
 * boundary leg twice and left a jump between the duplicates, adding a spurious
 * out-and-back at every chunk boundary.
 *
 * @param waypoints - Waypoints to route, as `[lat, lng]`.
 * @returns Chunks with their start index in `waypoints`.
 * @internal Exported for testing purposes
 */
export function chunkWaypoints(waypoints: number[][]): { start: number; points: number[][] }[] {
    const chunkSize = RADAR_API.chunkSize;
    const chunks: { start: number; points: number[][] }[] = [];

    for (let start = 0; start < waypoints.length - 1; start += chunkSize) {
        const end = Math.min(start + chunkSize + 1, waypoints.length);
        chunks.push({ start, points: waypoints.slice(start, end) });
    }

    // A trailing chunk of one point is not a route; fold it into its
    // predecessor, which stays well inside Radar's 25-waypoint limit.
    const last = chunks[chunks.length - 1];
    if (chunks.length > 1 && last.points.length < 2) {
        chunks.pop();
        chunks[chunks.length - 1].points.push(...last.points);
    }

    return chunks;
}

/** One routing pass: the stitched route plus the per-leg detail behind it. */
interface RoutedWaypoints {
    /** The waypoints the route visits: the requested ones without the skipped ones. */
    waypoints: [number, number][];
    /** How many requested waypoints were left out because Radar could not reach them. */
    skipped: number;
    features: Feature[];
    /** Stitched geometry as GeoJSON `[lng, lat]`. */
    coordinates: number[][];
    /** Per-leg detail; `index` counts in `waypoints`. */
    legs: RouteLegSummary[];
    /** Routed geometry per leg as `[lat, lng]`, keyed by leg start index. */
    legPaths: Map<number, [number, number][]>;
    distance: number;
    duration: number;
}

/** How Radar words a 400 for points it cannot connect. Both were seen in production. */
const NO_ROUTE_ANSWER = /route not found|could not route between/i;

/** The parts of a Radar directions route this service reads. */
interface RadarRoute {
    distance?: { value?: number };
    duration?: { value?: number };
    geometry: { type: "LineString"; coordinates: number[][] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    legs?: any[];
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Asks Radar for one route through the given points.
 *
 * A 5xx answer is tried once more after a short pause, since it may be temporary.
 *
 * @param points - Up to 25 waypoints as `[lat, lng]`.
 * @param radarMode - Radar's mode name (`foot`, `bike`, `car`).
 * @param apiKey - Radar API key.
 * @param mayRetry - Asked before the second try, for callers that limit their requests.
 * @returns Radar's route, always with geometry.
 * @throws NoRouteError when Radar has no route through these points.
 */
async function requestDirections(
    points: [number, number][],
    radarMode: string,
    apiKey: string,
    mayRetry: () => boolean = () => true
): Promise<RadarRoute> {
    const url = new URL('https://api.radar.io/v1/route/directions');
    // Pipe-delimited lat,lng pairs
    url.searchParams.append('locations', points.map(([lat, lng]) => `${lat},${lng}`).join('|'));
    url.searchParams.append('mode', radarMode);
    url.searchParams.append('geometry', 'linestring'); // Get GeoJSON LineString
    url.searchParams.append('units', 'metric');

    const send = () => fetch(url.toString(), {
        method: "GET",
        headers: {
            "Authorization": apiKey
        },
        signal: AbortSignal.timeout(RADAR_API.directionsTimeoutMs),
    });

    let response = await send();
    if (response.status >= 500 && mayRetry()) {
        console.warn(`[RadarService] Radar answered ${response.status}, trying once more`);
        await pause(RADAR_API.serverErrorRetryDelayMs);
        response = await send();
    }

    if (!response.ok) {
        const errorText = await response.text();
        console.error(`[RadarService] Radar API Error: ${response.status} ${response.statusText} - ${errorText}`);
        if (NO_ROUTE_ANSWER.test(errorText)) throw new NoRouteError();
        throw new Error(`Radar API Error: ${response.status} ${response.statusText} - ${errorText}`);
    }

    const data = await response.json();
    const route = data.routes?.[0];
    if (!route?.geometry?.coordinates?.length) throw new NoRouteError();
    return route;
}

/**
 * Routes a waypoint list through the Radar directions API, in chunks.
 *
 * When Radar has no route for a chunk, the waypoints it cannot reach are searched for and
 * left out, and the route goes on from the last one it reached to the next. The gap is
 * always routed, never joined with a straight line passed off as a route.
 *
 * @param waypoints - Waypoints as `[lat, lng]`.
 * @param radarMode - Radar's mode name (`foot`, `bike`, `car`).
 * @param apiKey - Radar API key.
 * @param maxSkipped - How many waypoints may be left out. With 0, the first chunk without a
 *   route fails the pass, at no extra requests.
 * @returns The stitched route, its per-leg detail and the waypoints it visits.
 * @throws NoRouteError when more than `maxSkipped` waypoints are unreachable, or finding them
 *   takes more than `RADAR_API.maxSkipSearchRequests` requests.
 */
async function routeWaypoints(
    waypoints: [number, number][],
    radarMode: string,
    apiKey: string,
    maxSkipped = 0
): Promise<RoutedWaypoints> {
    const chunks = chunkWaypoints(waypoints);
    console.log(`[RadarService] Routing ${waypoints.length} waypoints in ${chunks.length} chunk(s)`);

    const visited: [number, number][] = [];
    const features: Feature[] = [];
    const legSummaries = new Map<number, RouteLegSummary>();
    const legPaths = new Map<number, [number, number][]>();
    let distance = 0;
    let duration = 0;
    let skipped = 0;
    let searchRequests = 0;
    /** Points left out since the last routed stretch, also across chunks. */
    let skippedInRow = 0;

    /** Appends a routed stretch. Its first point is the last visited one, except at the start. */
    const append = (points: [number, number][], route: RadarRoute) => {
        skippedInRow = 0;
        const start = Math.max(0, visited.length - 1);
        visited.push(...(visited.length === 0 ? points : points.slice(1)));

        const stretch = { distance: route.distance?.value || 0, duration: route.duration?.value || 0 };
        features.push({ type: "Feature", properties: { summary: stretch }, geometry: route.geometry });
        distance += stretch.distance;
        duration += stretch.duration;
        collectLegSummaries(route.legs, start, visited, legSummaries, legPaths);
    };

    /** The route through these points, or null when Radar has none and points may be skipped. */
    const findRoute = async (
        points: [number, number][],
        mayRetry?: () => boolean
    ): Promise<RadarRoute | null> => {
        try {
            return await requestDirections(points, radarMode, apiKey, mayRetry);
        } catch (error) {
            if (maxSkipped > 0 && error instanceof NoRouteError) return null;
            throw error;
        } finally {
            // Add a small delay to avoid rate limits
            await pause(RADAR_API.delayBetweenChunksMs);
        }
    };

    /** `findRoute` for the requests only a chunk without a route needs, which are capped. */
    const search = (points: [number, number][]) => {
        const spendRequest = () => {
            if (searchRequests >= RADAR_API.maxSkipSearchRequests) return false;
            searchRequests++;
            return true;
        };
        if (!spendRequest()) throw new NoRouteError();
        return findRoute(points, spendRequest);
    };

    // Where a closed shape ends. It moves along with the start, so the route stays a loop.
    const lastWaypoint = waypoints[waypoints.length - 1];
    let loopEnd: [number, number] | null =
        calculateDistance(waypoints[0], lastWaypoint) < GEO.closedLoopThresholdMeters ? lastWaypoint : null;

    const skip = () => {
        skippedInRow++;
        if (++skipped > maxSkipped) throw new NoRouteError();
    };

    /**
     * Leaves out the unreachable points at the start of the route, where the first leg has none.
     *
     * A failed leg does not say which of its ends is unreachable. So this looks for the first leg
     * that works, and then tries each point before it against one that is known to be reachable.
     */
    const dropUnreachableStart = async (points: [number, number][]) => {
        let first = 1;
        while (first < points.length - 1 && !(await search(points.slice(first, first + 2)))) first++;
        if (first >= points.length - 1) throw new NoRouteError();

        let kept = points.slice(first);
        for (let i = first - 1; i >= 0; i--) {
            // The leg to its direct neighbour already failed.
            const failed = kept[0] === points[i + 1] || !(await search([points[i], kept[0]]));
            if (failed) skip();
            else kept = [points[i], ...kept];
        }

        if (loopEnd && kept[0] !== points[0]) {
            if (kept.at(-1) === loopEnd) kept[kept.length - 1] = kept[0];
            loopEnd = kept[0];
        }
        skippedInRow = 0; // The first leg of `kept` works, so no gap is open.
        return kept;
    };

    /** Leads a loop back to its start when the point that closed it was skipped. */
    const closeLoop = async () => {
        if (!loopEnd || visited.at(-1) === loopEnd) return;
        const points = [visited[visited.length - 1], visited[0]];
        const route = await search(points);
        if (route) append(points, route);
    };

    /**
     * Halves points that have no route together until the longest routable start of them is known.
     * Returns its route and last index, or null when not even the first leg has one.
     * `firstLeg` is the route of the first leg, if it is known already.
     */
    const longestStretch = async (points: [number, number][], firstLeg: RadarRoute | null) => {
        let best = firstLeg && { end: 1, route: firstLeg };
        let end = best?.end ?? 0;
        let blocked = points.length - 1;
        while (blocked - end > 1) {
            const middle = Math.floor((end + blocked) / 2);
            const route = await search(points.slice(0, middle + 1));
            if (route) {
                end = middle;
                best = { end, route };
            } else {
                blocked = middle;
            }
        }
        return best;
    };

    /** Leaves out points, one request each, until one can be reached from the first, and goes there. */
    const crossGap = async (points: [number, number][]) => {
        let rest = points;
        while (rest.length > 1) {
            const leg = await search(rest.slice(0, 2));
            if (leg) {
                append(rest.slice(0, 2), leg);
                return rest.slice(1);
            }
            skip();
            rest = [rest[0], ...rest.slice(2)];
        }
        return rest;
    };

    /**
     * Routes one chunk, leaving out the points Radar cannot reach.
     * Returns the point the next chunk starts from.
     */
    const routeChunk = async (chunk: [number, number][]): Promise<[number, number]> => {
        let rest = chunk;
        let route = await findRoute(rest);

        while (!route) {
            // Two skipped points in a row suggest a lake or a closed area, where halving would cost
            // several requests for every further point. After a single one, the next unreachable
            // point is more likely further on, and halving is cheaper.
            let firstLeg: RadarRoute | null = null;
            if (skippedInRow >= 2 && rest.length > 2) {
                firstLeg = await search(rest.slice(0, 2));
                if (!firstLeg) {
                    skip();
                    rest = await crossGap([rest[0], ...rest.slice(2)]);
                    if (rest.length < 2) return rest[0];
                    route = await search(rest);
                    continue;
                }
            }

            const stretch = await longestStretch(rest, firstLeg);
            let nextLeg: RadarRoute | null = null;
            if (stretch) {
                append(rest.slice(0, stretch.end + 1), stretch.route);
                rest = rest.slice(stretch.end);
                // The stretch as a whole can fail where this leg alone works; then skip nothing.
                nextLeg = await search(rest.slice(0, 2));
            }

            if (visited.length === 0) {
                rest = await dropUnreachableStart(rest);
            } else if (nextLeg) {
                append(rest.slice(0, 2), nextLeg);
                rest = rest.slice(1);
            } else {
                skip();
                rest = [rest[0], ...rest.slice(2)];
            }

            if (rest.length < 2) return rest[0];
            route = await search(rest);
        }

        append(rest, route);
        return rest[rest.length - 1];
    };

    let from = waypoints[0];

    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        const points = [from, ...(chunks[chunkIdx].points.slice(1) as [number, number][])];
        if (loopEnd && chunkIdx === chunks.length - 1) points[points.length - 1] = loopEnd;
        console.log(`[RadarService] Processing chunk ${chunkIdx + 1}/${chunks.length} with ${points.length} points`);

        try {
            from = await routeChunk(points);
            if (chunkIdx === chunks.length - 1) await closeLoop();
        } catch (e: unknown) {
            console.error(`[RadarService] Fetch error for chunk: ${e instanceof Error ? e.message : e}`);

            // Capture error in Sentry with context
            Sentry.captureException(e, {
                extra: {
                    service: "RadarService",
                    operation: "getRadarRoute",
                    chunkIndex: chunkIdx,
                    totalChunks: chunks.length,
                    mode: radarMode,
                    skippedWaypoints: skipped,
                }
            });

            throw e; // Re-throw to indicate a failure in route generation
        }
    }

    if (skipped > 0) {
        console.warn(
            `[RadarService] Skipped ${skipped} of ${waypoints.length} waypoint(s) Radar could not reach, ` +
            `using ${searchRequests} extra request(s)`
        );
    }

    // Stitch features into a single LineString
    const coordinates: number[][] = [];
    for (let i = 0; i < features.length; i++) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const coords = (features[i].geometry as any).coordinates as number[][];
        // Chunks share their boundary waypoint, so drop the repeated first point
        coordinates.push(...(i > 0 ? coords.slice(1) : coords));
    }

    return {
        waypoints: visited,
        skipped,
        features,
        coordinates,
        legs: Array.from(legSummaries.values()).sort((a, b) => a.index - b.index),
        legPaths,
        distance,
        duration,
    };
}

/** What the river crossing repair changed, reported under `properties`. */
interface RiverCrossingDiagnostics {
    /**
     * "no-osm-data": water data was unavailable, so waypoints beside the
     * router's ferry edges were dropped instead of being moved onto bridges.
     */
    fallback?: "no-osm-data";
    /** Waypoints the fallback dropped. */
    waypointsDropped?: number;
    waypointsInWater: number;
    crossings: number;
    unbridgedRuns: number;
    repairedLegs: number;
    bridges: string[];
}

/**
 * The area to ask OSM about: where the route actually went wrong, not the
 * whole shape.
 *
 * Every implausibly long edge is somewhere the router left the pedestrian
 * network, so a box around those covers the water that needs bridging while
 * staying far smaller than the shape for large routes. Returns null when even
 * that is too big to fetch, in which case the repair is skipped and the route
 * is returned as Radar produced it.
 *
 * @param routed - The detection pass's result.
 * @param thresholdMeters - Longest plausible edge for the mode.
 * @returns Bounding box to fetch, or null if it is not worth asking.
 */
function repairBoundingBox(
    routed: RoutedWaypoints,
    thresholdMeters: number
): BoundingBox | null {
    const suspect: [number, number][] = [];

    for (const path of routed.legPaths.values()) {
        for (let i = 0; i < path.length - 1; i++) {
            if (calculateDistance(path[i], path[i + 1]) <= thresholdMeters) continue;
            suspect.push(path[i], path[i + 1]);
        }
    }

    const bbox = boundingBoxOf(suspect, RIVER_CROSSING.dataPaddingMeters);
    if (!bbox) return null;

    const areaSqKm = boundingBoxAreaSqKm(bbox);
    if (areaSqKm > RIVER_CROSSING.maxDataAreaSqKm) {
        console.warn(
            `[RadarService] Skipping river repair: ${Math.round(areaSqKm)} km² exceeds the ` +
            `${RIVER_CROSSING.maxDataAreaSqKm} km² OSM fetch limit`
        );
        return null;
    }

    return bbox;
}

/**
 * Moves waypoints that landed in water onto bridges, when a first routing pass
 * shows signs of having used one of Radar's ferry ways.
 *
 * The detector is free: an edge longer than any real street means the router
 * travelled over water. Only then is OSM data fetched, so routes in cities
 * without this problem never pay for it, and Overpass being unavailable simply
 * leaves the route as it was.
 *
 * @param waypoints - Waypoints as routed in the first pass.
 * @param routed - The first pass's result.
 * @param mode - Transport mode.
 * @param onProgress - Told `"river-check"` just before OSM data is looked up.
 * @returns Repaired waypoints with the geometry needed for a second pass, or
 *   null when no repair is needed or possible.
 */
async function repairRiverCrossings(
    waypoints: [number, number][],
    routed: RoutedWaypoints,
    mode: TransportMode,
    onProgress?: RouteProgressCallback
): Promise<{
    waypoints: [number, number][];
    /** Absent for the no-data fallback, which has no geometry to pin bridges with. */
    water?: WaterIndex;
    bridges?: BridgeIndex;
    diagnostics: RiverCrossingDiagnostics;
    /** Set by the no-data fallback when the lookup failed rather than being skipped. */
    transient?: boolean;
} | null> {
    if (!RIVER_CROSSING.affectedModes.includes(mode)) return null;

    const threshold = ROUTE_QUALITY.longEdgeThresholdMeters[mode];
    const longest = Math.max(0, ...routed.legs.map(leg => leg.maxEdgeMeters));
    if (longest <= threshold) return null;

    console.log(
        `[RadarService] Longest edge ${Math.round(longest)}m exceeds ${threshold}m for ${mode}; checking for water`
    );

    const bbox = repairBoundingBox(routed, threshold);
    // Too big to fetch is permanent, so that route may be cached as it is.
    if (!bbox) return ferryFallback(waypoints, routed, threshold, false);

    // A cache miss can wait tens of seconds on public Overpass; let the UI say why.
    onProgress?.("river-check");
    const osm = await getWaterAndBridges(bbox);
    onProgress?.("river-check-done");
    // A failed lookup is transient: the background fill may soon have the data.
    if (!osm) return ferryFallback(waypoints, routed, threshold, true);

    const water = buildWaterIndex(osm);
    const bridges = buildBridgeIndex(osm, water);
    const plan = planCrossings(waypoints, water, bridges);

    if (plan.crossings.length === 0 && plan.unbridgedRuns === 0) return null;

    return {
        waypoints: plan.waypoints,
        water,
        bridges,
        diagnostics: {
            waypointsInWater: plan.waypointsInWater,
            crossings: plan.crossings.length,
            unbridgedRuns: plan.unbridgedRuns,
            repairedLegs: 0,
            bridges: plan.crossings.map(crossing => crossing.bridgeName ?? "unnamed"),
        },
    };
}

/**
 * The repair to use when no water data is available: drop the waypoints
 * beside the router's ferry edges, so it re-routes over a bridge.
 *
 * @param waypoints - Waypoints as routed in the first pass.
 * @param routed - The first pass's result.
 * @param threshold - Ferry-length edge threshold for the mode.
 * @param transient - Whether the data was unavailable only for now (a failed
 *   lookup), so the result must not be cached as if the repair had run.
 * @returns Reduced waypoints and diagnostics; null if nothing was dropped and
 *   the cause was permanent. With a transient cause and nothing to drop, the
 *   waypoints come back unchanged so the caller still skips the route cache.
 */
function ferryFallback(
    waypoints: [number, number][],
    routed: RoutedWaypoints,
    threshold: number,
    transient: boolean
): { waypoints: [number, number][]; diagnostics: RiverCrossingDiagnostics; transient: boolean } | null {
    const plan = dropFerryWaypoints(
        waypoints,
        routed.legPaths.values(),
        threshold,
        RIVER_CROSSING.ferryFallbackRadiusMeters
    );
    if (!plan && !transient) return null;

    if (plan) {
        console.warn(`[RadarService] No water data; dropping ${plan.dropped} waypoint(s) beside ferry edges`);
    }
    return {
        waypoints: plan?.waypoints ?? waypoints,
        transient,
        diagnostics: {
            fallback: "no-osm-data",
            waypointsDropped: plan?.dropped ?? 0,
            waypointsInWater: 0,
            crossings: 0,
            unbridgedRuns: 0,
            repairedLegs: 0,
            bridges: [],
        },
    };
}

/**
 * Reads a cached route from Redis, if Redis is configured.
 *
 * @param cacheKey - Route cache key.
 * @returns The cached route, or null on a miss, a Redis error, or no Redis.
 */
async function readCachedRoute(cacheKey: string): Promise<FeatureCollection | null> {
    const redis = getRedisClient();
    if (!redis) {
        console.log(`[RadarService] Redis not configured, proceeding without cache`);
        return null;
    }

    try {
        const cachedResult = await redis.get<FeatureCollection>(cacheKey);
        if (cachedResult) {
            console.log(`[RadarService] Cache HIT for key: ${cacheKey}`);
            return cachedResult;
        }
        console.log(`[RadarService] Cache MISS for key: ${cacheKey}`);
    } catch (cacheError) {
        // Redis error - continue without cache
        console.log(`[RadarService] Cache error, proceeding without cache: ${cacheError instanceof Error ? cacheError.message : 'unknown error'}`);
    }
    return null;
}

/**
 * Caches a route for future requests, if Redis is configured. Errors are logged, not thrown.
 *
 * @param cacheKey - Route cache key.
 * @param result - Route to store.
 */
async function writeCachedRoute(cacheKey: string, result: FeatureCollection): Promise<void> {
    const redis = getRedisClient();
    if (!redis) return;

    try {
        await redis.set(cacheKey, result, { ex: CACHE.ttlSeconds });
        console.log(`[RadarService] Cached result with key: ${cacheKey} (TTL: ${CACHE.ttlSeconds}s)`);
    } catch (cacheError) {
        // Redis error - continue without caching
        console.log(`[RadarService] Failed to cache result: ${cacheError instanceof Error ? cacheError.message : 'unknown error'}`);
    }
}

/**
 * Total length of a pass's ferry-length edges: how much of it the router
 * spent on ways no pedestrian or cyclist can use.
 */
function ferryMetersOf(routed: RoutedWaypoints, thresholdMeters: number): number {
    let total = 0;
    for (const path of routed.legPaths.values()) {
        for (let i = 0; i < path.length - 1; i++) {
            const edge = calculateDistance(path[i], path[i + 1]);
            if (edge > thresholdMeters) total += edge;
        }
    }
    return total;
}

/**
 * One re-route of a repair, or null when it failed or came back empty.
 *
 * A failed request must not cost the user the route they already have, and an
 * empty answer has no ferry edges only because it has no edges at all, so
 * neither may win against the current best.
 */
async function tryReroute(
    waypoints: [number, number][],
    radarMode: string,
    apiKey: string
): Promise<RoutedWaypoints | null> {
    let rerouted: RoutedWaypoints;
    try {
        rerouted = await routeWaypoints(waypoints, radarMode, apiKey);
    } catch (error) {
        console.warn(
            `[RadarService] Re-route failed, keeping the best route so far: ` +
            `${error instanceof Error ? error.message : "unknown"}`
        );
        return null;
    }
    const empty = rerouted.features.length === 0 || rerouted.legPaths.size === 0 || rerouted.distance <= 0;
    return empty ? null : rerouted;
}

/**
 * The no-data repair: drop waypoints beside ferry edges, re-route, and repeat
 * while each pass cuts ferry travel without making the route longer. A pass
 * that does neither is discarded, so the fallback never returns a route that
 * uses more ferry, or is longer, than the one Radar produced.
 *
 * Length is checked as well because ferry travel is not always one long
 * edge: where Radar splits a ferry way at many snapped waypoints the edges are
 * short, and dropping some waypoints can send the router on a bigger detour.
 *
 * @param waypoints - Waypoints as routed in the first pass.
 * @param routed - The first pass's result.
 * @param reduced - The first pass's waypoints with the ferry ones dropped.
 * @param diagnostics - The fallback's diagnostics, updated with the total dropped.
 * @param mode - Transport mode.
 * @param radarMode - Radar's name for the mode.
 * @param apiKey - Radar API key.
 * @returns The best waypoints and routing, with diagnostics when it helped.
 */
async function applyFerryFallback(
    waypoints: [number, number][],
    routed: RoutedWaypoints,
    reduced: [number, number][],
    diagnostics: RiverCrossingDiagnostics,
    mode: TransportMode,
    radarMode: string,
    apiKey: string
): Promise<{
    waypoints: [number, number][];
    routed: RoutedWaypoints;
    diagnostics?: RiverCrossingDiagnostics;
    /** False when the repair could not finish now but may on the next request. */
    cacheable: boolean;
}> {
    const threshold = ROUTE_QUALITY.longEdgeThresholdMeters[mode];
    let best = { waypoints, routed, ferryMeters: ferryMetersOf(routed, threshold) };
    const original = best;
    let candidate: [number, number][] | null = reduced === waypoints ? null : reduced;
    let cacheable = true;

    for (let pass = 0; candidate && pass < RIVER_CROSSING.maxRepairPasses; pass++) {
        const rerouted = await tryReroute(candidate, radarMode, apiKey);
        if (!rerouted) {
            // Possibly a timeout, so the next request should get to try again.
            cacheable = false;
            break;
        }

        const ferryMeters = ferryMetersOf(rerouted, threshold);
        if (ferryMeters >= best.ferryMeters || rerouted.distance > best.routed.distance) break;

        best = { waypoints: candidate, routed: rerouted, ferryMeters };
        if (ferryMeters === 0) break;
        candidate = dropFerryWaypoints(
            candidate,
            rerouted.legPaths.values(),
            threshold,
            RIVER_CROSSING.ferryFallbackRadiusMeters
        )?.waypoints ?? null;
    }

    if (best === original) {
        if (candidate !== null || reduced !== waypoints) {
            console.log(`[RadarService] Ferry fallback did not reduce ferry travel; keeping Radar's route`);
        }
        return { waypoints, routed, cacheable };
    }

    diagnostics.waypointsDropped = waypoints.length - best.waypoints.length;
    console.log(
        `[RadarService] Ferry fallback: dropped ${diagnostics.waypointsDropped} waypoint(s), ` +
        `${Math.round(best.ferryMeters)}m of ferry edges left`
    );
    return { waypoints: best.waypoints, routed: best.routed, diagnostics, cacheable };
}

/**
 * Runs the river crossing repair on a first routing pass and re-routes when it
 * moved waypoints.
 *
 * @param waypoints - Waypoints as routed in the first pass.
 * @param routed - The first pass's result.
 * @param mode - Transport mode.
 * @param radarMode - Radar's name for the mode.
 * @param apiKey - Radar API key.
 * @param onProgress - Told `"river-check"` when OSM data is looked up.
 * @returns Final waypoints and routing, plus diagnostics when a repair ran.
 */
async function applyRiverRepair(
    waypoints: [number, number][],
    routed: RoutedWaypoints,
    mode: TransportMode,
    radarMode: string,
    apiKey: string,
    onProgress?: RouteProgressCallback
): Promise<{
    waypoints: [number, number][];
    routed: RoutedWaypoints;
    diagnostics?: RiverCrossingDiagnostics;
    /** False when the repair could not finish now but may on the next request. */
    cacheable?: boolean;
}> {
    const repair = await repairRiverCrossings(waypoints, routed, mode, onProgress);
    if (!repair) return { waypoints, routed };
    if (repair.diagnostics.fallback) {
        const fallback = await applyFerryFallback(
            waypoints, routed, repair.waypoints, repair.diagnostics, mode, radarMode, apiKey
        );
        return { ...fallback, cacheable: fallback.cacheable && !repair.transient };
    }

    // Without the re-route, Radar's own route is still complete. It is not cached, so the
    // repair gets another chance on the next request.
    const rerouted = await tryReroute(repair.waypoints, radarMode, apiKey);
    if (!rerouted) return { waypoints, routed, cacheable: false };

    waypoints = repair.waypoints;
    routed = rerouted;
    let cacheable = true;

    // Radar can still divert to a pier and back between two dry waypoints,
    // so pin a bridge into any leg that is still travelling on water.
    // Pinning one leg can expose another, so repeat until nothing changes.
    const { water, bridges } = repair;
    for (let pass = 0; water && bridges && pass < RIVER_CROSSING.maxRepairPasses; pass++) {
        const pinned = repairWaterLegs(
            waypoints,
            routed.legPaths,
            water,
            bridges,
            ROUTE_QUALITY.longEdgeThresholdMeters[mode]
        );
        if (pinned.repaired === 0) break;

        const repinned = await tryReroute(pinned.waypoints, radarMode, apiKey);
        if (!repinned) {
            cacheable = false;
            break;
        }
        waypoints = pinned.waypoints;
        routed = repinned;
        repair.diagnostics.repairedLegs += pinned.repaired;
    }

    console.log(
        `[RadarService] River repair: ${repair.diagnostics.waypointsInWater} waypoints in water, ` +
        `${repair.diagnostics.crossings} bridge crossing(s), ` +
        `${repair.diagnostics.unbridgedRuns} unbridged, ${repair.diagnostics.repairedLegs} leg(s) pinned`
    );

    return { waypoints, routed, diagnostics: repair.diagnostics, cacheable };
}

/**
 * Generates a route by calling the Radar API.
 * This function is designed to be used server-side to keep API keys secure.
 *
 * @param options - Configuration options including coordinates and mode.
 * @param onProgress - Optional; told about slow stages (see `RouteProgressStage`).
 * @returns A GeoJSON FeatureCollection containing the route.
 *   `properties.skippedWaypoints` counts the points left out because Radar could not reach them.
 * @throws NoRouteError when Radar cannot reach more of the shape than `RADAR_API.maxSkippedShare`.
 */
export async function getRadarRoute(
    options: RouteGenerationOptions,
    onProgress?: RouteProgressCallback
): Promise<FeatureCollection> {
    const { coordinates, mode } = options;

    if (!coordinates || !Array.isArray(coordinates) || coordinates.length < 2) {
        throw new Error("Invalid coordinates");
    }

    // Use mode-specific tolerance for Douglas-Peucker simplification from config
    const tolerance = SIMPLIFICATION_TOLERANCES[mode as TransportMode] || SIMPLIFICATION_TOLERANCES["cycling-regular"];
    
    const inputPointCount = coordinates.length;
    const simplifiedCoordinates = simplifyPoints(coordinates, tolerance);
    
    console.log(`[RadarService] Simplification: ${inputPointCount} → ${simplifiedCoordinates.length} points (tolerance: ${tolerance}, mode: ${mode})`);

    // Generate cache key from simplified coordinates and mode
    const cacheKey = `${CACHE.routeKeyPrefix}${mode}:${hashCoordinates(simplifiedCoordinates as [number, number][])}`;
    
    const cachedResult = await readCachedRoute(cacheKey);
    if (cachedResult) return cachedResult;

    const RADAR_API_KEY = process.env.NEXT_PUBLIC_RADAR_LIVE_PK || process.env.NEXT_PUBLIC_RADAR_TEST_PK;

    // If no API key, return a mock response
    if (!RADAR_API_KEY) {
        console.warn("[RadarService] No Radar API key provided, using mock response");
        const mockCoordinates = simplifiedCoordinates.map((c: number[]) => [c[1], c[0]]); // Convert to [lng, lat] for GeoJSON
        return {
            type: "FeatureCollection",
            features: [
                {
                    type: "Feature",
                    properties: {
                        summary: {
                            distance: 1234,
                            duration: 567
                        }
                    },
                    geometry: {
                        type: "LineString",
                        coordinates: mockCoordinates
                    }
                }
            ]
        };
    }

    // Map transportation mode from app format to Radar format using config
    const radarMode = MODE_TO_RADAR[mode as TransportMode] || "car";

    let waypoints = simplifiedCoordinates as [number, number][];
    let routed = await routeWaypoints(
        waypoints,
        radarMode,
        RADAR_API_KEY,
        Math.floor(waypoints.length * RADAR_API.maxSkippedShare)
    );
    const skippedWaypoints = routed.skipped;
    waypoints = routed.waypoints;

    const repaired = await applyRiverRepair(waypoints, routed, mode as TransportMode, radarMode, RADAR_API_KEY, onProgress);
    waypoints = repaired.waypoints;
    routed = repaired.routed;

    console.log(`[RadarService] Route generated: ${routed.coordinates.length} route points, ${(routed.distance / 1000).toFixed(2)}km, ${Math.round(routed.duration / 60)}min`);

    // Every waypoint is a forced via-point, so any that snapped to a driveway
    // or a side street made the router go in and come straight back out. Splice
    // those out-and-backs away, keeping only the ones the shape actually needs.
    // This runs last: the river crossing repair's detector needs to see the
    // geometry Radar actually returned.
    //
    // The shape is judged against the simplified coordinates, not the repaired
    // waypoints: those carry bridge crossings the router had to be told about,
    // which are not part of what the user drew.
    const cleanup = removeSpurs(
        routed.coordinates.map(([lng, lat]) => [lat, lng] as [number, number]),
        simplifiedCoordinates as [number, number][],
        spurCleanupOptionsFor(mode as TransportMode)
    );
    const cleanedMeters = pathLengthMeters(cleanup.points);

    if (cleanup.spurs.length > 0) {
        console.log(
            `[RadarService] Spur cleanup: removed ${cleanup.spurs.length} out-and-back(s), ` +
            `${Math.round(cleanup.removedMeters)}m, leaving ${cleanup.points.length} route points ` +
            `and ${(cleanedMeters / 1000).toFixed(2)}km`
        );
    }

    // Radar's own totals describe the route it drove, which is no longer the
    // route being returned. Report the geometry, and keep the raw numbers for
    // diagnostics. Duration is scaled rather than recomputed: nothing reads it,
    // and an unscaled one would contradict the distance beside it.
    const cleanedDuration =
        routed.distance > 0 ? (routed.duration * cleanedMeters) / routed.distance : routed.duration;

    const result: FeatureCollection = {
        type: "FeatureCollection",
        features: [
            {
                type: "Feature",
                properties: {
                    summary: {
                        distance: cleanedMeters,
                        duration: cleanedDuration,
                        /** What Radar returned, before the spur cleanup. */
                        routedDistance: routed.distance,
                        routedDuration: routed.duration
                    },
                    legs: routed.legs,
                    ...(skippedWaypoints > 0 ? { skippedWaypoints } : {}),
                    ...(repaired.diagnostics ? { riverCrossing: repaired.diagnostics } : {}),
                    ...(cleanup.spurs.length > 0
                        ? {
                              spurCleanup: {
                                  spurs: cleanup.spurs.length,
                                  removedMeters: cleanup.removedMeters,
                                  longestMeters: Math.max(
                                      ...cleanup.spurs.map(spur => spur.meters)
                                  ),
                              },
                          }
                        : {})
                },
                geometry: {
                    type: "LineString",
                    coordinates: cleanup.points.map(([lat, lng]) => [lng, lat])
                }
            }
        ]
    };

    // A route whose river repair failed, on the water lookup or a re-route, would
    // otherwise be served unrepaired for a whole cache TTL.
    if (repaired.cacheable === false) {
        console.log(`[RadarService] Not caching: the river repair could not finish`);
    } else {
        await writeCachedRoute(cacheKey, result);
    }

    return result;
}

/**
 * Searches for location autocomplete suggestions using Radar API.
 * This function is designed to be used server-side to keep API keys secure.
 * 
 * @param query - Search query string.
 * @returns Autocomplete response with address suggestions.
 */
export async function getRadarAutocomplete(query: string): Promise<AutocompleteResponse> {
    if (!query || typeof query !== 'string' || query.trim().length === 0) {
        return { addresses: [] };
    }

    const RADAR_API_KEY = process.env.NEXT_PUBLIC_RADAR_LIVE_PK || process.env.NEXT_PUBLIC_RADAR_TEST_PK;

    if (!RADAR_API_KEY) {
        console.warn("[RadarService] No Radar API key provided for autocomplete");
        return { addresses: [] };
    }

    const url = new URL('https://api.radar.io/v1/search/autocomplete');
    url.searchParams.append('query', query);
    url.searchParams.append('limit', '5');

    try {
        const response = await fetch(url.toString(), {
            method: "GET",
            headers: {
                "Authorization": RADAR_API_KEY
            },
            signal: AbortSignal.timeout(RADAR_API.autocompleteTimeoutMs),
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error(`[RadarService] Autocomplete API Error: ${response.status} ${response.statusText} - ${errorText}`);
            
            // Capture API errors in Sentry
            Sentry.captureMessage(`Autocomplete API Error: ${response.status}`, {
                level: "error",
                extra: {
                    service: "RadarService",
                    operation: "getRadarAutocomplete",
                    status: response.status,
                    statusText: response.statusText,
                    errorText,
                }
            });
            
            return { addresses: [] };
        }

        const data = await response.json();
        return { addresses: data.addresses || [] };
    } catch (error: unknown) {
        console.error("[RadarService] Autocomplete fetch error:", error);
        
        // Capture error in Sentry
        Sentry.captureException(error, {
            extra: {
                service: "RadarService",
                operation: "getRadarAutocomplete",
            }
        });
        
        return { addresses: [] };
    }
}
