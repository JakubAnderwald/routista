// The only way the nightly job merges: node scripts/nightly/merge.mjs <pr> [--dry-run]
//
// Merging to main deploys to production, so this checks the PR, merges exactly the
// commit it checked, tests production and rolls back when that fails.
// Exit codes: 0 merged (or would merge), 2 refused, 3 merged, but not live or production failed.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mayBeLive, requestDeployment, vercelDeployments, waitUntilDeployed } from './deploy.mjs';
import { ROOT, STATE_DIR, gh, readJson, run, secrets, sleep, writeJson } from './lib.mjs';
import {
    MAX_MERGES_PER_NIGHT, MAX_REVIEW_WAIT_MIN, REPO, isDependabot, mergeBlockers, rateLimitWaitMin,
} from './rules.mjs';

const PRODUCTION = 'https://www.routista.eu';
const FIELDS = 'number,title,author,headRefName,headRefOid,isCrossRepository,state,isDraft,baseRefName,'
    + 'mergeable,labels,reviewDecision,changedFiles,statusCheckRollup';

const number = Number(process.argv[2]);
const dryRun = process.argv.includes('--dry-run') || process.env.NIGHTLY_DRY_RUN === '1';
if (!Number.isInteger(number) || number <= 0) {
    console.error('usage: merge.mjs <pr number> [--dry-run]');
    process.exit(2);
}

function refuse(reasons) {
    console.log(`REFUSED #${number}: ${reasons.join('; ')}`);
    process.exit(2);
}

async function readPr() {
    const [owner, name] = REPO.split('/');
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
        pullRequest(number:$number){reviewThreads(first:100){totalCount nodes{isResolved}}}}}`;
    const pr = await gh('pr', 'view', String(number), '-R', REPO, '--json', FIELDS);
    const [files, threads] = await Promise.all([
        gh('api', `repos/${REPO}/pulls/${number}/files?per_page=100`),
        gh('api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`),
    ]);
    // Read last: if the head has not moved, the files above belong to the commit we merge.
    const { headRefOid } = await gh('pr', 'view', String(number), '-R', REPO, '--json', 'headRefOid');
    if (headRefOid !== pr.headRefOid) refuse(['a new commit was pushed during the checks']);
    const { totalCount, nodes } = threads.data.repository.pullRequest.reviewThreads;
    // Threads beyond the first page were not read, so they count as unresolved.
    return { ...pr, files, unresolvedThreads: nodes.filter((n) => !n.isResolved).length + (totalCount - nodes.length) };
}

/** Address of a commit's finished deployment, or null while there is none. */
async function deploymentUrl(sha, environment) {
    const [deployment] = await gh('api', `repos/${REPO}/deployments?sha=${sha}&environment=${environment}`);
    if (!deployment) return null;
    const [status] = await gh('api', `repos/${REPO}/deployments/${deployment.id}/statuses`);
    if (['failure', 'error'].includes(status?.state)) throw new Error(`${environment} deployment of ${sha.slice(0, 7)} failed`);
    return status?.state === 'success' ? status.environment_url : null;
}

/** Runs main's copy of the smoke test, so a PR cannot weaken the test it has to pass. */
async function smoke(url, label) {
    const env = { ...process.env };
    if (url !== PRODUCTION) env.VERCEL_AUTOMATION_BYPASS_SECRET = secrets().VERCEL_AUTOMATION_BYPASS_SECRET;
    const result = await run('node', [join(ROOT, 'tests/e2e/preview-smoke.mjs'), url, label], { timeoutSec: 300, env });
    const failed = result.stdout.split('\n').filter((line) => line.includes('FAIL'));
    return { ok: result.code === 0, detail: failed.slice(0, 5).join(' | ') || result.stderr.trim().slice(0, 300) };
}

/** A production check gets a second try, so one slow page does not cause a rollback. */
async function productionOk(label) {
    const first = await smoke(PRODUCTION, label);
    if (first.ok) return first;
    await sleep(30);
    return smoke(PRODUCTION, `${label}-retry`);
}

