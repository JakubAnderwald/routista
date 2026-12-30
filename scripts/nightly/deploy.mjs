// Gets a merge into production. Vercel normally deploys every push to main, but it can miss
// one (#187), so this asks Vercel for the deployment when none has started.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, STATE_DIR, gh, run, writeJson } from './lib.mjs';
import { REPO } from './rules.mjs';

const POLL_SEC = 15;
/** 10 minutes in total. A build takes about one. */
const MAX_POLLS = 40;
/** After 2 minutes, a push Vercel received has long shown up there. */
const MISSING_AFTER_POLLS = 8;

/** `vercel api` output as JSON. Throws, so a failed call is never mistaken for "no deployment". */
async function vercelApi(path, ...args) {
    const { orgId } = JSON.parse(readFileSync(join(ROOT, '.vercel/project.json'), 'utf8'));
    const url = `${path}${path.includes('?') ? '&' : '?'}teamId=${orgId}`;
    const { code, stdout, stderr } = await run('vercel', ['api', url, '--raw', ...args]);
    let body = null;
    try {
        body = JSON.parse(stdout);
    } catch {
        // Reported below.
    }
    if (code !== 0 || !body || body.error) {
        throw new Error(`vercel api failed: ${(body?.error?.message ?? (stderr.trim() || stdout.trim())).slice(-300)}`);
    }
    return body;
}

/** Vercel's own list. GitHub only hears of a deployment once its build has finished. */
export async function vercelDeployments(sha) {
    const { projectId } = JSON.parse(readFileSync(join(ROOT, '.vercel/project.json'), 'utf8'));
    const { deployments } = await vercelApi(`/v6/deployments?projectId=${projectId}&target=production&sha=${sha}`);
    return deployments.filter((d) => d.meta?.githubCommitSha === sha);
}

/** Deploys the commit through Vercel's GitHub connection, exactly as a push would. */
export async function requestDeployment(sha) {
    const { projectId } = JSON.parse(readFileSync(join(ROOT, '.vercel/project.json'), 'utf8'));
    const [{ id: repoId }, [head]] = await Promise.all([
        gh('api', `repos/${REPO}`),
        gh('api', `repos/${REPO}/commits?sha=main&per_page=1`),
    ]);
    // Deploying an older commit would take the newer one offline.
    if (head.sha !== sha) throw new Error(`main has moved on to ${head.sha.slice(0, 7)}`);
    writeJson('deploy-request.json', {
        name: 'routista', project: projectId, target: 'production',
        gitSource: { type: 'github', repoId, ref: 'main', sha },
    });
    await vercelApi('/v13/deployments', '-X', 'POST', '--input', join(STATE_DIR, 'deploy-request.json'));
}

/**
 * Waits until the commit's production deployment has finished, and requests one if Vercel has none.
 * Throws when the deployment fails or takes too long. `io` holds the calls to the outside:
 * `finishedUrl(sha)` gives the address of a finished deployment, or null.
 */
export async function waitUntilDeployed(sha, io) {
    let note = '';
    for (let poll = 1; poll <= MAX_POLLS; poll++) {
        await io.sleep(POLL_SEC);
        const url = await io.finishedUrl(sha);
        if (url) return url;
        if (poll !== MISSING_AFTER_POLLS) continue;
        try {
            if ((await io.vercelDeployments(sha)).length > 0) continue;
            await io.requestDeployment(sha);
            note = '. Vercel had missed the merge, so a deployment was requested';
            io.log(`Vercel has no deployment of ${sha.slice(0, 7)}, requested one`);
        } catch (error) {
            // Vercel may still deploy it by itself, so keep waiting.
            note = `. Checking for a missed deployment failed: ${error.message}`;
            io.log(note.slice(2));
        }
    }
    throw new Error(`the production deployment did not finish in 10 minutes${note}`);
}

/**
 * Whether the commit is live or may still go live, so that a rollback makes sense. Without that,
 * a rollback changes nothing for visitors, but can stop Vercel from putting later deployments live.
 */
export async function mayBeLive(sha, io) {
    try {
        const deployments = await io.vercelDeployments(sha);
        return deployments.some((d) => !['ERROR', 'CANCELED'].includes(d.state));
    } catch {
        return true; // Unknown, so take the safe way.
    }
}
