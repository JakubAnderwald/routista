// Shared I/O helpers of the nightly maintenance scripts.

import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '../..');
export const STATE_DIR = join(ROOT, '.nightly');

/** Runs a program without a shell. Never rejects: callers decide what a failure means. */
export function run(command, args, { timeoutSec = 120, cwd = ROOT, env = process.env } = {}) {
    return new Promise((done) => {
        const options = { cwd, env, timeout: timeoutSec * 1000, maxBuffer: 64 * 1024 * 1024 };
        execFile(command, args, options, (error, stdout, stderr) => {
            const code = error ? (Number.isInteger(error.code) ? error.code : 1) : 0;
            done({ code, stdout, stderr, timedOut: error?.killed === true });
        });
    });
}

/** `gh` output as JSON. Throws, so missing data is never mistaken for "nothing to do". */
export async function gh(...args) {
    const { code, stdout, stderr } = await run('gh', args);
    if (code !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${stderr.trim().slice(0, 300)}`);
    return JSON.parse(stdout);
}

/** KEY=value lines of ~/routista-secrets/nightly.env. The process environment wins. */
export function secrets() {
    const file = join(homedir(), 'routista-secrets/nightly.env');
    const lines = readFileSync(file, 'utf8').matchAll(/^([A-Z_]+)=(.*)$/gm);
    return { ...Object.fromEntries([...lines].map((m) => [m[1], m[2].trim()])), ...process.env };
}

export function readJson(name, fallback) {
    try {
        return JSON.parse(readFileSync(join(STATE_DIR, name), 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return fallback;
        throw error;
    }
}

export function writeJson(name, value) {
    writeFileSync(join(STATE_DIR, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export const sleep = (sec) => new Promise((done) => setTimeout(done, sec * 1000));