/** CodeRabbit skips bots, and Dependabot PRs hold no code of ours to review. */
async function review(sha) {
    const dir = join(ROOT, `.worktrees/review-${number}`);
    try {
        await run('git', ['fetch', '-q', 'origin', 'main', sha]);
        const added = await run('git', ['worktree', 'add', '--force', '--detach', dir, sha]);
        if (added.code !== 0) return { ok: false, detail: added.stderr.trim().slice(0, 300) };
        const result = await run('coderabbit',
            ['review', '--agent', '--committed', '--base', 'origin/main', '--gate', 'major'],
            { cwd: dir, timeoutSec: 1200 });
        const ok = result.code === 0;
        return {
            ok,
            waitMin: ok ? null : rateLimitWaitMin(result.stdout),
            detail: (result.stdout + result.stderr).trim().slice(-3000),
        };
    } finally {
        await run('git', ['worktree', 'remove', '--force', dir]);
        await rm(dir, { recursive: true, force: true });
    }
}

/** One merge at a time: two would overwrite run.json and could roll back each other. */
function lock() {
    const dir = join(STATE_DIR, 'merge.lock');
    const pidFile = join(dir, 'pid');
    try {
        mkdirSync(dir);
    } catch {
        let running = false;
        try {
            process.kill(Number(readFileSync(pidFile, 'utf8')), 0);
            running = true;
        } catch {
            // Left behind by a run that was killed.
        }
        if (running) refuse(['another merge is running, wait for it to finish']);
    }
    writeFileSync(pidFile, String(process.pid));
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
}

/** The merge commit, or null when GitHub did not merge. */
async function mergeNow(sha) {
    try {
        const merged = await gh('api', '--method', 'PUT', `repos/${REPO}/pulls/${number}/merge`,
            '-f', 'merge_method=squash', '-f', `sha=${sha}`);
        return merged.sha;
    } catch (error) {
        // The answer can get lost after GitHub merged, and then production still needs its check.
        console.error(error.message);
        await sleep(5);
        const now = await gh('pr', 'view', String(number), '-R', REPO, '--json', 'state,mergeCommit,headRefOid');
        return now.state === 'MERGED' && now.headRefOid === sha ? now.mergeCommit.oid : null;
    }
}

/** The session's time limit would kill a merge before its production check or rollback. */
function tooLate(inMin = 0) {
    return Date.now() / 1000 + inMin * 60 > Number(process.env.NIGHTLY_MERGE_CUTOFF ?? Infinity);
}

/** Refuses unless every check passes. Returns how long to wait when only CodeRabbit's limit is in the way. */
async function check(expectedSha) {
    if (tooLate()) refuse(['too late to start a merge tonight']);
    const pr = await readPr();
    const blockers = mergeBlockers(pr);
    if (blockers.length > 0) refuse(blockers);

    const sha = pr.headRefOid;
    if (expectedSha && sha !== expectedSha) refuse(['a new commit was pushed while waiting for CodeRabbit']);
    const preview = await deploymentUrl(sha, 'Preview');
    if (!preview) refuse(['no finished preview deployment for the head commit']);

    // The baseline tells a broken PR apart from a production that was already broken.
    const [previewResult, baseline, reviewResult] = await Promise.all([
        smoke(preview, `pr-${number}`),
        productionOk('baseline'),
        isDependabot(pr) ? { ok: true } : review(sha),
    ]);
    // Only a rate limit sets waitMin. Any other failed review is refused below.
    const waitMin = reviewResult.waitMin ?? null;
    const failures = [];
    if (!previewResult.ok) failures.push(`preview smoke test failed: ${previewResult.detail}`);
    if (!baseline.ok) failures.push(`production already fails its smoke test: ${baseline.detail}`);
    if (!reviewResult.ok && waitMin === null) {
        failures.push(`CodeRabbit found major problems or could not run:\n${reviewResult.detail}`);
    }
    if (failures.length > 0) refuse(failures);
    return { pr, sha, waitMin };
}

