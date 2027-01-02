/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every rule of the code held at once (`npm run check:boundaries`): the checks run beside one
 * another, each in a process of its own as it is run by hand, and all of them whatever the
 * others say - chained with `&&`, the first red hid the reds after it for days.
 *
 *     node tools/checks/run-checks.mjs [--only RE] [--jobs N]
 *
 * A check that ends well says one line, what it looked at; one that ends well and says
 * nothing has not shown it ran, and is red. The reds are said whole at the end. The checks
 * do not share a reading of the tree: all its sources are read in 0.2 s, and what takes a
 * check long is what it does with them.
 */

import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';

/**
 * The checks, each a script from the root and its arguments: the long ones first, so the
 * last to end is not one of them begun late. A script of a module's runs in the module.
 */
export const CHECKS = [
    'tools/checks/copy-inventory.mjs',
    'tools/checks/check-wide-addresses.mjs --high 0x140000000'
        + ' --known tools/checks/wide-addresses-high.json',
    'tools/checks/check-tools-types.mjs',
    'tools/checks/check-reference-tests.mjs',
    'tools/checks/check-doorbell-places.mjs',
    'tools/checks/check-wasm-places.mjs',
    'tools/checks/check-unsigned-places.mjs',
    'tools/checks/check-rust-atomics.mjs',
    'tools/checks/check-cellar-numbers.mjs',
    'tools/checks/check-kept-rooms.mjs',
    'tools/checks/check-view-lengths.mjs',
    'tools/checks/check-float-copies.mjs',
    'tools/bench/stand.mjs --work',
    'tools/checks/check-wide-addresses.mjs',
    'tools/checks/check-guest-pointers.mjs',
    'tools/checks/check-byte-atomics.mjs',
    'tools/checks/check-engine-promises.mjs',
    'tools/checks/check-copies.mjs',
    'tools/checks/emit-digest.mjs --check',
    'tools/checks/check-code-width.mjs',
    'tools/checks/check-emit-density.mjs',
    'tools/checks/check-region-makes.mjs',
    'modules/core/scripts/check-boundaries.mjs',
    'modules/core/scripts/check-thread-after-await.mjs',
    'modules/core/scripts/check-deterministic-math.mjs',
    'modules/core/scripts/check-link-handlers.mjs',
    'tools/checks/check-buffer-identity.mjs',
    'tools/checks/check-buffer-words.mjs',
    'tools/checks/check-budget-writes.mjs',
    'tools/checks/check-cache-fallbacks.mjs',
    'tools/checks/check-catalog.mjs',
    'tools/checks/check-cellar-commit.mjs',
    'tools/checks/check-comment-length.mjs',
    'tools/checks/check-compare-pages.mjs',
    'tools/checks/check-control-structs.mjs',
    'tools/checks/check-core-glue.mjs',
    'tools/checks/check-core-tables.mjs',
    'tools/checks/check-state-words.mjs',
    'tools/checks/check-block-words.mjs',
    'tools/checks/check-wasm-callers.mjs',
    'tools/checks/check-cork-settings.mjs',
    'tools/checks/check-crossings.mjs',
    'tools/checks/check-crt-names.mjs',
    'tools/checks/check-decision-numbers.mjs',
    'tools/checks/check-emit-options.mjs',
    'tools/checks/check-emit-places.mjs',
    'tools/checks/check-export-releases.mjs',
    'tools/checks/check-thread-loads.mjs',
    'tools/checks/check-frame-writes.mjs',
    'tools/checks/check-gl-state-writes.mjs',
    'tools/checks/check-guest-access.mjs',
    'tools/checks/check-is-main.mjs',
    'tools/checks/check-library-needs.mjs',
    'tools/checks/check-link-slots.mjs',
    'tools/checks/check-lock-release.mjs',
    'tools/checks/check-machine-buffer.mjs',
    'tools/checks/check-method-signatures.mjs',
    'tools/checks/check-signatures.mjs',
    'tools/checks/check-module-registries.mjs',
    'tools/checks/check-no-room.mjs',
    'tools/checks/check-option-shapes.mjs',
    'tools/checks/check-out-before-park.mjs',
    'tools/checks/check-out-widths.mjs',
    'tools/checks/check-overlapped-layout.mjs',
    'tools/checks/check-package-files.mjs',
    'tools/checks/check-pointer-outs.mjs',
    'tools/checks/check-pointer-writes.mjs',
    'tools/checks/check-required-calls.mjs',
    'tools/checks/check-routine-leaves.mjs',
    'tools/checks/check-run-links.mjs',
    'tools/checks/check-scan-windows.mjs',
    'tools/checks/check-source-characters.mjs',
    'tools/checks/check-stack-pointer.mjs',
    'tools/checks/check-stale-views.mjs',
    'tools/checks/check-store-protocol.mjs',
    'tools/checks/check-struct-tables.mjs',
    'tools/checks/check-text-codecs.mjs',
    'tools/checks/check-text-pairs.mjs',
    'tools/checks/check-top-loops.mjs',
    'tools/checks/check-undefined-fill.mjs',
    'tools/checks/check-rare-closures.mjs',
    'tools/checks/check-garbage-forms.mjs',
    'tools/checks/check-kept-arguments.mjs',
    'tools/checks/check-caller-after-wait.mjs',
    'tools/checks/check-volume-spread.mjs',
    'tools/checks/check-wall-bounds.mjs',
    'tools/checks/check-wide-arguments.mjs',
    'tools/checks/check-wide-limits.mjs',
    'tools/docs/check.mjs',
];

