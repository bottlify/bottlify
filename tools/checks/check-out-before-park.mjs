/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a handler writes into guest memory (an out-parameter, a
 * structure it fills) and only then parks its thread: the program wakes with
 * the value from before the wait.
 *
 * GetOverlappedResult with a wait wrote the byte count, then slept; the read
 * it waited on finished meanwhile and the call answered TRUE with 0 bytes
 * (pipes-across failed under load). What a parked call owes is written as the
 * wait ends - `kernel.whenResumed(thread, work)` - or by the operation that
 * completes it.
 *
 * Text-based: the write is a line at the body indentation of a block that
 * encloses the park, in the same function and before it. A write that is
 * meant (a value no wait can change: the handler's own bookkeeping in memory)
 * carries `// before-park: <why>` on its line.
 *
 *     node tools/checks/check-out-before-park.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

/** A store into guest memory, however the layer spells it. */
const WRITE = new RegExp(String.raw`\b(guest|memory|mem|host)\.(set|put|write|fill|copy|zero)\w*\(`
    + String.raw`|\.(setUint(8|16|32)|setBigUint64)\(`);
/** The calls that park the running thread. */
const PARK = /\b(host\.park|deps\.park|parkOn|host\.waitForObjects(OrInput)?)\(|\bkernel\.(block|waitAny|waitAll|waitOne)\(/;
const OPENER = /(=>\s*\{|\bfunction\b[^)]*\)\s*\{|^\s*(async\s+)?[\w$]+\([^)]*\)\s*\{)\s*$/;
const STATEMENT = /^\s*(if|for|while|switch|catch|else|try|do|finally)\b/;
const indent = (/** @type {string} */ line)=>line.length - line.trimStart().length;
const quiet = (/** @type {string} */ line)=>line.trim() === '' || /^\s*(\/\/|\*|\/\*)/.test(line);

/**
 * @param {string} source
 * @returns {{ park: number, write: number, text: string }[]}  1-based lines
 */
export function writesBeforePark(source){
    const lines = source.split(/\r?\n/);
    const found = [];
    for (const [at, line] of lines.entries())
    {
        if (quiet(line) || !PARK.test(line) || /=>\s*[^{\s]/.test(line))
        {
            continue;
        }
        let level = indent(line);
        for (let back = at - 1; back >= 0; back--)
        {
            const earlier = lines[back];
            if (quiet(earlier))
            {
                continue;
            }
            const depth = indent(earlier);
            if (depth < level)
            {
                level = depth;
                if (OPENER.test(earlier) && !STATEMENT.test(earlier))
                {
                    break;
                }
                continue;
            }
            if (depth === level && WRITE.test(earlier) && !/before-park:/.test(earlier))
            {
                found.push({ park: at + 1, write: back + 1, text: earlier.trim() });
            }
        }
    }
    return found;
}

if (isMain(import.meta.url))
{
    const files = execFileSync('git', ['ls-files', 'modules/core/src/layers'],
        { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n')
        .filter(file=>/\.js$/.test(file) && !/\.(i?test|fixture)\.js$/.test(file));
    const failures = files.flatMap(file=>writesBeforePark(
        readFileSync(join(REPO_ROOT, file), 'utf8')).map(one=>`${file}:${one.write}: ${one.text}`
        + ` (parks at line ${one.park})`));
    if (failures.length > 0)
    {
        console.error('a handler writes guest memory and then parks: the program wakes with the'
            + ' value from before the wait; write it as the wait ends (kernel.whenResumed):');
        for (const line of failures)
        {
            console.error(`  ${line}`);
        }
        process.exit(1);
    }
    console.log(`check-out-before-park: ${files.length} files, no write ahead of a park`);
}
