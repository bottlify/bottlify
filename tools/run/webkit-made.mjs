#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What our JavaScript makes in WebKit, by thread and by the place in our code that made it: every
 * time a heap is told of bytes taken (JSC::Heap::didAllocate), with the stack. A layer preloaded
 * into the page's process hears it (`made-ledger.c`); the engine's JITDump names our functions.
 *
 *     what webkit-holds.mjs needs, and a build with names: BOTTLIFY_READABLE=1 npm run build
 *     node tools/run/webkit-made.mjs <program.exe | bundle-id> --symbols DIR [--seconds 240]
 *         [--windows 60-95,180-235] [--args '...'] [--dist DIR] [--memory MB] [--cork JSON]
 *         [--names DIR] [--top 30] [--rows FILE] [--run FILE]
 *
 * `compiled code` is the engine's own: a function of ours linked or compiled once more, told at the
 * code's length. It is garbage once the code is thrown away, and nothing in the function makes it.
 *
 * A heap is told as a free list runs out, some KB at a time, so a row is laid to who ran it out:
 * sums hold, a line of a few rows may not. `--rows` writes all of them as JSON,
 * `--run` the run: its frames and memory each second, each heap's collections, and `ended`, the
 * rows' clock at the last second.
 *
 * With names, `x => ({ x })` in a function makes JavaScriptCore create `arguments` at each call,
 * which minified code does not: what stands under such a function is the build's and not ours. So
 * the player's build is the one to judge by: `--names` is the same tree built once more with its
 * source maps (BOTTLIFY_SOURCE_MAPS=1), and its functions are told by their file and line.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync }
    from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, bundleDir, isMain, number, option } from '../lib/common.mjs';
import { jitNames } from '../lib/jit-names.mjs';
import { sourceNames } from '../lib/source-names.mjs';
import { placementOf } from '../../modules/installer/src/prefix.js';
import { ensureEntry } from './play.mjs';
import { namesOf } from './webkit-holds.mjs';
import { runInBrowser } from './webkit.mjs';

const MB = 1048576;
const MAGIC = 0x3152474445444d4dn;
/** The bytes of a ledger's head and of a row (`made-ledger.c`). */
const [HEAD, ROW] = [64, 24];

/** The layer built, in `directory`. @param {string} directory @returns {string} */
export function buildMadeLedger(directory){
    const out = join(directory, 'libmade.so');
    execFileSync('gcc', ['-O2', '-fno-omit-frame-pointer', '-shared', '-fPIC', '-Wall', '-Werror',
        '-o', out, fileURLToPath(new URL('./made-ledger.c', import.meta.url)), '-ldl',
        '-lpthread'], { stdio: ['ignore', 'inherit', 'inherit'] });
    return out;
}

/**
 * @param {Buffer} ledger
 * @returns {{ bytes: number, ns: number, thread: number, at: number[] }[]}  `at`: the return
 *     addresses, the nearest first
 */
export function readMade(ledger){
    const word = (/** @type {number} */ at)=>Number(ledger.readBigUInt64LE(at));
    if (ledger.length < HEAD || ledger.readBigUInt64LE(0) !== MAGIC)
    {
        throw new Error('no ledger of what is made: another build of the engine than 2.52.6 for'
            + ' x86-64');
    }
    const [most, , depth, rows, lost] = [1, 2, 3, 4, 5].map(index=>word(index * 8));
    if (rows > most || lost > 0)
    {
        throw new Error(`the ledger was too small: ${rows} rows of ${most}, ${lost} stacks lost`);
    }
    /** @type {Map<number, number[]>} */
    const stacks = new Map();
    const stackAt = (/** @type {number} */ slot)=>{
        let frames = stacks.get(slot);
        if (frames === undefined)
        {
            const from = HEAD + most * ROW + slot * (8 + 8 * depth) + 8;
            frames = Array.from({ length: depth }, (_, index)=>word(from + index * 8));
            const end = frames.indexOf(0);
            frames.length = end < 0 ? depth : end;
            stacks.set(slot, frames);
        }
        return frames;
    };
    return Array.from({ length: rows }, (_, index)=>{
        const from = HEAD + index * ROW;
        return { bytes: word(from), ns: word(from + 8), at: stackAt(ledger.readUInt32LE(from + 16)),
            thread: ledger.readUInt32LE(from + 20) };
    });
}

/** The kinds of cell, by the engine's function that asked, the first that fits.
 * @type {[string, RegExp][]} */
