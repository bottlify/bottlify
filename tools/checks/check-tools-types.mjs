/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a tool no longer fits what it calls: lint reads a file alone, and the browser gates
 * run in CI only, so an import that was gone or an argument that became required stood broken for
 * weeks. TypeScript reads all of tools/ (`tools/jsconfig.json`, the pages' `/src/` imports
 * mapped to the sources), as `npm run typecheck` reads the modules.
 *
 * Nowhere in tools/ may an import be missing or a call have the wrong number of arguments
 * (`BROKEN`), and the folders in `WHOLE` have no error at all. The other errors there are today are
 * the baseline (`tools-types-baseline.json`), a count by file. It only shrinks: a file with fewer
 * fails too, until `--write` writes the smaller count, and `--write` takes no new one.
 *
 *     node tools/checks/check-tools-types.mjs [--write] [--list]
 */

import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const BASELINE = new URL('./tools-types-baseline.json', import.meta.url);

/** Held to no error: what runs in a browser alone, which no test of Node's sees break. */
const WHOLE = [/^tools\/gates\//, /^tools\/bench\/(?:arm|stand|stand\.worker)\.js$/];

/** A module, or a name of one, that is not there; a call of too few or too many arguments. */
const BROKEN = new Set(['TS2305', 'TS2307', 'TS2459', 'TS2551', 'TS2554', 'TS2555', 'TS2614',
    'TS2724']);

/** Modules another program has, or another repository beside this one. */
const ELSEWHERE = ['electron', 'bun:jsc', '../../../bottlify-ui/gamehub/tools/steam-client.mjs',
    '../../../bottlify-ui/gamehub/tools/steam-tickets.mjs'];

/** @typedef {{ file: string, line: number, code: string, text: string }} TypeFault */

/**
 * The compiler's errors, one each: what explains one is indented under it.
 *
 * @param {string} said @returns {TypeFault[]}
 */
export function faultsIn(said){
    return said.split('\n').flatMap(one=>{
        const match = /^(\S.*?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(one.trimEnd());
        return match ? [{ file: match[1].replaceAll('\\', '/'), line: Number(match[2]),
            code: match[3], text: match[4] }] : [];
    }).filter(({ code, text })=>code !== 'TS2307'
        || !ELSEWHERE.some(name=>text.includes(`'${name}'`)));
}

/**
 * What is wrong against the baseline, and the baseline lowered to what there is.
 *
 * @param {TypeFault[]} faults @param {Record<string, number>} baseline
 * @returns {{ wrong: string[], lower: Record<string, number> }}
 */
export function judge(faults, baseline){
    const say = (/** @type {TypeFault} */ { file, line, code, text })=>
        `${file}:${line}: ${code} ${text}`;
    // A file that does not parse (TS1xxx) keeps the compiler from the types of every other: it
    // says nothing else then. In a comment it says one of these beside the rest.
    if (faults.length > 0 && faults.every(({ code })=>/^TS1\d{3}$/.test(code)))
    {
        return { wrong: [...faults.map(say), 'types not read, in any file: mend that first'],
            lower: baseline };
    }
    const never = faults.filter(({ file, code })=>BROKEN.has(code)
        || !file.startsWith('tools/') || WHOLE.some(one=>one.test(file)));
    /** @type {Map<string, TypeFault[]>} */
    const rest = new Map();
    for (const fault of faults.filter(one=>!never.includes(one)))
    {
        rest.set(fault.file, [...rest.get(fault.file) ?? [], fault]);
    }
    const wrong = never.map(say);
    /** @type {Record<string, number>} */
    const lower = {};
    for (const file of [...new Set([...Object.keys(baseline), ...rest.keys()])].sort())
    {
        const found = rest.get(file) ?? [];
        const known = baseline[file] ?? 0;
        if (found.length > known)
        {
            wrong.push(`${file}: ${found.length} type errors, the baseline ${known}:`,
                ...found.map(one=>`  ${say(one)}`));
        }
        else if (found.length < known)
        {
            wrong.push(`${file}: ${found.length} type errors, fewer than the baseline ${known}:`
                + ' lower it (--write)');
        }
        if (Math.min(found.length, known) > 0)
        {
            lower[file] = Math.min(found.length, known);
        }
    }
    return { wrong, lower };
}

/** What the compiler says of tools/. It failing to run is an error, not a clean tree. */
function compile(){
    const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
    return new Promise((done, failed)=>{
        execFile(process.execPath, ['--max-old-space-size=4096', tsc, '--project',
            'tools/jsconfig.json', '--pretty', 'false'], { cwd: REPO_ROOT,
            maxBuffer: 1 << 28 }, (error, stdout, stderr)=>{
            // 2 is its answer where it found errors.
            const found = faultsIn(stdout);
            return error && (error.code !== 2 || !/: error TS\d+: /.test(stdout))
                ? failed(new Error(`tsc: ${stderr || stdout || error.message}`)) : done(found);
        });
    });
}

if (isMain(import.meta.url))
{
    const faults = /** @type {TypeFault[]} */ (await compile());
    if (process.argv.includes('--list'))
    {
        faults.forEach(({ file, line, code, text })=>
            console.log(`${file}:${line}: ${code} ${text}`));
    }
    let baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    if (process.argv.includes('--write'))
    {
        baseline = judge(faults, baseline).lower;
        writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 4)}\n`);
    }
    const { wrong } = judge(faults, baseline);
    if (wrong.length > 0)
    {
        console.error(`check-tools-types:\n  ${wrong.join('\n  ')}`);
    }
    console.log(`check-tools-types: ${faults.length} type errors in tools/, ${
        Object.values(baseline).reduce((/** @type {number} */ sum, one)=>sum + one, 0)}`
        + ' in the baseline, no import missing and no call short of an argument allowed');
    process.exitCode = wrong.length > 0 ? 1 : 0;
}
