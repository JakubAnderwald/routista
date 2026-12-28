/**
 * Route generation failures, as a code the client can translate.
 *
 * `no-route`: Radar has no route for part of the shape, so another area, mode or
 * shape may work. `failed`: anything else.
 */
export type RouteErrorCode = "no-route" | "failed";

/** Codes the client tells apart: the server's, plus its own reading of a 429. */
export type ClientRouteErrorCode = RouteErrorCode | "rate-limited";

/** Thrown in the browser when the directions endpoint reports a failure. */
export class RouteRequestError extends Error {
    constructor(message: string, readonly code: ClientRouteErrorCode) {
        super(message);
        this.name = "RouteRequestError";
    }
}

/** The code of a route generation failure; `failed` for errors that carry none. */
export function routeErrorCodeOf(error: unknown): ClientRouteErrorCode {
    return error instanceof RouteRequestError ? error.code : "failed";
}

/** Thrown when Radar answers but has no route between some of the waypoints. */
export class NoRouteError extends Error {
    constructor(message = "No route found for this shape") {
        super(message);
        this.name = "NoRouteError";
    }
}
