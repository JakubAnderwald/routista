/**
 * Route generation failures, as a code the client can translate.
 *
 * `no-route`: Radar has no route for part of the shape, so another area, mode or
 * shape may work. `failed`: anything else.
 */
export type RouteErrorCode = "no-route" | "failed";

/** Thrown when Radar answers but has no route between some of the waypoints. */
export class NoRouteError extends Error {
    constructor(message = "No route found for this shape") {
        super(message);
        this.name = "NoRouteError";
    }
}
