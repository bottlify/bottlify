/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Makes the generated files anew after a merge, conflicts in them included, and says what
 * changed. Run it with the sources' own conflicts resolved, before the merge is committed or
 * right after.
 *
 *     node tools/checks/after-merge.mjs
 *
 * What is made from sources alone is simply made. A baseline is not: most checks' `--write`
 * records what it finds, so a defect the merge brought would be approved unseen. Each is merged
 * by what either side changed in it, then only lowered to what the tree has; more than both
 * sides allow, by the check's own judgement, is told and stays red. What a person judges
 * (JUDGED) is left as it is and named.
 */

import { execFileSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { runChecks } from './run-checks.mjs';

/** Made whole from sources: the files, and what makes them. */
export const DERIVED = [
    { files: /^modules\/core\/src\/.*\.(?:x86|x64|calls)\.js$/,
        make: 'modules/core/scripts/build-guest-code.mjs' },
    { files: /^modules\/core\/src\/layers\/win32\/d3dx9\/compiler-version\.js$/,
        make: 'modules/core/scripts/build-compiler-version.mjs' },
    { files: /^modules\/core\/src\/process\/library-sizes\.js$/,
        make: 'modules/core/scripts/build-library-sizes.mjs' },
    { files: new RegExp('^modules/cork/src/(?:emit-rust(?:\\.built\\.js|(?:64)?\\.wasm)'
        + '|interp-(?:rust(?:-m64)?|run(?:64)?)\\.bytes\\.js|emit-rust/(?:tables|places)\\.rs)$'),
    make: 'modules/cork/scripts/build-emit-rust.mjs --changed' },
    { files: /^modules\/core\/src\/layers\/win32\/kernel32\/heap-kernel\.bytes\.js$/,
        make: 'modules/core/scripts/build-rust-bytes.mjs --changed' },
    { files: /^tools\/README\.md$/, make: 'tools/checks/check-catalog.mjs --write' },
    // Its tables only: the page around them is written by hand, so a conflict there is a source's.
    { files: null, make: 'tools/checks/check-cork-settings.mjs --write' },
    { files: null, make: 'tools/checks/check-option-shapes.mjs --write' },
];

/** The baselines that only shrink, by the check that writes each. @type {Record<string, string>} */
export const BASELINES = {
    'tools/checks/comment-length-baseline.json': 'tools/checks/check-comment-length.mjs',
    'tools/checks/copies-baseline.json': 'tools/checks/check-copies.mjs',
    'tools/checks/core-glue-baseline.json': 'tools/checks/check-core-glue.mjs',
    'tools/checks/copy-inventory-baseline.json': 'tools/checks/copy-inventory.mjs',
    'tools/checks/crossings-baseline.json': 'tools/checks/check-crossings.mjs',
    'tools/checks/float-copies-baseline.json': 'tools/checks/check-float-copies.mjs',
    'tools/checks/rare-closures-baseline.json': 'tools/checks/check-rare-closures.mjs',
    'tools/checks/garbage-forms-baseline.json': 'tools/checks/check-garbage-forms.mjs',
    'tools/checks/caller-after-wait-baseline.json': 'tools/checks/check-caller-after-wait.mjs',
    'tools/checks/thread-loads-baseline.json': 'tools/checks/check-thread-loads.mjs',
    'tools/checks/guest-access-baseline.json': 'tools/checks/check-guest-access.mjs',
    'tools/checks/machine-buffer-baseline.json': 'tools/checks/check-machine-buffer.mjs',
    'tools/checks/method-signatures-baseline.json': 'tools/checks/check-method-signatures.mjs',
    'tools/checks/no-room-baseline.json': 'tools/checks/check-no-room.mjs',
    'tools/checks/signatures-baseline.json': 'tools/checks/check-signatures.mjs',
    'tools/checks/out-widths-unreached.json': 'tools/checks/check-out-widths.mjs',
    'tools/checks/pointer-outs-baseline.json': 'tools/checks/check-pointer-outs.mjs',
    'tools/checks/struct-tables-baseline.json': 'tools/checks/check-struct-tables.mjs',
    'tools/checks/text-pairs-baseline.json': 'tools/checks/check-text-pairs.mjs',
    'tools/checks/tools-types-baseline.json': 'tools/checks/check-tools-types.mjs',
};

/** Not made here: what each needs of a person. @type {Record<string, string>} */
export const JUDGED = {
    'tools/checks/cellar-commit.json': 'written by hand: the later of the two sides\' commits',
    'tools/checks/control-structs-baseline.json': 'written by hand, a reason for each',
    'tools/checks/emit-density.json': 'check-emit-density.mjs --write, once the density is meant',
    'tools/checks/emit-digest.json': 'emit-digest.mjs --write, once the translation\'s change is'
        + ' meant',
    'tools/checks/export-releases.json': 'written by hand: each new name dated or looked up',
    'tools/checks/crt-names.json': 'check-crt-names.mjs --write: its absent names only shrink',
    'tools/checks/garbage-baseline.json': 'check-garbage.mjs --write, timed on a quiet machine',
    'tools/checks/garbage-chrome-baseline.json':
        'check-garbage.mjs --chrome --write, on a quiet machine: ten minutes to look at',
    'tools/checks/region-makes.json': 'check-region-makes.mjs --write, once the counts are meant',
    'tools/checks/wide-addresses-high.json': 'written by hand, a reason for each',
    'tools/checks/wide-addresses-known.json': 'written by hand, a reason for each',
};

/** @param {any} value */
const isTable = value=>value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (/** @type {any} */ a, /** @type {any} */ b)=>JSON.stringify(a) === JSON.stringify(b);

/**
 * What both sides of a merge allow: where one side changed a value, its; where both did, a
 * count moved by both changes, a list with what either took out or put in. Undefined is absent.
 *
 * @param {any} base @param {any} ours @param {any} theirs
 * @returns {any}
 */
export function mergeAllowed(base, ours, theirs){
    if (same(ours, theirs) && typeof ours !== 'number')
    {
        return ours;
    }
    if (same(ours, base) || same(theirs, base))
    {
        return same(ours, base) ? theirs : ours;
    }
    const sides = [ours, theirs].filter(side=>side !== undefined);
    if (sides.every(side=>typeof side === 'number'))
    {
        const count = (ours ?? 0) + (theirs ?? 0) - (base ?? 0);
        return count > 0 ? count : undefined;
    }
    if (sides.every(Array.isArray))
    {
        const [was, mine, other] = [base ?? [], ours ?? [], theirs ?? []];
        return [...new Set([...mine, ...other])].filter(one=>!was.includes(one)
            || (mine.includes(one) && other.includes(one)));
    }
    if (sides.every(isTable))
    {
        /** @type {Record<string, any>} */
        const merged = {};
        for (const key of new Set([...Object.keys(ours ?? {}), ...Object.keys(theirs ?? {})]))
        {
            const value = mergeAllowed(base?.[key], ours?.[key], theirs?.[key]);
            if (value !== undefined)
            {
                merged[key] = value;
            }
        }
        return merged;
    }
    return ours ?? theirs;
}

/**
 * A baseline as found, held to what is allowed: a count no higher, a name no list or table of
 * the allowed has left out. What was cut is put into `over`.
 *
 * @param {any} found @param {any} allowed @param {string[]} over @param {string} [path]
 * @returns {any}
 */
export function heldTo(found, allowed, over, path = ''){
    if (typeof found === 'number')
    {
        if (found > (allowed ?? 0))
        {
            over.push(`${path}: ${found}, allowed ${allowed ?? 0}`);
            return allowed;
        }
        return found;
    }
    if (Array.isArray(found))
    {
        const known = new Set(allowed ?? []);
        over.push(...found.filter(one=>!known.has(one)).map(one=>`${path}${path && ': '}${one}`));
        return found.filter(one=>known.has(one));
    }
    if (!isTable(found))
    {
        return found;
    }
    const entries = Object.entries(found).map(([key, value])=>
        [key, heldTo(value, allowed?.[key], over, path ? `${path} ${key}` : key)])
        .filter(([key, value])=>value !== undefined
            && !(isTable(value) && allowed?.[key] === undefined));
    return Object.fromEntries(entries);
}

/** What differs between two baselines, a line each. @param {any} from @param {any} to */
export function changes(from, to, path = ''){
    /** @type {string[]} */
    const lines = [];
    if (isTable(from ?? {}) && isTable(to ?? {}))
    {
        for (const key of new Set([...Object.keys(from ?? {}), ...Object.keys(to ?? {})]))
        {
            lines.push(...changes(from?.[key], to?.[key], path ? `${path} ${key}` : key));
        }
    }
    else if (Array.isArray(from ?? []) && Array.isArray(to ?? []))
    {
        const [was, is] = [from ?? [], to ?? []];
        lines.push(...was.filter((/** @type {any} */ one)=>!is.includes(one))
            .map((/** @type {any} */ one)=>`${path}- ${one}`),
        ...is.filter((/** @type {any} */ one)=>!was.includes(one))
            .map((/** @type {any} */ one)=>`${path}+ ${one}`));
    }
    else if (!same(from, to))
    {
        lines.push(`${path}: ${from ?? 'none'} -> ${to ?? 'none'}`);
    }
    return lines;
}

/**
 * @param {(line: string) => void} say
 * @param {{ root?: string, derived?: typeof DERIVED, baselines?: Record<string, string>,
 *     judged?: Record<string, string> }} [where]
 * @returns {Promise<boolean>} whether nothing is left to a person
 */
export async function afterMerge(say, where = {}){
    const { root = REPO_ROOT, derived = DERIVED, baselines = BASELINES, judged = JUDGED } = where;
    const git = (/** @type {string[]} */ ...args)=>execFileSync('git', args,
        { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
    const names = (/** @type {string[]} */ ...args)=>git(...args).split('\n').filter(Boolean);
    const jobs = availableParallelism();
    const open = existsSync(resolve(root, git('rev-parse', '--git-path', 'MERGE_HEAD').trim()));
    const [mine, other] = open ? ['HEAD', 'MERGE_HEAD'] : ['HEAD^1', 'HEAD^2'];
    let base;
    try
    {
        base = git('merge-base', mine, other).trim();
    }
    catch {
        say('no merge is open, and the last commit is not one: nothing to do');
        return false;
    }
    const conflicts = names('diff', '--name-only', '--diff-filter=U');
    const made = (/** @type {string} */ file)=>file in baselines
        || derived.some(({ files })=>files?.test(file));
    const sources = conflicts.filter(file=>!made(file) && !(file in judged));
    if (sources.length > 0)
    {
        say(`resolve these first, the rest is made from them:\n  ${sources.join('\n  ')}`);
        return false;
    }
    let clean = true;
    /** @type {Set<string>} */
    const settled = new Set();
    /** @param {string} at @param {string} file */
    const readAt = (at, file)=>{
        try
        {
            return JSON.parse(git('show', `${at}:${file}`));
        }
        catch {
            return undefined;
        }
    };
    // A side's whole text in place of the markers: what makes the files may read them.
    for (const file of conflicts.filter(one=>made(one) && existsSync(join(root, one))))
    {
        try
        {
            writeFileSync(join(root, file), git('show', `${mine}:${file}`));
        }
        catch {
            writeFileSync(join(root, file), git('show', `${other}:${file}`));
        }
    }
    const before = git('diff', 'HEAD', '--numstat');
    for (const outcome of await runChecks(derived.map(({ make })=>make), 1, ()=>{}, root))
    {
        clean &&= outcome.failed === null;
        say(`${outcome.failed === null ? 'made' : 'NOT MADE'}: ${outcome.check}: ${
            outcome.failed === null ? outcome.said.split('\n').at(-1) : outcome.said}`);
        if (outcome.failed === null)
        {
            const { files } = derived[derived.findIndex(({ make })=>make === outcome.check)];
            conflicts.filter(file=>files?.test(file)).forEach(file=>settled.add(file));
        }
    }
    const lines = new Set(before.split('\n'));
    for (const line of names('diff', 'HEAD', '--numstat').filter(one=>!lines.has(one)))
    {
        say(`  ${line.split('\t')[2]} changed`);
    }
    /** @type {Record<string, any>} */
    const allowed = {};
    // One a side retired is not there to be made.
    const files = Object.keys(baselines).filter(file=>existsSync(join(root, file)));
    for (const file of files)
    {
        allowed[file] = mergeAllowed(readAt(base, file), readAt(mine, file), readAt(other, file));
        const text = readFileSync(join(root, file), 'utf8');
        const indent = /\n( +)/.exec(text)?.[1].length ?? 1;
        // Some checks' --write lowers what lies there rather than writing what it found.
        writeFileSync(join(root, file), `${JSON.stringify(allowed[file], null, indent)}\n`);
    }
    const outcomes = await runChecks(files.map(file=>`${baselines[file]} --write`), jobs,
        ()=>{}, root);
    for (const [at, file] of files.entries())
    {
        const path = join(root, file);
        const text = readFileSync(path, 'utf8');
        const indent = /\n( +)/.exec(text)?.[1].length ?? 1;
        /** @type {string[]} */
        const over = [];
        const found = JSON.parse(text);
        let held = heldTo(found, allowed[file], over);
        if (over.length > 0)
        {
            // A name neither side has may be a function renamed, which some checks let be: the
            // check says so itself, of what is allowed.
            writeFileSync(path, `${JSON.stringify(allowed[file], null, indent)}\n`);
            const [judgement] = await runChecks([baselines[file]], 1, ()=>{}, root);
            if (judgement.failed === null)
            {
                over.length = 0;
                held = found;
            }
            writeFileSync(path, `${JSON.stringify(held, null, indent)}\n`);
        }
        const moved = changes(readAt(mine, file), held);
        if (moved.length > 0)
        {
            say(`${file}, against ${mine}:\n  ${moved.join('\n  ')}`);
        }
        if (over.length > 0 || outcomes[at].failed !== null)
        {
            clean = false;
            say(`${file}: MORE THAN BOTH SIDES ALLOW, left red:\n  ${over.length > 0
                ? over.join('\n  ') : outcomes[at].said.replaceAll('\n', '\n  ')}`);
        }
        else if (conflicts.includes(file))
        {
            settled.add(file);
        }
    }
    if (settled.size > 0)
    {
        git('add', '--', ...settled);
        say(`resolved and staged:\n  ${[...settled].join('\n  ')}`);
    }
    for (const file of conflicts.filter(one=>one in judged))
    {
        clean = false;
        say(`${file}: in conflict, a person's to settle: ${judged[file]}`);
    }
    say(clean ? 'the generated files are the tree\'s; npm run check:boundaries says the rest'
        : 'something above is left to a person');
    return clean;
}

if (isMain(import.meta.url))
{
    process.exitCode = await afterMerge(line=>console.log(line)) ? 0 : 1;
}
