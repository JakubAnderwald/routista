import posthog from 'posthog-js';

/** Set once init has run or been skipped, so it never runs twice (React Strict Mode, remounts). */
let initHandled = false;

/**
 * Check if we're running on localhost (IPv4, IPv6 or hostname), or on the server.
 * Analytics is skipped there to avoid polluting production data.
 */
export function isLocalhost(): boolean {
  if (typeof window === 'undefined') return true;
  const hostname = window.location.hostname;
  // Browsers report IPv6 hosts in brackets: http://[::1]:3000 has the hostname '[::1]'
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);
}

/**
 * Get the current Vercel environment, or 'unknown' off Vercel.
 *
 * @see https://vercel.com/docs/projects/environment-variables/system-environment-variables
 */
function getVercelEnv(): 'production' | 'preview' | 'development' | 'unknown' {
  const env = process.env.NEXT_PUBLIC_VERCEL_ENV;
  if (env === 'production' || env === 'preview' || env === 'development') {
    return env;
  }
  return 'unknown';
}

/**
 * Initialize PostHog on first call; later calls do nothing.
 *
 * PostHog does NOT queue events captured before init, it drops them. React runs child
 * effects before parent effects, so an event sent from a mount effect (the first
 * pageview, `wizard_started`) would beat an init in the provider's effect. Call this
 * right before every capture instead of relying on the provider having mounted.
 *
 * Skipped on localhost and when NEXT_PUBLIC_POSTHOG_KEY is not set.
 */
export function initPostHog(): void {
  if (initHandled) return;
  initHandled = true;

  if (isLocalhost()) {
    console.log('[PostHog] Skipped (localhost)');
    return;
  }

  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  if (!key) {
    console.warn('[PostHog] NEXT_PUBLIC_POSTHOG_KEY not set, analytics disabled');
    return;
  }

  const vercelEnv = getVercelEnv();

  posthog.init(key, {
    api_host: process.env.NEXT_PUBLIC_POSTHOG_HOST || 'https://eu.i.posthog.com',
    person_profiles: 'identified_only',
    capture_pageview: false, // We capture manually for App Router SPA navigation
    capture_pageleave: true,
    persistence: 'localStorage+cookie', // More reliable cross-session tracking
  });

  // Register environment as a super property - automatically attached to ALL events
  // This allows filtering dashboards by environment = 'production' to exclude preview data
  // Note: Using 'environment' (not '$environment') since $ prefix is reserved by PostHog
  posthog.register({
    environment: vercelEnv,
  });

  console.log(`[PostHog] Initialized (env: ${vercelEnv})`);
}
