// Records that a Sentry issue was dealt with, so later nights skip it:
//   node scripts/nightly/sentry-done.mjs ROUTISTA-X fixed <merge commit>
//   node scripts/nightly/sentry-done.mjs ROUTISTA-X noise
// Also marks a fixed issue resolved in Sentry when SENTRY_WRITE_TOKEN is set.

import { readJson, secrets, writeJson } from './lib.mjs';

const [shortId, kind, commit] = process.argv.slice(2);
if (!/^ROUTISTA-\w+$/.test(shortId ?? '') || !(kind === 'noise' || (kind === 'fixed' && /^[0-9a-f]{40}$/.test(commit ?? '')))) {
    console.error('usage: sentry-done.mjs ROUTISTA-X fixed <40-character commit> | ROUTISTA-X noise');
    process.exit(2);
}
if (process.env.NIGHTLY_DRY_RUN === '1') {
    console.log(`WOULD RECORD ${shortId} as ${kind}`);
    process.exit(0);
}

const issue = readJson('input.json', { sentry: [] }).sentry.find((i) => i.shortId === shortId);
if (!issue) {
    console.error(`${shortId} is not in tonight's input`);
    process.exit(2);
}
const state = readJson('state.json', { sentry: {} });
state.sentry[shortId] = { kind, commit, count: issue.count, at: new Date().toISOString() };
writeJson('state.json', state);
console.log(`Recorded ${shortId} as ${kind}`);

const token = secrets().SENTRY_WRITE_TOKEN;
if (kind === 'fixed' && token) {
    const response = await fetch(`https://de.sentry.io/api/0/organizations/jakub-anderwald/issues/${issue.id}/`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'resolved' }),
        signal: AbortSignal.timeout(30_000),
    });
    console.log(response.ok ? `Resolved ${shortId} in Sentry` : `Sentry did not resolve it: HTTP ${response.status}`);
}
