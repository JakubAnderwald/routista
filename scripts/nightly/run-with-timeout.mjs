// node run-with-timeout.mjs <seconds> <command> [args...]
// macOS has no timeout(1). Exits 124 on the limit, like timeout(1) does, and ends the
// command's whole process group, so nothing it started keeps working afterwards.

import { spawn } from 'node:child_process';

const [seconds, command, ...args] = process.argv.slice(2);
if (!/^[1-9]\d*$/.test(seconds ?? '') || !command) {
    console.error('usage: run-with-timeout.mjs <seconds> <command> [args...]');
    process.exit(2);
}

const child = spawn(command, args, { stdio: 'inherit', detached: true });
let timedOut = false;

function killGroup(signal) {
    try {
        process.kill(-child.pid, signal);
    } catch {
        // The group is already gone.
    }
}
function stop() {
    killGroup('SIGTERM');
    setTimeout(() => killGroup('SIGKILL'), 10_000).unref();
}

setTimeout(() => { timedOut = true; stop(); }, Number(seconds) * 1000).unref();
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stop);

child.on('error', (error) => { console.error(error.message); process.exit(127); });
child.on('exit', (code) => {
    killGroup('SIGKILL');
    process.exit(timedOut ? 124 : code ?? 1);
});