const KINDS = [['compiled code',
    /\bsetJITCode|CodeBlock::(finishCreation|create|setupWith)|UnlinkedCodeBlockGenerator|CodeBlockFor/],
['scope', /LexicalEnvironment|createActivation/], ['function', /JSFunction|NewFunc/],
['typed array', /TypedArray|ArrayBufferView|DataView|Uint8Adaptor/],
['string', /JSString|Rope|StringImpl/], ['iterator', /Iterator/], ['promise', /Promise/],
['BigInt', /BigInt/], ['array', /JSArray|NewArray/],
['object', /JSFinalObject|NewObject|createWithButterfly|createThis|EmptyObject/],
['butterfly', /Butterfly|PropertyStorage/]];

/** A name without what stands in `<>`, however deep. @param {string} name */
const bare = name=>{
    for (let before = ''; before !== name;)
    {
        before = name;
        name = name.replace(/<[^<>]*>/g, '');
    }
    return name;
};

/**
 * What a stack made and where: the kind of cell, and the three nearest functions of ours; where
 * there is none, the engine's own entry, as code run by the interpreter has no name.
 *
 * @param {string[]} frames  names, machine code's as `js> DFG: cross#C0yvTU`
 * @param {Map<string, string>} [sources]  our functions by the hash in it (`sourceNames`)
 */
