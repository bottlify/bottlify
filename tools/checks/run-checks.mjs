/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Runs every check of the code (`npm run check:boundaries`), a few at a time, and ends with one
 * list of those that failed: a red one hides no other. A check that passes prints its last line,
 * one that fails all it said.
 *
 *     node tools/checks/run-checks.mjs [NAME...]
 *
 * With names only the checks whose command holds one of them are run.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

/** The checks, each a script and its arguments; core's own come from its package.json. */
export const CHECKS = [
    'tools/checks/check-emit-options.mjs',
    'tools/checks/check-cork-settings.mjs',
    'tools/checks/check-budget-writes.mjs',
    'tools/checks/check-lock-release.mjs',
    'tools/checks/check-frame-writes.mjs',
    'tools/checks/check-routine-leaves.mjs',
    'tools/checks/check-scan-windows.mjs',
    'tools/checks/check-guest-pointers.mjs',
    'tools/checks/check-guest-access.mjs',
    'tools/checks/check-machine-buffer.mjs',
    'tools/checks/check-copies.mjs',
    'tools/checks/copy-inventory.mjs',
    'tools/checks/check-crossings.mjs',
    'tools/checks/check-pointer-outs.mjs',
    'tools/checks/check-wide-limits.mjs',
    'tools/checks/check-buffer-words.mjs',
    'tools/checks/check-wide-arguments.mjs',
    'tools/checks/check-wide-addresses.mjs',
    'tools/checks/check-wide-addresses.mjs --high 0x140000000 --known tools/checks/wide-addresses-high.json',
    'tools/checks/check-struct-tables.mjs',
    'tools/checks/check-text-codecs.mjs',
    'tools/checks/check-comment-length.mjs',
    'tools/checks/check-pointer-writes.mjs',
    'tools/checks/check-decision-numbers.mjs',
    'tools/checks/check-wall-bounds.mjs',
    'tools/checks/check-overlapped-layout.mjs',
    'tools/checks/check-store-protocol.mjs',
    'tools/checks/check-link-slots.mjs',
    'tools/checks/check-run-links.mjs',
    'tools/checks/check-volume-spread.mjs',
    'tools/checks/check-module-registries.mjs',
    'tools/checks/check-cache-fallbacks.mjs',
    'tools/checks/check-required-calls.mjs',
    'tools/checks/check-library-needs.mjs',
    'tools/checks/check-engine-thread.mjs',
    'tools/checks/emit-digest.mjs --check',
    'tools/checks/check-emit-density.mjs',
    'tools/checks/check-package-files.mjs',
    'tools/checks/check-out-before-park.mjs',
    'tools/checks/check-is-main.mjs',
    'tools/checks/check-catalog.mjs',
    'tools/docs/check.mjs',
    'tools/checks/check-code-width.mjs',
    'tools/checks/check-source-characters.mjs',
    'tools/checks/check-method-signatures.mjs',
    'tools/checks/check-top-loops.mjs',
    'tools/checks/check-control-structs.mjs',
];

/** At once at most: several hold all of core parsed, some up to a gigabyte. */
const AT_ONCE = 4;

/** @typedef {{ command: string, cwd: string }} Check */

/** Every check of the repository. @returns {Check[]} */
export function allChecks(){
    const core = join(REPO_ROOT, 'modules', 'core');
    const { scripts } = JSON.parse(readFileSync(join(core, 'package.json'), 'utf8'));
    return [...scripts['check:boundaries'].split(' && ').map((/** @type {string} */ command)=>
        ({ command: command.replace(/^node /, ''), cwd: core })),
    ...CHECKS.map(command=>({ command, cwd: REPO_ROOT }))];
}

/**
 * One check run to its end. One that cannot start or is killed failed.
 *
 * @param {Check} check
 * @returns {Promise<{ failed: boolean, said: string }>}
 */
function run({ command, cwd }){
    return new Promise(done=>{
        const child = spawn(process.execPath, command.split(' '), { cwd,
            stdio: ['ignore', 'pipe', 'pipe'] });
        /** @type {Buffer[]} */
        const said = [];
        child.stdout.on('data', chunk=>said.push(chunk));
        child.stderr.on('data', chunk=>said.push(chunk));
        const end = (/** @type {boolean} */ failed, /** @type {string} */ why)=>done({ failed,
            said: `${Buffer.concat(said).toString('utf8').trimEnd()}${why}` });
        child.on('error', e=>end(true, `\nnot started: ${e.message}`));
        child.on('close', (code, signal)=>end(code !== 0, signal ? `\nended by ${signal}` : ''));
    });
}

/**
 * @param {Check[]} checks @param {(line: string) => void} say @param {number} [atOnce]
 * @returns {Promise<string[]>} the commands that failed, in the checks' order
 */
export async function runChecks(checks, say, atOnce = Math.min(AT_ONCE, availableParallelism())){
    /** @type {Set<Check>} */
    const failed = new Set();
    const left = checks.values();
    await Promise.all(Array.from({ length: atOnce }, async()=>{
        for (const check of left)
        {
            const result = await run(check);
            if (result.failed)
            {
                failed.add(check);
                say(`FAILED ${check.command}\n${result.said}`);
            }
            else
            {
                say(result.said.split('\n').at(-1) || `${check.command}: passed`);
            }
        }
    }));
    return checks.filter(check=>failed.has(check)).map(check=>check.command);
}

if (isMain(import.meta.url))
{
    const names = process.argv.slice(2);
    const checks = allChecks().filter(({ command })=>
        names.length === 0 || names.some(name=>command.includes(name)));
    const failed = await runChecks(checks, line=>console.log(line));
    console.log(checks.length === 0 ? `\nno check named ${names.join(', ')}`
        : failed.length === 0 ? `\nall ${checks.length} checks passed`
            : `\n${failed.length} of ${checks.length} checks failed:\n  ${failed.join('\n  ')}`);
    process.exitCode = checks.length === 0 || failed.length > 0 ? 1 : 0;
}
