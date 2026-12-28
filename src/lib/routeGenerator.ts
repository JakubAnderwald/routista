import { FeatureCollection } from "geojson";
import {
    readRouteStream,
    ROUTE_STREAM_CONTENT_TYPE,
    RouteProgressCallback,
} from "./routeProgress";
import { RouteRequestError, type RouteErrorCode } from "./routeErrors";

export interface RouteGenerationOptions {
    /** Array of [lat, lng] coordinates representing the shape to route. */
    coordinates: [number, number][];
    /** Transportation mode: "driving-car", "cycling-regular", "foot-walking". */
    mode: string;
}

/**
 * Generates a navigable route that follows the shape of the provided coordinates.
 *
 * Calls our internal API endpoint, /api/radar/directions, which proxies to the
 * Radar API on the server. It asks for the streamed NDJSON protocol so slow
 * server stages can be reported through `onProgress`; a plain JSON answer is
 * accepted too.
 *
 * @param options - Route generation options
 * @param onProgress - Optional; called for each progress stage the server reports.
 * @returns GeoJSON FeatureCollection containing the route
 * @throws RouteRequestError with the reason as a code, when the endpoint reports a failure.
 */
export async function generateRoute(
    options: RouteGenerationOptions,
    onProgress?: RouteProgressCallback
): Promise<FeatureCollection> {
    const { coordinates, mode } = options;

    if (!coordinates || coordinates.length < 2) {
        throw new Error("At least 2 coordinates are required");
    }

    // Call our internal API route which proxies to Radar
    // This avoids CORS issues and keeps the API key secure on the server
    const response = await fetch('/api/radar/directions', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: `${ROUTE_STREAM_CONTENT_TYPE}, application/json`,
        },
        body: JSON.stringify({ coordinates, mode }),
    });

    if (!response.ok) {
        // A platform error page (e.g. a 504) is not JSON.
        const errorData = await response.json().catch(() => ({}));
        throw new RouteRequestError(
            errorData.error || `Failed to generate route: ${response.statusText}`,
            response.status === 429 ? "rate-limited" : errorData.code ?? "failed"
        );
    }

    const contentType = response.headers?.get("content-type") ?? "";
    if (!contentType.includes(ROUTE_STREAM_CONTENT_TYPE) || !response.body) {
        return await response.json();
    }

    let result: FeatureCollection | undefined;
    let failure: { error: string; code?: RouteErrorCode } | undefined;
    await readRouteStream(response.body, message => {
        if (message.type === "progress") onProgress?.(message.stage);
        else if (message.type === "result") result = message.data;
        else failure = message;
    });

    if (failure) throw new RouteRequestError(failure.error || "Failed to generate route", failure.code ?? "failed");
    if (!result) throw new Error("Failed to generate route: incomplete response");
    return result;
}
