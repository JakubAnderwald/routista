import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockRedisEval = vi.hoisted(() => vi.fn());

// Mock the Redis module with proper class
vi.mock('@upstash/redis', () => {
    return {
        Redis: class MockRedis {
            eval = mockRedisEval;
        },
    };
});

import { checkRateLimit, getClientIP, DEFAULT_RATE_LIMIT, RateLimitConfig } from '../../src/lib/rateLimit';

describe('rateLimit', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // Reset env vars
        vi.stubEnv('KV_REST_API_URL', '');
        vi.stubEnv('KV_REST_API_TOKEN', '');
        vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
        vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('getClientIP', () => {
        it('should return x-real-ip header if present', () => {
            const request = new Request('https://example.com', {
                headers: {
                    'x-real-ip': '192.168.1.1',
                },
            });

            const ip = getClientIP(request);

            expect(ip).toBe('192.168.1.1');
        });

        it('should return first IP from x-forwarded-for if x-real-ip not present', () => {
            const request = new Request('https://example.com', {
                headers: {
                    'x-forwarded-for': '10.0.0.1, 10.0.0.2, 10.0.0.3',
                },
            });

            const ip = getClientIP(request);

            expect(ip).toBe('10.0.0.1');
        });

        it('should trim whitespace from x-forwarded-for IP', () => {
            const request = new Request('https://example.com', {
                headers: {
                    'x-forwarded-for': '  10.0.0.1  , 10.0.0.2',
                },
            });

            const ip = getClientIP(request);

            expect(ip).toBe('10.0.0.1');
        });

        it('should prefer x-real-ip over x-forwarded-for', () => {
            const request = new Request('https://example.com', {
                headers: {
                    'x-real-ip': '192.168.1.1',
                    'x-forwarded-for': '10.0.0.1, 10.0.0.2',
                },
            });

            const ip = getClientIP(request);

            expect(ip).toBe('192.168.1.1');
        });

        it('should return unknown when no IP headers present', () => {
            const request = new Request('https://example.com');

            const ip = getClientIP(request);

            expect(ip).toBe('unknown');
        });
    });

    describe('checkRateLimit', () => {
        it('should allow request when Redis is not configured', async () => {
            const result = await checkRateLimit('test-ip');

            expect(result.success).toBe(true);
            expect(result.remaining).toBe(DEFAULT_RATE_LIMIT.limit);
        });

        describe('with Redis', () => {
            const config: RateLimitConfig = { limit: 10, windowSeconds: 60 };

            beforeEach(() => {
                vi.stubEnv('KV_REST_API_URL', 'https://redis.example.com');
                vi.stubEnv('KV_REST_API_TOKEN', 'test-token');
            });

            it('allows a request the script counted, reporting what is left', async () => {
                mockRedisEval.mockResolvedValueOnce([1, 6, Date.now()]);

                const result = await checkRateLimit('test-ip', config);

                expect(result.success).toBe(true);
                expect(result.remaining).toBe(4);
            });

            it('blocks a request over the limit until the oldest one leaves the window', async () => {
                // Redis returns sorted set scores as strings.
                mockRedisEval.mockResolvedValueOnce([0, 10, '1700000000000']);

                const result = await checkRateLimit('test-ip', config);

                expect(result).toEqual({ success: false, remaining: 0, reset: 1_700_000_060 });
            });

            it('counts and records in a single script call, so parallel requests cannot slip through', async () => {
                mockRedisEval.mockResolvedValue([1, 1, Date.now()]);
                const before = Date.now();

                await checkRateLimit('test-ip', { limit: 5, windowSeconds: 30 });
                await checkRateLimit('test-ip', { limit: 5, windowSeconds: 30 });

                expect(mockRedisEval).toHaveBeenCalledTimes(2);
                const [script, keys, [windowStart, now, limit, member, ttl]] = mockRedisEval.mock.calls[0];
                expect(script).toContain('ZCARD');
                expect(script).toContain('ZADD');
                expect(keys).toEqual(['ratelimit:v2:test-ip']);
                expect(now).toBeGreaterThanOrEqual(before);
                expect(now - windowStart).toBe(30_000);
                expect(limit).toBe(5);
                expect(ttl).toBeGreaterThan(30);
                // Two requests in the same millisecond must not overwrite each other.
                expect(mockRedisEval.mock.calls[1][2][3]).not.toBe(member);
            });

            it('allows the request when Redis fails', async () => {
                mockRedisEval.mockRejectedValueOnce(new Error('Redis connection failed'));

                const result = await checkRateLimit('test-ip');

                expect(result.success).toBe(true);
                expect(result.remaining).toBe(DEFAULT_RATE_LIMIT.limit);
            });

            it('keeps the identifier, which holds the IP, out of the logs', async () => {
                const log = vi.spyOn(console, 'log').mockImplementation(() => {});
                mockRedisEval.mockResolvedValueOnce([1, 1, 0]).mockResolvedValueOnce([0, 10, Date.now()]);

                await checkRateLimit('203.0.113.7', config);
                await checkRateLimit('203.0.113.7', config);

                expect(log).toHaveBeenCalledTimes(2);
                expect(log.mock.calls.flat().join()).not.toContain('203.0.113.7');
            });
        });

        it('should work with Upstash naming convention', async () => {
            vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://upstash.example.com');
            vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'upstash-token');
            mockRedisEval.mockResolvedValueOnce([1, 1, Date.now()]);

            const result = await checkRateLimit('test-ip');

            expect(mockRedisEval).toHaveBeenCalledOnce();
            expect(result.success).toBe(true);
        });
    });

    describe('DEFAULT_RATE_LIMIT', () => {
        it('should have expected default values', () => {
            expect(DEFAULT_RATE_LIMIT.limit).toBeGreaterThan(0);
            expect(DEFAULT_RATE_LIMIT.windowSeconds).toBeGreaterThan(0);
        });
    });
});

