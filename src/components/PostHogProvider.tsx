'use client';

import posthog from 'posthog-js';
import { PostHogProvider as PHProvider, usePostHog } from 'posthog-js/react';
import { useEffect, Suspense } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { initPostHog, isLocalhost } from '@/lib/posthogClient';

/**
 * PostHog analytics provider for Next.js App Router.
 * Handles initialization and automatic pageview tracking.
 * Initialization itself is idempotent and lives in `src/lib/posthogClient.ts`.
 * 
 * Features:
 * - Skips initialization on localhost to keep data clean
 * - Registers environment as super property for filtering production vs preview
 * - Uses localStorage+cookie persistence for reliable tracking
 * - Captures pageviews manually for SPA navigation
 */
export function PostHogProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    initPostHog();
  }, []);

  return (
    <PHProvider client={posthog}>
      <Suspense fallback={null}>
        <PostHogPageviewTracker />
      </Suspense>
      {children}
    </PHProvider>
  );
}

/**
 * Tracks pageviews on route changes for App Router.
 * Must be wrapped in Suspense due to useSearchParams().
 */
function PostHogPageviewTracker() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const posthogClient = usePostHog();

  useEffect(() => {
    // Skip on localhost
    if (isLocalhost()) return;
    
    if (pathname && posthogClient) {
      // This effect runs before the provider's, so init here or the first pageview is lost
      initPostHog();
      let url = window.origin + pathname;
      const search = searchParams?.toString();
      if (search) {
        url += '?' + search;
      }
      posthogClient.capture('$pageview', { $current_url: url });
    }
  }, [pathname, searchParams, posthogClient]);

  return null;
}
