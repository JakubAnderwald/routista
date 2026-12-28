import { RATE_LIMIT, CACHE } from "@/config";
import { getRedisClient } from "./redisClient";

/**
 * Rate limit configuration
 */
export interface RateLimitConfig {
    /** Maximum number of requests allowed in the window */
    limit: number;
    /** Time window in seconds */
    windowSeconds: number;
}

/**
 * Rate limit result
 */
export interface RateLimitResult {
    /** Whether the request is allowed */
    success: boolean;
    /** Number of remaining requests in the current window */
    remaining: number;
    /** Unix timestamp when the rate limit resets */
    reset: number;
}

/**
 * Default rate limit configuration from config
 */
export const DEFAULT_RATE_LIMIT: RateLimitConfig = {
    limit: RATE_LIMIT.limit,
    windowSeconds: RATE_LIMIT.windowSeconds,
};

/**
 * Autocomplete rate limit. Counted separately from DEFAULT_RATE_LIMIT
 * (see `bucket` in withRateLimit) so address lookups never block routing.
 */
export const AUTOCOMPLETE_RATE_LIMIT: RateLimitConfig = {
    limit: RATE_LIMIT.autocompleteLimit,
    windowSeconds: RATE_LIMIT.windowSeconds,
};

/**
 * Counts a request and decides on it in one atomic step. As separate reads and writes,
 * parallel requests all saw the same count and all passed.
 *
 * KEYS[1]: sorted set of request times. ARGV: window start (ms), now (ms), limit,
 * unique member, key TTL (s). Returns [allowed, requests in window, oldest request (ms)].
 */
const SLIDING_WINDOW_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local count = redis.call('ZCARD', KEYS[1])
if count >= tonumber(ARGV[3]) then
  return {0, count, redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')[2]}
end
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return {1, count + 1, ARGV[2]}
`;

/**
 * Check and update rate limit for a given identifier (e.g., IP address).
 * Uses a sliding window algorithm with Upstash Redis.
 * 
 * @param identifier - Unique identifier for the rate limit (usually IP address)
 * @param config - Rate limit configuration
 * @returns Rate limit result indicating if request is allowed
 */
export async function checkRateLimit(
    identifier: string,
    config: RateLimitConfig = DEFAULT_RATE_LIMIT
): Promise<RateLimitResult> {
    const now = Date.now();
    const windowMs = config.windowSeconds * 1000;
    const windowStart = now - windowMs;
    const key = `${CACHE.rateLimitKeyPrefix}${identifier}`;

    const redis = getRedisClient();
    
    if (!redis) {
        // Redis not configured, allow request (development mode)
        console.warn(`[RateLimit] Redis not configured, allowing request`);
        return {
            success: true,
            remaining: config.limit,
            reset: Math.ceil((now + windowMs) / 1000),
        };
    }

    try {
        const [allowed, count, oldest] = await redis.eval<(string | number)[], [number, number, number | string]>(
            SLIDING_WINDOW_SCRIPT,
            [key],
            [
                windowStart,
                now,
                config.limit,
                `${now}:${crypto.randomUUID()}`,
                config.windowSeconds + RATE_LIMIT.ttlBufferSeconds,
            ]
        );

        // The identifier holds the client's IP, so it stays out of the logs.
        if (!allowed) {
            console.log(`[RateLimit] BLOCKED: ${count}/${config.limit} requests in window`);

            return {
                success: false,
                remaining: 0,
                reset: Math.ceil((Number(oldest) + windowMs) / 1000),
            };
        }

        const remaining = config.limit - count;
        console.log(`[RateLimit] ALLOWED: ${count}/${config.limit} requests (${remaining} remaining)`);

        return {
            success: true,
            remaining,
            reset: Math.ceil((now + windowMs) / 1000),
        };
    } catch (error) {
        // If Redis fails, allow the request
        console.warn(`[RateLimit] Redis error, allowing request: ${error instanceof Error ? error.message : 'unknown error'}`);
        return {
            success: true,
            remaining: config.limit,
            reset: Math.ceil((now + windowMs) / 1000),
        };
    }
}

/**
 * Get the client IP address from a request.
 * Handles various proxy headers used by Vercel and other platforms.
 * 
 * @param request - The incoming request
 * @returns The client IP address or 'unknown'
 */
export function getClientIP(request: Request): string {
    // Vercel provides the real IP in x-real-ip header
    const realIP = request.headers.get("x-real-ip");
    if (realIP) return realIP;

    // Fallback to x-forwarded-for (first IP in the list)
    const forwardedFor = request.headers.get("x-forwarded-for");
    if (forwardedFor) {
        return forwardedFor.split(",")[0].trim();
    }

    return "unknown";
}
