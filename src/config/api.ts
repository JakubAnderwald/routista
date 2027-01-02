/**
 * API and infrastructure configuration
 * 
 * Contains settings for Radar API, caching, and rate limiting.
 */

/**
 * Radar API settings
 */
export const RADAR_API = {
    /** Maximum waypoints per API request (Radar supports up to 25) */
    chunkSize: 10,
    
    /** Delay between API calls in milliseconds (avoid rate limits) */
    delayBetweenChunksMs: 200,

    /** Time limit for one directions request, so a stalled one cannot hold the function open */
    directionsTimeoutMs: 20_000,

    /** Pause before the one retry of a directions request that Radar answered with a 5xx */
    serverErrorRetryDelayMs: 1_000,

    /** Share of a shape's waypoints that may be left out when Radar cannot reach them */
    maxSkippedShare: 0.1,

    /**
     * Most extra requests spent on finding unreachable waypoints in one route. One such
     * point takes about 6; in a longer row, each further one takes about 1. Shapes that
     * need more end as "no route".
     */
    maxSkipSearchRequests: 30,

    /** Time limit for one autocomplete request */
    autocompleteTimeoutMs: 8_000,

    /**
     * Maximum points accepted by /api/radar/directions. An image gives about 150; every 10
     * can cost a Radar request, so an uncapped body could trigger hundreds of them.
     */
    maxRoutePoints: 500,
} as const;

/**
 * Redis cache settings
 */
export const CACHE = {
    /** Cache TTL in seconds (24 hours) */
    ttlSeconds: 24 * 60 * 60,
    
    /**
     * Key prefix for route cache entries.
     *
     * Versioned: bump it whenever a change makes previously cached routes
     * wrong. v2 retired routes generated before the river crossing repair
     * (issue #47); v3 the ones from before the spur cleanup; v4 the ones from
     * before the cleanup learned to see spurs that return on the other side of
     * the street; v5 the ones from before a cut was measured against the
     * geometry it actually emits; v7 the ones that skipped a chunk Radar had no
     * route for.
     *
     * The rule this keeps proving: if the returned geometry changes at all, the
     * prefix has to move with it, or a deploy serves the previous version for
     * 24 hours. Both v4 and v5 were caught by a verification run coming back
     * byte-identical from a preview that had already shipped the new code.
     */
    routeKeyPrefix: "route:v7:",
    
    /** Key prefix for rate limit entries. v2 stores a sorted set; v1 stored a JSON array. */
    rateLimitKeyPrefix: "ratelimit:v2:",
} as const;

/**
 * Rate limiting configuration
 */
export const RATE_LIMIT = {
    /** Maximum requests allowed in the window (route generation) */
    limit: 10,

    /**
     * Maximum autocomplete requests in the window. Kept in its own bucket so
     * typing an address cannot use up the route-generation budget: one slowly
     * typed address is easily more than 10 debounced lookups.
     */
    autocompleteLimit: 60,
    
    /** Time window in seconds */
    windowSeconds: 60,
    
    /** Extra TTL buffer for Redis key expiry */
    ttlBufferSeconds: 10,
} as const;

