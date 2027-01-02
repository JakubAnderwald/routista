// Decisions of the nightly maintenance job. Pure, no I/O: collect.mjs and merge.mjs
// fetch the data, this file judges it. See docs/technical/NIGHTLY_MAINTENANCE.md.

export const OWNER = 'JakubAnderwald';
export const REPO = 'JakubAnderwald/routista';
/** Marks everything the job posts. It posts as OWNER, so the author alone proves nothing. */
export const MARKER = '<!-- routista-nightly -->';
export const REQUIRED_CHECKS = ['security', 'SonarCloud Code Analysis', 'Vercel'];
export const MAX_MERGES_PER_NIGHT = 6;
/** Longest total wait for CodeRabbit's limit within one merge. */
export const MAX_REVIEW_WAIT_MIN = 60;

/** The job must not loosen its own rules, so changes here always wait for a person. */
const PROTECTED = ['scripts/nightly/', '.agent/', '.claude/', '.github/', 'claude.md'];
const DEPENDABOT_FILES = /^(package\.json|package-lock\.json|\.github\/workflows\/[^/]+\.ya?ml)$/;

export function isDependabot(pr) {
    return pr.author?.is_bot === true
        && pr.author.login === 'app/dependabot'
        && pr.headRefName.startsWith('dependabot/');
}

/** Own PRs only. The repo is public: a fork can name its branch nightly/* too. */
export function isNightly(pr) {
    return pr.author?.login === OWNER
        && pr.isCrossRepository === false
        && pr.headRefName.startsWith('nightly/');
}

/** A rerun leaves the older result in the list, so the newest one per name counts. */
function latestChecks(checks) {
    const latest = new Map();
    for (const check of checks) {
        const name = check.name ?? check.context;
        const at = check.startedAt ?? '';
        if (!latest.has(name) || at >= latest.get(name).at) {
            latest.set(name, { at, result: check.conclusion || check.state || 'PENDING' });
        }
    }
    return latest;
}

/**
 * Why a PR may not be merged unattended. Empty means the static checks allow it.
 * `pr` is `gh pr view --json` output, plus `files` from the REST API (which knows the
 * old names of renamed files) and `unresolvedThreads` (a number).
 */
export function mergeBlockers(pr) {
    const blockers = [];
    const dependabot = isDependabot(pr);
    if (!dependabot && !isNightly(pr)) blockers.push('not a Dependabot or nightly/* PR');
    if (pr.state !== 'OPEN') blockers.push(`state is ${pr.state}`);
    if (pr.isDraft) blockers.push('is a draft');
    if (pr.baseRefName !== 'main') blockers.push(`targets ${pr.baseRefName}, not main`);
    if (pr.mergeable !== 'MERGEABLE') blockers.push(`mergeable is ${pr.mergeable}`);
    if (pr.labels.some((l) => ['nightly-hold', 'needs-guidance'].includes(l.name))) blockers.push('labelled to wait');
    if (pr.reviewDecision === 'CHANGES_REQUESTED') blockers.push('changes requested');
    if (pr.unresolvedThreads !== 0) blockers.push(`${pr.unresolvedThreads} unresolved review thread(s)`);

    if (pr.files.length === 0 || pr.changedFiles !== pr.files.length) blockers.push('file list is incomplete');
    // A rename counts under both names, so a protected file cannot be moved away.
    const paths = pr.files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
    const refused = paths.filter((p) => (dependabot ? !DEPENDABOT_FILES.test(p) : PROTECTED.some((x) => p.toLowerCase().startsWith(x))));
    if (refused.length > 0) blockers.push(`touches ${refused.join(', ')}`);

    const checks = latestChecks(pr.statusCheckRollup);
    for (const name of REQUIRED_CHECKS) {
        const result = checks.get(name)?.result ?? 'MISSING';
        if (result !== 'SUCCESS') blockers.push(`check "${name}" is ${result}`);
    }
    return blockers;
}

/**
 * Minutes until CodeRabbit accepts another review, or null when the output of
 * `coderabbit review --agent` (one JSON object per line) reports no rate limit.
 */
export function rateLimitWaitMin(output) {
    for (const line of output.split('\n')) {
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            continue; // Plain text between the JSON lines.
        }
        if (event?.type !== 'error' || event.errorType !== 'rate_limit') continue;
        const wait = String(event.metadata?.waitTime ?? '');
        const hours = Number(/(\d+)\s*h/.exec(wait)?.[1] ?? 0);
        const minutes = Number(/(\d+)\s*m/.exec(wait)?.[1] ?? 0);
        const seconds = Number(/(\d+)\s*s/.exec(wait)?.[1] ?? 0);
        // Without a readable time, half an hour. One minute extra, because the time is rounded.
        return (hours * 60 + minutes + Math.ceil(seconds / 60) || 30) + 1;
    }
    return null;
}

/**
 * The owner's replies since the job last wrote on the issue. Anyone else's are ignored.
 * @param {{ author?: { login: string }, body: string, createdAt: string }[]} comments
 */
export function ownerAnswers(comments) {
    const lastOwn = comments.findLastIndex((c) => c.author?.login === OWNER && c.body.includes(MARKER));
    return comments
        .slice(lastOwn + 1)
        .filter((c) => c.author?.login === OWNER)
        .map((c) => ({ body: c.body, createdAt: c.createdAt }));
}

/**
 * `npm audit --json` as one entry per advisory. npm also lists every package that depends on a
 * vulnerable one; those are not problems of their own. Left out: advisories GitHub already
 * raised an alert for, and those recorded in `waiting`, until `recheck` or a new severity.
 * @param {object} report
 * @param {{ alerts?: string[], waiting?: Record<string, { severity: string }>, recheck?: boolean }} options
 */
export function auditWarnings(report, { alerts = [], waiting = {}, recheck = false } = {}) {
    // Without this, npm answered with an error (registry down, no lockfile), not with "all clear".
    if (!report?.metadata?.vulnerabilities) throw new Error('npm audit gave no result');
    const warnings = new Map();
    for (const entry of Object.values(report.vulnerabilities ?? {})) {
        for (const via of entry.via) {
            if (typeof via === 'string') continue;
            const advisory = via.url.split('/').pop();
            warnings.set(`${advisory} ${entry.name}`, {
                advisory,
                package: entry.name,
                severity: via.severity,
                title: via.title,
                vulnerable: via.range,
                usedBy: entry.effects,
                npmSuggests: entry.fixAvailable,
            });
        }
    }
    return [...warnings.values()].filter(({ advisory, severity }) => !alerts.includes(advisory)
        && (recheck || waiting[advisory]?.severity !== severity));
}

/**
 * Sentry issues that need work tonight. `handled` maps a short ID to `{ at, count }`,
 * recorded when the job dealt with it. Events after `at` can still come from the old
 * release, so an issue returns only once `isFixedRelease` accepts its latest release,
 * or, when it was judged to be noise, once its count has doubled.
 */
export function openSentryIssues(issues, handled, isFixedRelease) {
    return issues.filter((issue) => {
        const seen = handled[issue.shortId];
        if (!seen) return true;
        if (issue.lastSeen <= seen.at) return false;
        if (seen.kind === 'fixed') return isFixedRelease(issue.release, seen.commit);
        return issue.count >= seen.count * 2;
    });
}
