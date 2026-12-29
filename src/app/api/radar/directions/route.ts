import { NextRequest, NextResponse } from "next/server";
import { getRadarRoute } from "@/lib/radarService";
import { withRateLimit } from "@/lib/apiRateLimit";
import { badRequest, isCoordinateList, readJsonObject } from "@/lib/apiRequest";
import * as Sentry from "@sentry/nextjs";
import { RADAR_API } from "@/config";
import { NoRouteError, type RouteErrorCode } from "@/lib/routeErrors";
import { encodeRouteStreamMessage, ROUTE_STREAM_CONTENT_TYPE } from "@/lib/routeProgress";

// No `maxDuration` here on purpose: the platform default (300 s on Fluid compute) covers the
// typical worst case of a 35 s river check plus up to five chunked Radar passes (~125 s), and up
// to 30 short searches for unreachable points (~15 s). It is not a hard bound: each Radar request
// may take up to its own 20 s timeout. A lower limit would cut the NDJSON stream off before its
// result or error line.

/** Generates a Radar route for the posted `{ coordinates, mode }`, rate-limited per IP. */
export async function POST(request: NextRequest) {
    return withRateLimit(request, () => generateRoute(request));
}

/**
 * Validates the body, then asks Radar for the route.
 *
 * Malformed or oversized requests get a 400 and are not reported to Sentry. A shape Radar has
 * no route for gets a 422, any other failure a 500; both are reported with the endpoint and
 * point count. The body's `code` says which it was.
 */
async function generateRoute(request: NextRequest) {
    // A malformed request is the client's mistake: answer 400 and keep it out of Sentry.
    const parsed = await readJsonObject(request);
    if (!parsed.ok) {
        return parsed.response;
    }

    const { coordinates, mode } = parsed.body;
    if (!isCoordinateList(coordinates)) {
        return badRequest("coordinates must be an array of at least 2 [lat, lng] points");
    }
    if (coordinates.length > RADAR_API.maxRoutePoints) {
        return badRequest(`coordinates must have at most ${RADAR_API.maxRoutePoints} points`);
    }
    // Unknown mode strings fall back to driving inside getRadarRoute; anything that is not a
    // string at all would throw there instead.
    if (mode !== undefined && typeof mode !== "string") {
        return badRequest("mode must be a string");
    }

    if (request.headers.get("accept")?.includes(ROUTE_STREAM_CONTENT_TYPE)) {
        return streamRoute(coordinates, mode);
    }

    try {
        const result = await getRadarRoute({ coordinates, mode: mode as string });

        return NextResponse.json(result);

    } catch (error: unknown) {
        const failure = reportFailure(error, coordinates.length);
        return NextResponse.json(failure, { status: failure.code === "no-route" ? 422 : 500 });
    }
}

/**
 * Generates the route as NDJSON: progress lines while it works, then one result or error line.
 *
 * The status is already 200 once the stream starts, so a failure arrives as an error line.
 */
function streamRoute(coordinates: [number, number][], mode: string | undefined): NextResponse {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            const send = (line: string) => controller.enqueue(encoder.encode(line));
            try {
                const data = await getRadarRoute({ coordinates, mode: mode as string }, stage =>
                    send(encodeRouteStreamMessage({ type: "progress", stage }))
                );
                send(encodeRouteStreamMessage({ type: "result", data }));
            } catch (error: unknown) {
                send(encodeRouteStreamMessage({ type: "error", ...reportFailure(error, coordinates.length) }));
            }
            controller.close();
        },
    });

    return new NextResponse(stream, {
        headers: {
            "Content-Type": `${ROUTE_STREAM_CONTENT_TYPE}; charset=utf-8`,
            "Cache-Control": "no-store",
        },
    });
}

/**
 * Logs and reports a route failure to Sentry, returning what the client may see. Radar's own
 * error text stays on the server.
 */
function reportFailure(error: unknown, coordinatesCount: number): { error: string; code: RouteErrorCode } {
    console.error("[API] Error generating route:", error);

    Sentry.captureException(error, {
        extra: {
            endpoint: "/api/radar/directions",
            coordinatesCount,
        }
    });

    return error instanceof NoRouteError
        ? { error: error.message, code: "no-route" }
        : { error: "Failed to generate route", code: "failed" };
}