/** Waits out CodeRabbit's rate limit, then checks everything again: a lot can change in that time. */
async function checkWhenReviewed() {
    let waited = 0;
    let expectedSha;
    for (;;) {
        const { pr, sha, waitMin } = await check(expectedSha);
        if (waitMin === null) return { pr, sha };
        expectedSha = sha;
        waited += waitMin;
        if (waited > MAX_REVIEW_WAIT_MIN || tooLate(waitMin)) {
            refuse([`CodeRabbit rate limit, next review possible in ${waitMin} minutes. Nothing is wrong with the PR`]);
        }
        console.log(`CodeRabbit rate limit, checking again in ${waitMin} minutes`);
        await sleep(waitMin * 60);
    }
}

if (tooLate()) refuse(['too late to start a merge tonight']);
lock();
const night = readJson('run.json', { merges: [], stopped: null });
if (night.stopped) refuse([`merging is stopped for tonight: ${night.stopped}`]);
if (night.merges.length >= MAX_MERGES_PER_NIGHT) refuse([`already merged ${MAX_MERGES_PER_NIGHT} PRs tonight`]);

if (!secrets().VERCEL_AUTOMATION_BYPASS_SECRET) refuse(['VERCEL_AUTOMATION_BYPASS_SECRET is not set, so the preview cannot be tested']);

const { pr, sha } = await checkWhenReviewed();

const [{ sha: mainBefore }] = await gh('api', `repos/${REPO}/commits?sha=main&per_page=1`);
const previous = await deploymentUrl(mainBefore, 'Production');
if (!previous) refuse(['production is still deploying, or there is no deployment to roll back to']);

if (dryRun) {
    console.log(`WOULD MERGE #${number} at ${sha.slice(0, 7)}: ${pr.title}`);
    process.exit(0);
}

const commit = await mergeNow(sha);
if (!commit) refuse(['GitHub did not merge it']);
// Written before the checks below, so a crash cannot lose track of the merge.
night.merges.push({ number, title: pr.title, commit, at: new Date().toISOString() });
night.stopped = `checks after merging #${number} did not finish`;
writeJson('run.json', night);

const io = {
    sleep, vercelDeployments, requestDeployment, log: console.log,
    finishedUrl: (sha) => deploymentUrl(sha, 'Production'),
};
let problem = null;
try {
    await waitUntilDeployed(commit, io);
    const after = await productionOk(`after-${number}`);
    if (!after.ok) problem = `the smoke test failed on production: ${after.detail}`;
} catch (error) {
    problem = error.message;
}

if (!problem) {
    night.stopped = null;
    writeJson('run.json', night);
    console.log(`MERGED #${number} as ${commit}, production checked`);
    process.exit(0);
}

let outcome;
if (await mayBeLive(commit, io)) {
    const rollback = await run('vercel', ['rollback', previous, '--yes'], { timeoutSec: 300 });
    const restored = rollback.code === 0 && (await productionOk(`rollback-${number}`)).ok;
    outcome = restored ? `Rolled back to ${previous}` : `ROLLBACK TO ${previous} FAILED OR DID NOT HELP`;
    if (rollback.code !== 0) outcome += `: ${rollback.stderr.trim().slice(-300)}`;
} else {
    const still = await productionOk(`not-live-${number}`);
    outcome = `It never went live, so nothing was rolled back. Production still runs ${previous} and `
        + (still.ok ? 'passes its smoke test' : `FAILS ITS SMOKE TEST: ${still.detail}`);
}
night.stopped = `#${number} was merged but ${problem}. ${outcome}`;
writeJson('run.json', night);
console.log(`PRODUCTION PROBLEM: ${night.stopped}`);
process.exit(3);
