// Records that an npm audit warning has no good fix yet, so it only comes back on Wednesdays
// or when its severity changes:
//   node scripts/nightly/audit-wait.mjs GHSA-xxxx-xxxx-xxxx

import { readJson, writeJson } from './lib.mjs';

const [advisory] = process.argv.slice(2);
if (!/^GHSA(-[0-9a-z]{4}){3}$/.test(advisory ?? '')) {
    console.error('usage: audit-wait.mjs GHSA-xxxx-xxxx-xxxx');
    process.exit(2);
}
const warning = (readJson('input.json', {}).auditWarnings ?? []).find((w) => w.advisory === advisory);
if (!warning) {
    console.error(`${advisory} is not in tonight's input`);
    process.exit(2);
}
if (process.env.NIGHTLY_DRY_RUN === '1') {
    console.log(`WOULD RECORD ${advisory} as waiting`);
    process.exit(0);
}
const state = readJson('state.json', { sentry: {} });
state.audit = { ...state.audit, [advisory]: { severity: warning.severity, at: new Date().toISOString() } };
writeJson('state.json', state);
console.log(`Recorded ${advisory} as waiting`);
