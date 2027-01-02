// Gathers tonight's work into .nightly/input.json. Read-only, no model involved.
// Exits 0 when there is work, 10 on a quiet night, 1 when any source could not be read.

import { gh, readJson, run, secrets, writeJson } from './lib.mjs';
import { REPO, auditWarnings, openSentryIssues, ownerAnswers } from './rules.mjs';

const SENTRY = 'https://de.sentry.io/api/0/organizations/jakub-anderwald';
const SENTRY_PROJECT = '4510409791176784';
const SWEEP_AREAS = ['create page flow', 'API routes', 'mobile layout', 'i18n', 'tests', 'dead code and docs'];
const WEDNESDAY = 3;

async function sentry(path) {
    const response = await fetch(`${SENTRY}${path}`, {
        headers: { Authorization: `Bearer ${secrets().SENTRY_READ_TOKEN}` },
        signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Sentry answered ${response.status} for ${path.split('?')[0]}`);
    return response.json();
}

/** What is needed for a diagnosis. Request data and user fields stay in Sentry. */
function trimEvent(event) {
    const entry = (type) => event.entries.find((e) => e.type === type)?.data;
    return {
        release: event.release?.version,
        date: event.dateCreated,
        tags: Object.fromEntries(event.tags.filter((t) => !/^(user|url|ip)/.test(t.key)).map((t) => [t.key, t.value])),
        exceptions: (entry('exception')?.values ?? []).map((x) => ({
            type: x.type,
            value: x.value,
            frames: (x.stacktrace?.frames ?? []).slice(-15).map((f) => `${f.function} (${f.filename}:${f.lineNo})`),
        })),
        breadcrumbs: (entry('breadcrumbs')?.values ?? []).slice(-20).map((b) => ({
            time: b.timestamp, category: b.category, level: b.level, message: b.message,
        })),
        extra: event.context,
    };
}

async function sentryIssues() {
    const query = `query=is:unresolved&project=${SENTRY_PROJECT}&environment=production&statsPeriod=30d&limit=100`;
    const issues = await Promise.all((await sentry(`/issues/?${query}`)).map(async (issue) => {
        const [latest, recent] = await Promise.all([
            sentry(`/issues/${issue.id}/events/latest/?environment=production`),
            sentry(`/issues/${issue.id}/events/?environment=production&per_page=50`),
        ]);
        const event = trimEvent(latest);
        return {
            id: issue.id,
            shortId: issue.shortId,
            title: issue.title,
            level: issue.level,
            count: Number(issue.count),
            firstSeen: issue.firstSeen,
            lastSeen: issue.lastSeen,
            link: issue.permalink,
            release: event.release,
            event,
            // One issue can hold different errors; the latest event alone hides that.
            recentEvents: recent.map((e) => ({ date: e.dateCreated, message: (e.title || e.message || '').slice(0, 200) })),
        };
    }));

    const handled = readJson('state.json', { sentry: {} }).sentry;
    const contains = new Map(await Promise.all(issues.map(async ({ shortId, release }) => {
        const commit = handled[shortId]?.commit;
        if (!commit || !release) return [shortId, false];
        // 1 means "does not contain it". Any other failure is unknown, and then the issue comes back.
        return [shortId, (await run('git', ['merge-base', '--is-ancestor', commit, release])).code !== 1];
    })));
    return issues.filter((issue) => openSentryIssues([issue], handled, () => contains.get(issue.shortId)).length > 0);
}

async function guidance() {
    const issues = await gh('issue', 'list', '-R', REPO, '--label', 'needs-guidance', '--state', 'open',
        '--limit', '100', '--json', 'number,title,body,comments');
    return issues.map(({ comments, ...issue }) => ({ ...issue, answers: ownerAnswers(comments) }));
}

async function pullRequests() {
    const prs = await gh('pr', 'list', '-R', REPO, '--state', 'open', '--limit', '100',
        '--json', 'number,title,author,headRefName,isCrossRepository,labels,createdAt');
    const rows = prs.map(({ author, labels, ...pr }) => ({ ...pr, author: author.login, labels: labels.map((l) => l.name) }));
    return {
        dependabot: rows.filter((pr) => pr.author === 'app/dependabot'),
        nightly: rows.filter((pr) => pr.headRefName.startsWith('nightly/') && !pr.isCrossRepository),
    };
}

async function brokenMain() {
    const [latest] = await gh('run', 'list', '-R', REPO, '--branch', 'main', '--workflow', 'security.yml',
        '--status', 'completed', '--limit', '1', '--json', 'databaseId,conclusion,headSha,url');
    return latest && latest.conclusion !== 'success' ? latest : null;
}

const alerts = async () => (await gh('api', `repos/${REPO}/dependabot/alerts?state=open&per_page=100`)).map((a) => ({
    number: a.number,
    package: a.dependency.package.name,
    scope: a.dependency.scope,
    severity: a.security_advisory.severity,
    advisory: a.security_advisory.ghsa_id,
    fixedIn: a.security_vulnerability.first_patched_version?.identifier ?? null,
}));

/** From the lockfile, because the packages are not installed yet. npm exits 1 when it finds something. */
async function audit() {
    const { stdout, stderr } = await run('npm', ['audit', '--package-lock-only', '--json']);
    try {
        return JSON.parse(stdout);
    } catch {
        throw new Error(`npm audit failed: ${stderr.trim().slice(0, 300)}`);
    }
}

const now = new Date();
const [prs, guidanceIssues, mainCi, securityAlerts, sentryOpen, auditReport] = await Promise.all([
    pullRequests(), guidance(), brokenMain(), alerts(), sentryIssues(), audit(),
]);
const week = Math.floor(now.getTime() / (7 * 24 * 3600 * 1000));
const sweep = now.getDay() === WEDNESDAY ? SWEEP_AREAS[week % SWEEP_AREAS.length] : null;
// Held PRs are looked at again once a week, together with the sweep.
const due = (pr) => sweep || !pr.labels.some((l) => ['nightly-hold', 'needs-guidance'].includes(l));
// npm knows some advisories before GitHub raises an alert, or ones it never raises.
const npmWarnings = auditWarnings(auditReport, {
    alerts: securityAlerts.map((a) => a.advisory),
    waiting: readJson('state.json', {}).audit,
    recheck: sweep !== null,
});

const input = {
    date: now.toISOString(),
    answers: guidanceIssues.filter((i) => i.answers.length > 0),
    waiting: guidanceIssues.filter((i) => i.answers.length === 0).map(({ number, title }) => ({ number, title })),
    brokenMain: mainCi,
    securityAlerts,
    auditWarnings: npmWarnings,
    dependabotPrs: prs.dependabot.filter(due),
    nightlyPrs: prs.nightly.filter(due),
    sentry: sentryOpen,
    sweep,
};
writeJson('input.json', input);

const counts = {
    answers: input.answers.length, waiting: input.waiting.length, brokenMain: mainCi ? 1 : 0,
    alerts: securityAlerts.length, audit: npmWarnings.length, dependabot: input.dependabotPrs.length, nightly: input.nightlyPrs.length,
    sentry: sentryOpen.map((i) => i.shortId).join(',') || 0, sweep: sweep ?? 'no',
};
console.log(Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' '));
const hasWork = [input.answers, securityAlerts, npmWarnings, input.dependabotPrs, input.nightlyPrs, sentryOpen].some((l) => l.length > 0);
process.exitCode = hasWork || mainCi || sweep ? 0 : 10;
