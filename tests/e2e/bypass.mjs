/**
 * Gets browser checks past Vercel's SSO wall on preview deployments.
 *
 * The secret is sent once, to the deployment itself, which answers with a cookie for
 * its own host. Do not use Playwright's `extraHTTPHeaders` for this: it adds the header
 * to every request the page makes, map tiles and analytics included, and so hands the
 * secret to third parties.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENV_FILE = fileURLToPath(new URL('../../.env.local', import.meta.url));

/** Env wins over .env.local so CI can inject the secret without a file. */
function bypassSecret() {
    if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) return process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    try {
        const match = /^VERCEL_AUTOMATION_BYPASS_SECRET=(.*)$/m.exec(readFileSync(ENV_FILE, 'utf8'));
        return match ? match[1].trim().replace(/^"(.*)"$/, '$1') : '';
    } catch {
        return ''; // No file: fine for production, which needs no bypass.
    }
}

/**
 * Lets a browser context, and its `context.request`, open a protected deployment.
 * Does nothing without a secret, or for hosts other than Vercel previews.
 *
 * @param {import('playwright').BrowserContext} context
 * @param {string} baseUrl - Deployment under test.
 */
export async function allowPreview(context, baseUrl) {
    const secret = bypassSecret();
    if (!secret || !new URL(baseUrl).hostname.endsWith('.vercel.app')) return;

    // Redirects stay unfollowed so the header cannot travel to another host.
    await context.request.get(baseUrl, {
        headers: { 'x-vercel-protection-bypass': secret, 'x-vercel-set-bypass-cookie': 'true' },
        maxRedirects: 0,
    });
}
