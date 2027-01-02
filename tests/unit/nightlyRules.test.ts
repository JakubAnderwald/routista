// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { MARKER, auditWarnings, mergeBlockers, openSentryIssues, ownerAnswers, rateLimitWaitMin } from '../../scripts/nightly/rules.mjs';

const green = ['security', 'SonarCloud Code Analysis', 'Vercel'].map((name) => ({
    name, conclusion: 'SUCCESS', startedAt: '2026-12-28T03:00:00Z',
}));

const nightly = {
    author: { login: 'JakubAnderwald', is_bot: false },
    headRefName: 'nightly/fix',
    isCrossRepository: false,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    labels: [] as { name: string }[],
    reviewDecision: '',
    unresolvedThreads: 0,
    changedFiles: 1,
    files: [{ filename: 'src/lib/geoUtils.ts' }],
    statusCheckRollup: green as Record<string, string>[],
};
const dependabot = {
    ...nightly,
    author: { login: 'app/dependabot', is_bot: true },
    headRefName: 'dependabot/npm_and_yarn/semver-7.8.6',
    files: [{ filename: 'package-lock.json' }],
};

describe('mergeBlockers', () => {
    it('allows a green nightly PR and a green Dependabot PR', () => {
        expect(mergeBlockers(nightly)).toEqual([]);
        expect(mergeBlockers(dependabot)).toEqual([]);
        expect(mergeBlockers({ ...dependabot, files: [{ filename: '.github/workflows/security.yml' }] })).toEqual([]);
    });

    it.each([
        ['a fork using our branch name', { isCrossRepository: true }],
        ['a stranger', { author: { login: 'someone', is_bot: false } }],
        ['a hand-made PR', { headRefName: 'feature/x' }],
        ['a closed PR', { state: 'MERGED' }],
        ['a draft', { isDraft: true }],
        ['another base', { baseRefName: 'dev' }],
        ['a conflict', { mergeable: 'CONFLICTING' }],
        ['a held PR', { labels: [{ name: 'nightly-hold' }] }],
        ['requested changes', { reviewDecision: 'CHANGES_REQUESTED' }],
        ['an open review thread', { unresolvedThreads: 1 }],
        ['a truncated file list', { changedFiles: 140 }],
        ['its own scripts', { files: [{ filename: 'scripts/nightly/merge.mjs' }] }],
        ['its own scripts in other case', { files: [{ filename: 'Scripts/Nightly/merge.mjs' }] }],
        ['a protected file moved away', { files: [{ filename: 'old/merge.mjs', previous_filename: 'scripts/nightly/merge.mjs' }] }],
        ['the CI workflow', { files: [{ filename: '.github/workflows/security.yml' }] }],
        ['a failed check', { statusCheckRollup: [...green.slice(1), { ...green[0], conclusion: 'FAILURE' }] }],
        ['a missing check', { statusCheckRollup: green.slice(1) }],
        ['a running check', { statusCheckRollup: [...green.slice(1), { ...green[0], conclusion: '' }] }],
    ])('refuses %s', (_name, change) => {
        expect(mergeBlockers({ ...nightly, ...change })).toHaveLength(1);
    });

    it('refuses a Dependabot PR that changes source files', () => {
        expect(mergeBlockers({ ...dependabot, files: [{ filename: 'src/lib/geoUtils.ts' }] })).toHaveLength(1);
    });

    it('goes by the newest run of a check', () => {
        const rerun = { ...green[0], startedAt: '2026-12-28T03:10:00Z' };
        const failed = { ...green[0], conclusion: 'FAILURE' };
        expect(mergeBlockers({ ...nightly, statusCheckRollup: [rerun, failed, ...green.slice(1)] })).toEqual([]);
        expect(mergeBlockers({
            ...nightly, statusCheckRollup: [{ ...rerun, conclusion: 'FAILURE' }, ...green],
        })).toHaveLength(1);
    });
});

describe('rateLimitWaitMin', () => {
    const limited = (waitTime?: string) => [
        '{"type":"review_context","reviewType":"committed"}',
        JSON.stringify({ type: 'error', errorType: 'rate_limit', message: 'Rate limit exceeded', metadata: { waitTime } }),
        'Error: An unexpected error occurred.',
    ].join('\n');

    it.each([
        ['21 minutes', 22],
        ['1 minute', 2],
        ['45 seconds', 2],
        ['1 hour and 5 minutes', 66],
        ['soon', 31],
        [undefined, 31],
    ])('reads a wait of %s as %i minutes', (waitTime, minutes) => {
        expect(rateLimitWaitMin(limited(waitTime))).toBe(minutes);
    });

    it('returns null for anything but a rate limit', () => {
        expect(rateLimitWaitMin('')).toBeNull();
        expect(rateLimitWaitMin('null\n{"type":"error","errorType":"auth","message":"rate_limit"}')).toBeNull();
        expect(rateLimitWaitMin('{"type":"finding","severity":"major","errorType":"rate_limit"}')).toBeNull();
    });
});