/** Run by themselves, before the rest: they hold so much (4 GB for the copies, over every type of
 * core's) that beside three others the system ends one for the memory. */
const ALONE = new Set(['tools/checks/copy-inventory.mjs']);

/** The checks run elsewhere, and where. @type {Record<string, string>} */
export const ELSEWHERE = {
    'tools/checks/check-bundle-characters.mjs': 'reads the built bundles, after npm run build',
    'tools/checks/check-garbage.mjs': 'timed alone, by zero-garbage.itest.js (test:realtime)',
    'tools/checks/check-live-heap.mjs': 'by live-heap.itest.js (test:integration)',
    'modules/core/scripts/check-package.mjs': 'packs the built package, at its publishing',
};

/** @typedef {{ check: string, failed: string | null, said: string, seconds: number }} Outcome */

/**
 * Runs one check to its end.
 *
 * @param {string} check @param {string} [root]
 * @returns {Promise<Outcome>}
 */
export function runCheck(check, root = REPO_ROOT){
    const [script, ...args] = check.split(' ');
    const module = /^modules\/[^/]+/.exec(script)?.[0] ?? '.';
    const began = performance.now();
    return new Promise(resolve=>{
        const child = spawn(process.execPath, [join(root, script), ...args],
            { cwd: join(root, module), stdio: ['ignore', 'pipe', 'pipe'] });
        /** @type {Buffer[]} */
        const said = [];
        child.stdout.on('data', data=>said.push(data));
        child.stderr.on('data', data=>said.push(data));
        /** @param {string | null} failed */
        const end = failed=>{
            const text = Buffer.concat(said).toString().trim();
            resolve({ check, said: text, seconds: (performance.now() - began) / 1000,
                failed: failed ?? (text === '' ? 'said nothing of what it looked at' : null) });
        };
        child.on('error', error=>end(`did not start: ${error.message}`));
        child.on('close', (code, signal)=>end(signal !== null ? `ended by ${signal}`
            : code !== 0 ? `exit code ${code}` : null));
    });
}

/**
 * Runs every check, `jobs` at once.
 *
 * @param {string[]} checks @param {number} jobs @param {(outcome: Outcome) => void} ended
 * @param {string} [root]
 * @returns {Promise<Outcome[]>}  in the order of `checks`
 */
export async function runChecks(checks, jobs, ended, root = REPO_ROOT){
    /** @type {Outcome[]} */
    const outcomes = new Array(checks.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(jobs, checks.length) }, async()=>{
        while (next < checks.length)
        {
            const at = next++;
            outcomes[at] = await runCheck(checks[at], root);
            ended(outcomes[at]);
        }
    }));
    return outcomes;
}

/** @param {string[]} argv */
async function main(argv){
    const only = new RegExp(option(argv, '--only', '') ?? '');
    const checks = CHECKS.filter(check=>only.test(check));
    if (checks.length === 0)
    {
        console.error(`run-checks: no check matches ${only}`);
        return 1;
    }
    const began = performance.now();
    /** @param {Outcome} outcome */
    const ended = ({ check, failed, said, seconds })=>{
        const what = failed === null ? said.split('\n').at(-1) : `${check}: ${failed}`;
        const mark = failed === null ? 'ok ' : 'RED';
        console.log(`${mark} ${seconds.toFixed(1).padStart(5)} s  ${what}`);
    };
    const alone = checks.filter(check=>ALONE.has(check));
    const outcomes = [...await runChecks(alone, 1, ended),
        ...await runChecks(checks.filter(check=>!ALONE.has(check)),
            number(argv, '--jobs', availableParallelism()), ended)];
    const red = outcomes.filter(({ failed })=>failed !== null);
    for (const { check, failed, said } of red)
    {
        console.error(`\n== node ${check}: ${failed}\n${said}`);
    }
    console.log(`\n${checks.length} checks, ${red.length} red, ${
        ((performance.now() - began) / 60000).toFixed(1)} min`);
    return red.length > 0 ? 1 : 0;
}

if (isMain(import.meta.url))
{
    process.exitCode = await main(process.argv.slice(2));
}