export function placeOf(frames, sources){
    // A buffer that is there already and gets one more wrapper tells its whole length anew, the
    // program's memory at each `memory.buffer` too, and takes nothing.
    const counted = frames.slice(0, 24);
    const again = counted.some(name=>name.includes('Heap::addReference')) && counted.some(name=>
        /ullInto|slowDownAndWasteMemory|getJSValue|JSWebAssemblyMemory/.test(name))
        || counted.some(name=>name.includes('Memory::growShared'));
    // By a function's name, not by what a template is made for: a wait is one for a view's kind,
    // and the promise it makes was told as a view.
    const near = frames.slice(0, 14).map(bare).join('|');
    const ours = frames.filter(name=>/^js> (Baseline|DFG|FTL): /.test(name)).map(name=>
        sources?.get(/#(\w{6})/.exec(name)?.[1] ?? '')
            ?? (name.replace(/^js> \w+: /, '').replace(/#.*/, '') || '(no name)'));
    return { kind: again ? 'a count alone'
        : KINDS.find(([, kind])=>kind.test(near))?.[0] ?? 'other',
    place: ours.slice(0, 3).join(' < ') || `(not compiled yet: ${
        /operation\w+|slow_path_\w+|llint_\w+/.exec(near)?.[0] ?? 'no entry known'})` };
}

/**
 * A library most of whose addresses got no name: its symbols are not there, and a row's kind told
 * without them would be a guess - a buffer counted again, 512 MB of it, was an array made.
 *
 * @param {Map<number, string[]>} names  `namesOf`'s @returns {string | null}
 */
export function namelessLibrary(names){
    /** @type {Map<string, number>} */
    const without = new Map();
    let known = 0;
    for (const [name] of names.values())
    {
        const file = /^\? in (lib(?:webkitgtk|javascriptcoregtk)\S*)$/.exec(name)?.[1];
        known += file || name === '[machine code]' ? 0 : 1;
        if (file)
        {
            without.set(file, (without.get(file) ?? 0) + 1);
        }
    }
    const [file, count] = [...without].sort(([, a], [, b])=>b - a)[0] ?? ['', 0];
    return count > known / 10 ? file : null;
}

/**
 * The rows of a process that stands still, by name.
 *
 * @param {number} pid @param {string} directory  where the ledger and the JITDump lie
 * @param {string | null} symbols
 * @param {Map<string, string>} [sources]  `placeOf`'s
 */
export function readRows(pid, directory, symbols, sources){
    const file = join(directory, `made-${pid}`);
    const rows = readMade(existsSync(file) ? readFileSync(file) : Buffer.alloc(0));
    const dumps = readdirSync(directory).filter(name=>name.endsWith('.dump'))
        .map(name=>join(directory, name)).sort((a, b)=>statSync(b).size - statSync(a).size);
    const jit = jitNames(readFileSync(dumps[0]));
    const names = namesOf(rows.flatMap(({ at })=>at), readFileSync(`/proc/${pid}/smaps`, 'utf8'),
        symbols);
    const nameless = namelessLibrary(names);
    if (nameless)
    {
        throw new Error(`no symbols of ${nameless} in ${symbols}: a kind cannot be told`);
    }
    return rows.map(({ at, ...row })=>({ ...row, ...placeOf(at.flatMap(address=>{
        const known = /** @type {string[]} */ (names.get(address));
        return known[0] === '[machine code]' ? [`js> ${jit(address - 1, row.ns) ?? known[0]}`]
            : known;
    }), sources) }));
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const fail = (/** @type {string} */ why)=>{
        console.error(`not measured: ${why}`);
        process.exit(1);
    };
    const named = argv[0] ?? '';
    const symbols = option(argv, '--symbols') ?? null;
    if (named === '' || named.startsWith('--') || symbols === null)
    {
        fail('usage: node tools/run/webkit-made.mjs <program.exe | bundle-id> --symbols DIR');
    }
    const seconds = number(argv, '--seconds', 240);
    const windows = (option(argv, '--windows', '') ?? '').split(',').filter(Boolean).map(one=>
        one.split('-').map(Number));
    const directory = mkdtempSync(join(tmpdir(), 'webkit-made-'));
    try
    {
        const names = option(argv, '--names');
        const sources = names ? sourceNames(resolve(names), resolve(names, '../../..')) : undefined;
        const whole = option(argv, '--run');
        /** When the process was stopped, on the rows' clock. */
        let ended = 0;
        Object.assign(process.env, { LD_PRELOAD: buildMadeLedger(directory), MADE_LEDGER: directory,
            MADE_LEDGER_ONLY: 'WebKitWebProcess', JSC_useJITDump: '1',
            JSC_jitDumpDirectory: directory });
        const run = await runInBrowser({ dist: resolve(/** @type {string} */ (option(argv,
            '--dist', join(REPO_ROOT, 'modules/core/dist')))),
        ...existsSync(named)
            ? { entry: named, imagePath: 'C:\\App\\program.exe', prefix: null }
            : { entry: await ensureEntry(bundleDir(named)), ...placementOf(JSON.parse(
                readFileSync(join(bundleDir(named), 'manifest.json'), 'utf8'))) },
        args: option(argv, '--args', '') ?? '', memory: number(argv, '--memory', 512),
        executors: 1, cork: JSON.parse(/** @type {string} */ (option(argv, '--cork', '{}'))),
        seconds, every: whole ? 1 : 5, gc: Boolean(whole), atEnd: pid=>{
            ended = Number(process.hrtime.bigint());
            return readRows(pid, directory, symbols, sources);
        } });
        /** @type {ReturnType<typeof readRows>} */
        const rows = run.atEnd;
        if (whole)
        {
            writeFileSync(whole, JSON.stringify({ rows: run.rows, seconds: run.seconds,
                log: run.log, ended }));
        }
        const file = option(argv, '--rows');
        if (file)
        {
            writeFileSync(file, JSON.stringify(rows));
        }
        const mb = (/** @type {number} */ bytes)=>(bytes / MB).toFixed(1).padStart(7);
        const sum = (/** @type {{ bytes: number }[]} */ list)=>list.reduce((all, { bytes })=>
            all + bytes, 0);
        const first = rows[0]?.ns ?? 0;
        const inside = (/** @type {number[]} */ [from, to])=>(/** @type {{ ns: number }} */ { ns })=>
            ns - first >= from * 1e9 && ns - first < to * 1e9;
        const last = run.rows[run.rows.length - 1];
        console.log(`${run.agent}\nat ${last.s} s, frame ${last.frames}; MB made in all${
            windows.map(([from, to])=>`, from ${from} to ${to} s`).join('')}, rows`);
        const threads = [...Map.groupBy(rows, ({ thread })=>thread)].sort(([, a], [, b])=>
            sum(b) - sum(a)).filter(([, list])=>sum(list) > MB);
        for (const [thread, list] of threads)
        {
            const alone = list.filter(({ kind })=>kind === 'a count alone');
            const byPlace = (/** @type {typeof rows} */ part, /** @type {number} */ most)=>
                [...Map.groupBy(part, ({ kind, place })=>`${kind.padEnd(13)}  ${place}`)]
                    .sort(([, a], [, b])=>sum(b) - sum(a)).slice(0, most);
            const cells = list.filter(({ kind })=>kind !== 'a count alone');
            const taken = mb(sum(cells)).trim();
            console.log(`thread ${thread}: ${taken} MB; ${alone.length}`
                + ' times a buffer that was there told its length again, last here');
            for (const [place, made] of [...byPlace(cells, number(argv, '--top', 30)),
                ...byPlace(alone, 5)])
            {
                console.log(`${mb(sum(made))}${windows.map(window=>
                    mb(sum(made.filter(inside(window))))).join('')} ${
                    String(made.length).padStart(7)}  ${place}`);
            }
        }
        console.log(run.losses.length > 0 ? `losses: ${run.losses.join('; ')}` : 'no losses');
    }
    catch (e){
        fail(/** @type {Error} */ (e).message);
    }
    finally
    {
        rmSync(directory, { recursive: true, force: true });
    }
}
