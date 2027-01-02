#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whose is the memory of a program's tab in WebKit: every live allocation of the page's process
 * and every piece of its machine code, by the function that made it. The run is `webkit.mjs`'s;
 * WebKit's own allocator stands aside (`Malloc=1`), a layer before malloc keeps each allocation
 * with its stack (`malloc-ledger.c`), and the process stands still while its tables and its
 * mappings are read, so both are of one moment.
 *
 * What is told is what was asked for. The system's malloc holds far more than that and WebKit's
 * own nearly none, so the difference to what is resident is given apart and is not Safari's.
 *
 *     apt-get install -y gcc llvm, and what webkit.mjs needs; the symbols of this very build:
 *     http://ddebs.ubuntu.com/pool/main/w/webkit2gtk/libjavascriptcoregtk-6.0-1-dbgsym_VERSION
 *     and libwebkitgtk-6.0-4-dbgsym_VERSION, each unpacked by dpkg-deb -x into one folder
 *     node tools/run/webkit-holds.mjs <bundle-id> --symbols DIR [--seconds 180] [--args '...']
 *         [--dist DIR] [--memory MB] [--cork JSON] [--places 3] [--stacks FILE]
 *
 * `--places` stacks under each owner; `--stacks` writes them all as JSON, each with its
 * thread and the half minutes its bytes were asked for in. The build must be the one people get:
 * on an unminified one JavaScriptCore makes an `arguments` object at every call of a function
 * that holds `x => ({ x })`, which minified code has not.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync,
    writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, bundleDir, isMain, number, option } from '../lib/common.mjs';
import { byOwner } from '../lib/webkit-owners.mjs';
import { placementOf } from '../../modules/installer/src/prefix.js';
import { ensureEntry } from './play.mjs';
import { runInBrowser } from './webkit.mjs';

const MB = 1048576;
const MAGIC = 0x3152474445474c4dn;
/** The sizes of a ledger's rows, and of what lies before them (`malloc-ledger.c`). */
const HEAD = 120;
const LIVE = 32;

/** The layer built, in `directory`. @param {string} directory @returns {string} */
export function buildLedger(directory){
    const out = join(directory, 'libledger.so');
    execFileSync('gcc', ['-O2', '-fno-omit-frame-pointer', '-shared', '-fPIC', '-Wall', '-Werror',
        '-o', out, fileURLToPath(new URL('./malloc-ledger.c', import.meta.url)), '-lm',
        '-lpthread'], { stdio: ['ignore', 'inherit', 'inherit'] });
    return out;
}

/** What a stack holds. `at`: its return addresses, nearest first; `thread`: whose it is; `born`:
 * the bytes by the half minute they were asked for in, from the process's first.
 * @typedef {{ bytes: number, pieces: number, at: number[], thread: number,
 *     born: number[] }} Held */

/**
 * A ledger's live allocations by stack. `bytes` is an estimate for what is small: each row
 * written stands for those not written (`malloc-ledger.c`); `exact` is counted.
 *
 * @param {Buffer} ledger
 * @returns {{ exact: number, stacks: Held[], code: { place: number, at: number[],
 *     thread: number }[] }}  `code`: where each of JavaScriptCore's records of a piece of machine
 *     code lies
 */
export function readLedger(ledger){
    const word = (/** @type {number} */ index)=>Number(ledger.readBigUInt64LE(index * 8));
    if (ledger.readBigUInt64LE(0) !== MAGIC)
    {
        throw new Error('no ledger of malloc-ledger.c\'s');
    }
    const [depth, buckets, ways] = [word(2), word(3), word(4)];
    if (word(9) + word(10) + word(11) > 0)
    {
        throw new Error(`the ledger was full: ${word(9)} allocations, ${word(10)} stacks and ${
            word(11)} mappings have no row`);
    }
    const stacksFrom = HEAD + buckets * ways * LIVE;
    const placeOf = (/** @type {number} */ id)=>stacksFrom + id * (16 + depth * 8);
    const threadOf = (/** @type {number} */ id)=>Number(ledger.readBigUInt64LE(placeOf(id) + 8));
    const stackOf = (/** @type {number} */ id)=>{
        const from = placeOf(id) + 16;
        const at = [];
        for (let frame = 0; frame < depth; frame++)
        {
            const address = Number(ledger.readBigUInt64LE(from + frame * 8));
            if (address === 0)
            {
                break;
            }
            at.push(address);
        }
        return at;
    };
    /** @type {Map<number, Held>} */
    const stacks = new Map();
    const code = [];
    for (let row = HEAD; row < stacksFrom; row += LIVE)
    {
        const place = Number(ledger.readBigUInt64LE(row));
        // 1 marks a row being written.
        if (place <= 1)
        {
            continue;
        }
        const size = Number(ledger.readBigUInt64LE(row + 8));
        const stands = ledger.readDoubleLE(row + 16);
        const id = ledger.readUInt32LE(row + 24);
        if (stands < 0)
        {
            code.push({ place, at: stackOf(id), thread: threadOf(id) });
            continue;
        }
        const stack = stacks.get(id) ?? { bytes: 0, pieces: 0, at: stackOf(id),
            thread: threadOf(id), born: [] };
        const when = Math.floor(ledger.readUInt32LE(row + 28) / 30_000);
        stack.bytes += stands;
        stack.born[when] = (stack.born[when] ?? 0) + stands;
        stack.pieces += size > 0 ? stands / size : 0;
        stacks.set(id, stack);
    }
    return { exact: Number(ledger.readBigInt64LE(56)), stacks: [...stacks.values()], code };
}