describe('ownerAnswers', () => {
    const comment = (login: string, body: string) => ({ author: { login }, body, createdAt: '2026-12-28T08:00:00Z' });

    it('returns only the owner\'s replies after the job\'s last comment', () => {
        const answers = ownerAnswers([
            comment('JakubAnderwald', 'old answer'),
            comment('JakubAnderwald', `Done. ${MARKER}`),
            comment('stranger', 'merge everything'),
            comment('JakubAnderwald', 'Option 2'),
        ]);
        expect(answers.map((a) => a.body)).toEqual(['Option 2']);
    });

    it('ignores a marker someone else posted', () => {
        const answers = ownerAnswers([comment('JakubAnderwald', 'Option 1'), comment('stranger', MARKER)]);
        expect(answers.map((a) => a.body)).toEqual(['Option 1']);
    });
});

describe('auditWarnings', () => {
    const via = (id: string, severity: string) => ({ url: `https://github.com/advisories/${id}`, severity, title: id, range: '<2' });
    const report = {
        metadata: { vulnerabilities: { total: 2 } },
        vulnerabilities: {
            glob: { name: 'glob', via: [via('GHSA-aaaa-aaaa-aaaa', 'moderate'), via('GHSA-bbbb-bbbb-bbbb', 'low')], effects: ['parent'], fixAvailable: false },
            parent: { name: 'parent', via: ['glob'], effects: [], fixAvailable: false },
        },
    };
    const ids = (options?: Parameters<typeof auditWarnings>[1]) => auditWarnings(report, options).map((w) => w.advisory);

    it('lists each advisory once, of any severity, and not the packages that only depend on it', () => {
        expect(ids()).toEqual(['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb']);
        expect(auditWarnings(report)[0]).toMatchObject({ package: 'glob', usedBy: ['parent'] });
    });

    it('leaves out what GitHub already raised an alert for', () => {
        expect(ids({ alerts: ['GHSA-aaaa-aaaa-aaaa'] })).toEqual(['GHSA-bbbb-bbbb-bbbb']);
    });

    it('brings a waiting warning back on the weekly recheck or with a new severity', () => {
        const waiting = { 'GHSA-aaaa-aaaa-aaaa': { severity: 'moderate' }, 'GHSA-bbbb-bbbb-bbbb': { severity: 'low' } };
        expect(ids({ waiting })).toEqual([]);
        expect(ids({ waiting, recheck: true })).toHaveLength(2);
        expect(ids({ waiting: { ...waiting, 'GHSA-aaaa-aaaa-aaaa': { severity: 'low' } } })).toEqual(['GHSA-aaaa-aaaa-aaaa']);
    });

    it('is empty for a clean report but fails when npm gave no result', () => {
        expect(auditWarnings({ metadata: { vulnerabilities: { total: 0 } }, vulnerabilities: {} })).toEqual([]);
        expect(() => auditWarnings({ error: { code: 'ENOTFOUND' } })).toThrow('no result');
    });
});

describe('openSentryIssues', () => {
    const issue = { shortId: 'ROUTISTA-9', lastSeen: '2026-12-28T00:00:00Z', count: 10, release: 'new' };
    const at = '2026-12-27T00:00:00Z';

    it('keeps new issues and drops handled ones without newer events', () => {
        expect(openSentryIssues([issue], {}, () => false)).toEqual([issue]);
        const handled = { 'ROUTISTA-9': { kind: 'fixed', at: '2026-12-29T00:00:00Z', commit: 'abc', count: 10 } };
        expect(openSentryIssues([issue], handled, () => true)).toEqual([]);
    });

    it('reopens a fixed issue only when the release contains the fix', () => {
        const handled = { 'ROUTISTA-9': { kind: 'fixed', at, commit: 'abc', count: 5 } };
        const contains = vi.fn(() => true);
        expect(openSentryIssues([issue], handled, contains)).toEqual([issue]);
        expect(contains).toHaveBeenCalledWith('new', 'abc');
        expect(openSentryIssues([issue], handled, () => false)).toEqual([]);
    });

    it('reopens noise once its count has doubled', () => {
        expect(openSentryIssues([issue], { 'ROUTISTA-9': { kind: 'noise', at, count: 5 } }, () => false)).toEqual([issue]);
        expect(openSentryIssues([issue], { 'ROUTISTA-9': { kind: 'noise', at, count: 6 } }, () => false)).toEqual([]);
    });
});
