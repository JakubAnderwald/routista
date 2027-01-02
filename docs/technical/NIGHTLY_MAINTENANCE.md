# Nightly Maintenance

A Claude Code session on the Mac mini maintains this repo every night at 03:00: Dependabot PRs,
security alerts, `npm audit` warnings, Sentry issues, a broken `main` and, on Wednesdays, a review of one area of the app.
It merges what it can verify and asks Jakub about the rest. Code: `scripts/nightly/`.

## Answering and pausing

- **Questions** are GitHub issues labelled `needs-guidance`, with an email linking to them. Reply on the
  issue; the next night's run acts on it. Only comments by `JakubAnderwald` count.
- **Email** comes only when something was merged, needs an answer, or failed.
- **Pause:** `touch ~/code/routista-nightly/.nightly/PAUSED`. Delete the file to resume.
- **Stop one PR:** label it `nightly-hold` (looked at again on Wednesdays) or `needs-guidance`.
- **Run now:** `launchctl kickstart gui/$(id -u)/eu.routista.nightly`
- **Remove:** `scripts/nightly/install.sh --uninstall`
- **Logs:** `~/code/routista-nightly/.nightly/logs/`, kept for 30 days.

## How a night goes

1. `nightly.sh` resets the job's own clone, `~/code/routista-nightly`, to `origin/main`. Other checkouts are
   never touched.
2. `collect.mjs` writes the work to `.nightly/input.json`. With no work, the night ends here without Claude.
   If a source can't be read, the run fails and says so.
   `npm audit` warnings of every severity count as work, also without a GitHub alert. One without a good fix is
   recorded by `audit-wait.mjs` in `.nightly/state.json` and comes back on Wednesdays or when its severity changes.
3. One Claude session follows `prompt.md`, for at most 3 hours.
4. A second session, which can only send mail, sends the report.

## What may be merged

`merge.mjs` is the job's only way to merge. The rules are in `rules.mjs` (tests: `tests/unit/nightlyRules.test.ts`):

- Only Dependabot PRs, and `nightly/*` branches of this repo opened by the owner's account. Never forks.
- `security`, SonarCloud and Vercel are green, no review thread is open, and nothing is labelled to wait.
- The job's own PRs pass a CodeRabbit CLI review with no major finding. When CodeRabbit's rate limit is reached,
  the merge waits up to an hour, runs every check again and goes ahead if they pass. If the limit is still
  there, or it is too late in the night, the PR stays open for the next night.
- The smoke test (`tests/e2e/preview-smoke.mjs`, from `main`) passes on the preview and on production.
- Changes to the job itself, agent rules or CI need Jakub. Dependabot may update workflow files.
- At most 6 merges a night.

Vercel can miss a push to `main` ([#187](https://github.com/JakubAnderwald/routista/issues/187)). When it has no
deployment of the merge after 2 minutes, `deploy.mjs` requests one.

After a merge it tests production. If that fails twice, it runs `vercel rollback` and merges nothing else that night.
A merge that never went live is not rolled back, only reported.
**After a rollback, Vercel stops putting new `main` deployments live** until one is promoted by hand:
`vercel promote <url>`.

## Security

- The session reads text written by strangers (Sentry messages, changelogs). It has no MCP servers, so it
  can't reach email, and reading the secrets folders is denied. `collect.mjs` leaves out request and user data.
- Dependabot waits 5 days before it proposes a new version, so a hijacked release is likely found first.
  Security updates are not delayed.
- GitHub refuses direct pushes to `main` and merges without green required checks, for admins too.
- The rest are guard rails, not a sandbox: the session runs as Jakub's macOS user, with their GitHub login.

## Setup

1. Create `~/routista-secrets/nightly.env`, mode 600:

   | Variable | Purpose |
   |---|---|
   | `NIGHTLY_EMAIL` | Where reports go |
   | `SENTRY_READ_TOKEN` | Personal token: `event:read`, `org:read`, `project:read` |
   | `VERCEL_AUTOMATION_BYPASS_SECRET` | Opens previews for the smoke test. Without it nothing is merged |
   | `SENTRY_WRITE_TOKEN` | Optional, `event:write`: marks fixed issues resolved |

2. `scripts/nightly/install.sh`. Run it again to update its Node 26, Playwright or schedule.
3. Try it with `scripts/nightly/nightly.sh --dry-run`, which changes nothing on GitHub or in production.