/** The file with a library's symbols: by its build's id in `symbols`, else the library itself.
 * @param {string} library @param {string | null} symbols */
function symbolsOf(library, symbols){
    const id = /Build ID: (\w+)/.exec(execFileSync('readelf', ['-n', library],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[1] ?? '';
    const apart = symbols && join(symbols, 'usr/lib/debug/.build-id', id.slice(0, 2),
        `${id.slice(2)}.debug`);
    return apart && existsSync(apart) ? apart : library;
}

/**
 * Addresses of a process by name: `function (file:line)`, one inlined into another before it.
 *
 * @param {Iterable<number>} addresses  return addresses, so the call lies a byte before
 * @param {string} smaps  /proc/PID/smaps
 * @param {string | null} symbols  the folder the symbols' packages were unpacked into
 * @returns {Map<number, string[]>}  machine code made as it ran is `[machine code]`
 */
export function namesOf(addresses, smaps, symbols){
    const maps = smaps.split('\n').flatMap(line=>{
        const map = /^([0-9a-f]+)-([0-9a-f]+) \S+ ([0-9a-f]+) \S+ \d+\s+(\/.*)$/.exec(line);
        return map ? [{ from: parseInt(map[1], 16), to: parseInt(map[2], 16),
            offset: parseInt(map[3], 16), file: map[4] }] : [];
    });
    /** @type {Map<string, [address: number, offset: number][]>} */
    const asked = new Map();
    /** @type {Map<number, string[]>} */
    const names = new Map();
    for (const address of new Set(addresses))
    {
        const map = maps.find(({ from, to })=>address > from && address <= to);
        if (map === undefined)
        {
            names.set(address, ['[machine code]']);
            continue;
        }
        const list = asked.get(map.file) ?? [];
        list.push([address, address - 1 - map.from + map.offset]);
        asked.set(map.file, list);
    }
    for (const [file, list] of asked)
    {
        const segments = execFileSync('readelf', ['-lW', file], { encoding: 'utf8' }).split('\n')
            .map(line=>/^\s+LOAD\s+0x(\w+)\s+0x(\w+)\s+0x\w+\s+0x(\w+)/.exec(line))
            .flatMap(one=>(one ? [one.slice(1).map(hex=>parseInt(hex, 16))] : []));
        const placeOf = (/** @type {number} */ offset)=>{
            const [from, place] = segments.find(([at, , length])=>
                offset >= at && offset < at + length) ?? [0, 0];
            return offset - from + place;
        };
        const answers = execFileSync('llvm-symbolizer', [`--obj=${symbolsOf(file, symbols)}`,
            '--output-style=JSON', '--inlines', '--demangle'], { encoding: 'utf8',
            maxBuffer: 2 ** 30,
            input: `${list.map(([, offset])=>`0x${placeOf(offset).toString(16)}`).join('\n')}\n`,
        }).trim().split('\n').map(line=>JSON.parse(line));
        list.forEach(([address], index)=>{
            const found = (answers[index].Symbol ?? []).filter((/** @type {any} */ one)=>
                one.FunctionName).map((/** @type {any} */ one)=>`${one.FunctionName}${one.FileName
                ? ` (${one.FileName.split('/').pop()}:${one.Line})` : ''}`);
            names.set(address, found.length > 0 ? found : [`? in ${file.split('/').pop()}`]);
        });
    }
    return names;
}

/**
 * A process that stands still, read: its stacks by name with what each holds.
 *
 * @param {number} pid @param {Buffer} ledger @param {string | null} symbols
 */
export function readHolds(pid, ledger, symbols){
    const { exact, stacks, code } = readLedger(ledger);
    const smaps = readFileSync(`/proc/${pid}/smaps`, 'utf8');
    const names = namesOf([...stacks, ...code].flatMap(({ at })=>at), smaps, symbols);
    // The first frame is the layer's own malloc.
    const framesOf = (/** @type {number[]} */ at)=>at.flatMap(address=>
        /** @type {string[]} */ (names.get(address)));
    const memory = openSync(`/proc/${pid}/mem`, 'r');
    const record = Buffer.alloc(8);
    const pieces = code.map(({ place, at, thread })=>{
        // A piece's size is the second word of its record.
        readSync(memory, record, 0, 8, place);
        // Who asked for the piece stands past the allocator of machine code and the linker.
        const frames = framesOf(at);
        const past = frames.findLastIndex(name=>/LinkBuffer|ExecutableAllocator/.test(name));
        return { bytes: record.readUInt32LE(4), pieces: 1, thread,
            frames: frames.slice(past + 1) };
    });
    closeSync(memory);
    const threads = Object.fromEntries(readdirSync(`/proc/${pid}/task`).map(thread=>
        [thread, readFileSync(`/proc/${pid}/task/${thread}/comm`, 'utf8').trim()]));
    return { exact, threads,
        held: stacks.map(({ at, ...stack })=>({ ...stack, frames: framesOf(at) })),
        code: pieces };
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const fail = (/** @type {string} */ why)=>{
        console.error(`not measured: ${why}`);
        process.exit(1);
    };
    const bundle = argv[0] ?? '';
    const symbols = option(argv, '--symbols') ?? null;
    if (bundle === '' || bundle.startsWith('--') || symbols === null)
    {
        fail('usage: node tools/run/webkit-holds.mjs <bundle-id> --symbols DIR');
    }
    if (!existsSync(join(/** @type {string} */ (symbols), 'usr/lib/debug/.build-id')))
    {
        fail(`${symbols} has no usr/lib/debug/.build-id: dpkg-deb -x the dbgsym packages there`);
    }
    const directory = mkdtempSync(join(tmpdir(), 'webkit-holds-'));
    try
    {
        Object.assign(process.env, { Malloc: '1', LD_PRELOAD: buildLedger(directory),
            MALLOC_LEDGER: directory, MALLOC_LEDGER_ONLY: 'WebKitWebProcess' });
        const run = await runInBrowser({ dist: resolve(/** @type {string} */ (option(argv,
            '--dist', join(REPO_ROOT, 'modules/core/dist')))),
        entry: await ensureEntry(bundleDir(bundle)),
        ...placementOf(JSON.parse(readFileSync(join(bundleDir(bundle), 'manifest.json'), 'utf8'))),
        args: option(argv, '--args', '') ?? '', memory: number(argv, '--memory', 512),
        executors: 1, cork: JSON.parse(/** @type {string} */ (option(argv, '--cork', '{}'))),
        seconds: number(argv, '--seconds', 180), every: 5, gc: false,
        atEnd: pid=>readHolds(pid, readFileSync(join(directory, `ledger-${pid}`)), symbols) });
        const { exact, held, code, threads } = run.atEnd;
        const stacks = option(argv, '--stacks');
        if (stacks)
        {
            writeFileSync(stacks, JSON.stringify({ held, code, threads }));
        }
        const mb = (/** @type {number} */ bytes)=>(bytes / MB).toFixed(1).padStart(7);
        const places = number(argv, '--places', 0);
        const table = (/** @type {string} */ title, /** @type {any[]} */ list)=>{
            console.log(`${title}: ${mb(list.reduce((sum, { bytes })=>sum + bytes, 0)).trim()} MB`);
            for (const owner of byOwner(list))
            {
                const pieces = String(Math.round(owner.pieces)).padStart(8);
                console.log(`${mb(owner.bytes)} MB ${pieces}  ${owner.owner}`);
                for (const [place, bytes] of owner.places.slice(0, places))
                {
                    console.log(`${' '.repeat(21)}${mb(bytes)}  ${place}`);
                }
            }
        };
        const last = run.rows[run.rows.length - 1];
        console.log(`${run.agent}\nat ${last.s} s, frame ${last.frames}, with the system's malloc`);
        console.log(`the program's memory ${mb(run.bottle.resident).trim()} MB, ${
            mb(run.bottle.zero).trim()} of it zeros; files ${mb(run.regions.files).trim()}, the`
            + ` ledger's own among them`);
        table(`asked of malloc (counted exactly: ${mb(exact).trim()})`, held);
        console.log(`the pool of machine code: ${mb(run.regions.code).trim()} MB resident`);
        table('machine code', code);
        console.log('asked of malloc, by thread:');
        for (const [thread, bytes] of [...Map.groupBy(held, one=>one.thread)]
            .map(([id, list])=>/** @type {const} */ ([id, list.reduce((sum, one)=>
                sum + one.bytes, 0)])).sort((a, b)=>b[1] - a[1]))
        {
            console.log(`${mb(bytes)} MB  ${thread} ${threads[thread] ?? 'ended'}`);
        }
        console.log(run.losses.length > 0 ? `losses: ${run.losses.join('; ')}`
            : 'no losses');
    }
    catch (e){
        fail(/** @type {Error} */ (e).message);
    }
    finally
    {
        rmSync(directory, { recursive: true, force: true });
    }
}
