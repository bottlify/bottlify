/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many wasm modules, region functions and bytes the translator makes and keeps alive
 * over a run whose code moves on: a program of phases, each running its own set of small
 * functions called through a table (a load, a menu, two levels, the menu again, the first
 * level again) beside a few functions every phase calls, on one executor or two (two
 * threads running the same phases, the second a set of its own beside, each executor with a
 * store handle of its own as executors in workers of their own have). On the guest's clock
 * (`clock: 'virtual'`) the run translates the same code on any machine, so every figure but
 * the engine's own collection is exact: a change to the runtime is judged by it to the
 * function.
 *
 * At each phase's end, by executor and summed: regions published; functions and wasm bytes
 * held (in modules some running region is in); alive before a collection (made and not
 * collected yet - the engine's own timing, which varies run to run) and after a forced one
 * (what something still references); made in all, with modules made; and the peaks of published,
 * held and alive-before over the run, read every few milliseconds of guest work. `--json` adds,
 * by executor, the regions left in batch modules, relinks and adoptions.
 *
 *     node --expose-gc tools/translator/live-modules.mjs [--bits 32|64|both]
 *         [--executors 1|2|both] [--scale X] [--json] [--set key=value ...]
 *
 *   --scale  each phase's guest work times X, and with it the settings that count guest
 *            work (`coldMs`, `relinkQuiet`), so the program has the same shape against them
 *            (default 0.25: 12 virtual seconds a run; at 1 every figure lay within 1.5 % of
 *            it, and a run took four times as long)
 *   --share  the executors share their compiled modules, as a store relay posting a module
 *            to the other threads would (one store object, not `alone`: `shared-modules.js`)
 *   --set    a cork setting for the arm, e.g. --set relinkAfter=64 (numbers and booleans),
 *            as given: not scaled
 */

import { createMemory, createReader, openKeeper } from '@bottlify/cellar';
import { createCorkHost } from '../../modules/core/src/layers/cpu/internal/cork-host.js';
import { createRunAccount } from '../../modules/core/src/layers/cache/account.js';
import { cacheSpace } from '../../modules/core/src/layers/cache/module.js';
import { TRANSLATION_ZONE_BYTES } from '../../modules/core/src/layers/cpu/module.js';
import { KEPT_OPTIONS, KEPT_SPACE } from '../../modules/core/src/layers/cpu/internal/store-relay.js';
import * as engine from '../../modules/cork/src/index.js';
import { memoryTranslationStore } from '../../modules/cork/src/runtime/cache.js';
import { SETTINGS } from '../../modules/cork/src/runtime/settings.js';
import { isMain } from '../lib/common.mjs';

const IMAGE_BASE = 0x401000;
const ENTRY_VECTOR = 0x7000;
/** The word the driver writes the phase into, which `main` reads. */
const PHASE_WORD = 0x600000;
const TABLES = 0x610000;
const MEMORY = 16 << 20;
const STACKS = [0x800000, 0x780000];
/** Calls through the table an iteration, whatever a phase's set: about 0.3 ms of guest work. */
const CALLS = 16384;
/** Functions every phase calls once an outer round: the engine's own code, always hot. */
const COMMON = 16;
/** Iterations between two readings of the peaks: about 3 ms of guest work (a reading of the
 * diagnostics costs more than an iteration). */
const PEAK_EVERY = 10;
/** Virtual milliseconds: a million guest instructions each. */
const PER_MS = 1e6;

/**
 * The sets of functions and the phases that run them, a game's shape: its load and menu
 * reach code its levels never run again, and a level is left and come back to.
 */
const SETS = { load: 1024, menu: 256, level1: 2048, level2: 2048, render: 128 };
const PHASES = /** @type {const} */ ([['load', 2000], ['menu', 4000], ['level1', 15000],
    ['menu', 4000], ['level2', 15000], ['level1', 8000]]);

/** Turns of translation with nothing new before a phase's end is read, and the most taken. */
const SETTLED_TURNS = 4;
const SETTLE_MOST = 10_000;

/** @param {number} value */
const le32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** A seeded generator (mulberry32). @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    return ()=>{
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return (t ^ (t >>> 14)) >>> 0;
    };
}

/**
 * The program, the same instructions at either width (only the table's call and its
 * entries differ): `_start` calls `main` and halts, an iteration; `main` goes to the phase
 * the driver wrote; a second executor's thread runs `second`, the phase and then a set of
 * its own (`render`) an iteration. A phase calls its set through a table, scattered by an
 * odd stride as `calls512-scatter` does (no callee is formed into the loop), then the common
 * functions.
 * Each function: `xor eax, k; imul eax, eax, m; mov edx, eax; shr edx, 7; add eax, edx`
 * one to four times, then `ret`.
 *
 * @param {32 | 64} bits
 * @returns {{ image: Uint8Array, tables: Uint8Array, phases: Map<string, number>,
 *     second: number }}
 */
function program(bits){
    const next = random(0x5eed);
    const width = bits / 8;
    /** @type {number[]} */
    const code = [];
    const at = ()=>IMAGE_BASE + code.length;
    /** @param {number} target */
    const rel32 = target=>le32(target - (at() + 4));
    /** @param {number} address @param {number} [align] */
    const pad = (address, align = 16)=>{
        while (at() % align !== 0 || at() < address)
        {
            code.push(0x90);
        }
    };
    /** A function, where it starts. */
    const fn = ()=>{
        pad(0);
        const start = at();
        for (let round = 1 + next() % 4; round > 0; round--)
        {
            code.push(0x35, ...le32(next()), 0x69, 0xc0, ...le32(next() | 1), 0x89, 0xc2,
                0xc1, 0xea, 0x07, 0x01, 0xd0);
        }
        code.push(0xc3);
        return start;
    };
    // _start: call main; hlt; jmp _start
    const mainCall = code.length;
    code.push(0xe8, 0, 0, 0, 0, 0xf4, 0xeb, 0xf8);
    // second: call main; call render; hlt; jmp second
    pad(0);
    const second = at();
    const secondCalls = code.length;
    code.push(0xe8, 0, 0, 0, 0, 0xe8, 0, 0, 0, 0, 0xf4, 0xeb, 0xf3);
    const common = Array.from({ length: COMMON }, fn);
    const names = Object.keys(SETS);
    /** @type {Map<string, number>} */
    const phases = new Map(names.map((name, index)=>[name, index]));
    const tables = new Uint8Array(names.reduce((sum, name)=>sum + SETS[name] * width, 0));
    let tableAt = 0;
    /** @type {number[]} */
    const bodies = [];
    for (const name of names)
    {
        const count = SETS[name];
        const table = TABLES + tableAt;
        for (let index = 0; index < count; index++)
        {
            const address = fn();
            tables.set(le32(address), tableAt + index * width);
        }
        tableAt += count * width;
        pad(0);
        bodies.push(at());
        // mov ebp, rounds
        code.push(0xbd, ...le32(Math.max(1, CALLS / count)));
        const outer = at();
        // xor esi, esi
        code.push(0x31, 0xf6);
        const inner = at();
        // mov ecx, esi; imul ecx, ecx, stride; and ecx, count - 1; add eax, ebp
        code.push(0x89, 0xf1, 0x69, 0xc9, ...le32(2654435761), 0x81, 0xe1, ...le32(count - 1),
            0x01, 0xe8);
        // call [table + ecx * width]
        code.push(0xff, 0x14, bits === 64 ? 0xcd : 0x8d, ...le32(table));
        // inc esi; cmp esi, count; jb inner
        code.push(0xff, 0xc6, 0x81, 0xfe, ...le32(count), 0x0f, 0x82);
        code.push(...rel32(inner));
        for (const target of common)
        {
            code.push(0xe8);
            code.push(...rel32(target));
        }
        // dec ebp; jnz outer; ret
        code.push(0xff, 0xcd, 0x0f, 0x85);
        code.push(...rel32(outer));
        code.push(0xc3);
    }
    pad(0);
    const main = at();
    code.splice(mainCall + 1, 4, ...le32(main - (IMAGE_BASE + mainCall + 5)));
    code.splice(secondCalls + 1, 4, ...le32(main - (IMAGE_BASE + secondCalls + 5)));
    code.splice(secondCalls + 6, 4, ...le32(bodies[names.indexOf('render')]
        - (IMAGE_BASE + secondCalls + 10)));
    // mov eax, [PHASE_WORD] (no RIP-relative form at either width)
    code.push(0x8b, 0x04, 0x25, ...le32(PHASE_WORD));
    bodies.forEach((body, index)=>{
        // cmp eax, index; je body
        code.push(0x3d, ...le32(index), 0x0f, 0x84);
        code.push(...rel32(body));
    });
    code.push(0xc3);
    return { image: Uint8Array.from(code), tables, phases, second };
}

/**
 * A store of the run, one handle an executor: each is `alone`, as an executor in a worker
 * of its own is handed, so no two runtimes of this thread share compiled modules here that
 * two threads could not; with `share`, one handle they share, and their modules with it.
 * @param {boolean} share
 */
function storeFor(share){
    const store = memoryTranslationStore();
    const one = { ...store };
    return ()=>(share ? one : { ...store, alone: true });
}

// Overlapping runs would count each other's compilations.
let measuring = false;

/**
 * The run's cache as the cpu layer hands cork its functions (`keptStore` in cpu/module.js):
 * a keeper on this thread, its clock standing still, so no body goes cold to a disk.
 */
async function keptStore(){
    const keeper = await openKeeper({ budget: 256 << 20, segmentBytes: 16 << 20,
        coldAfterMs: 1000, now: ()=>0 });
    const reader = createReader({ shared: keeper.shared, keeper: { ownThread: true,
        reserve: keeper.reserve, raise: name=>keeper.raise(name), raiseLater: ()=>{},
        drop: name=>keeper.drop(name), release: prefix=>keeper.release(prefix) } });
    return { space: cacheSpace(reader, KEPT_SPACE, KEPT_OPTIONS), prefix: `${KEPT_SPACE}/`,
        join: ()=>({ shared: keeper.shared }) };
}

/**
 * What the cpu layer gives cork and this run gives too: the run's cache of emitted functions
 * (`kept`), the translation zone its module ceiling comes from, atomics for several
 * executors, a store a process; and what it does not: translation workers (on the guest's
 * clock translation is this thread's), the store's disk and its `hold` (none has one).
 */
const INPUTS = 'kept functions, translation zone, store a process (in memory, alone an'
    + ' executor), atomics with several executors; no translation worker, no disk';

/**
 * One run: the phases on `executors` executors of one process.
 * @param {32 | 64} bits @param {number} executors
 * @param {{ scale?: number, share?: boolean, settings?: Record<string, number | boolean> }}
 *     [options]  settings: cork's for the arm, given as they are
 */
export async function runOnce(bits, executors, options = {}){
    if (measuring)
    {
        throw new Error('live-modules: a measurement is already running');
    }
    const { Module, compile } = WebAssembly;
    // A module shared by two executors still costs just one compilation.
    const compiles = { modules: 0, functions: 0 };
    /** @param {WebAssembly.Module} module */
    const noteCompiled = module=>{
        compiles.modules++;
        compiles.functions += Module.exports(module)
            .filter(({ name, kind })=>kind === 'function' && /^r\d+$/.test(name)).length;
        return module;
    };
    measuring = true;
    try
    {
        WebAssembly.Module = new Proxy(Module, {
            construct: (target, args, newTarget)=>
                noteCompiled(Reflect.construct(target, args, newTarget)) });
        WebAssembly.compile = (...args)=>compile(...args).then(noteCompiled);
        return await measure(bits, executors, options, compiles);
    }
    finally
    {
        WebAssembly.Module = Module;
        WebAssembly.compile = compile;
        measuring = false;
    }
}

/**
 * @param {32 | 64} bits @param {number} executors
 * @param {NonNullable<Parameters<typeof runOnce>[2]>} options
 * @param {{ modules: number, functions: number }} compiles
 */
async function measure(bits, executors, options, compiles){
    const { scale = 0.25, share = false, settings = {} } = options;
    if (typeof globalThis.gc !== 'function')
    {
        throw new Error('live-modules: run node with --expose-gc, or what is collectable reads'
            + ' as alive');
    }
    const gc = /** @type {() => void} */ (globalThis.gc);
    // The settings counted in guest work, scaled with the phases.
    const scaled = { coldMs: Number(SETTINGS.coldMs.value) * scale,
        relinkQuiet: Math.round(Number(SETTINGS.relinkQuiet.value) * scale) };
    const { image, tables, phases, second } = program(bits);
    const run = await createMemory({ memory: { hot: 2 ** 28 } });
    await engine.loadInterpreter();
    const handle = storeFor(share);
    const kept = await keptStore();
    const base = { memoryBudget: createRunAccount(run), engine, memorySize: MEMORY,
        trapPort: 0xb077, entryVector: ENTRY_VECTOR, executors, run,
        translationZone: TRANSLATION_ZONE_BYTES,
        ...bits === 64 ? { bits: 64 } : {} };
    const cork = { clock: 'virtual', worker: false, wasmInterpreterAfter: 0, bundleId: 'live',
        kept, ...executors > 1 ? { atomic: true } : {}, ...scaled, ...settings };
    /** @type {any[]} */
    const hosts = [];
    for (let executor = 0; executor < executors; executor++)
    {
        hosts.push(createCorkHost({ ...base, initialStack: STACKS[executor], executor,
            ...executor > 0 ? { memory: hosts[0].wasmMemory() } : {},
            cork: { ...cork, store: handle() } }));
        hosts[executor].onTrap(()=>{});
    }
    // An executor past the process's own starts where it is put, not at the entry vector.
    for (const host of hosts.slice(1))
    {
        host.writeReg32('eip', second);
    }
    const first = hosts[0];
    first.writePhysical(IMAGE_BASE, image);
    first.writePhysical(TABLES, tables);
    const vector = new Uint8Array(8);
    new DataView(vector.buffer).setUint32(0, IMAGE_BASE, true);
    first.writePhysical(ENTRY_VECTOR, vector);
    const phaseWord = new Uint8Array(4);
    const retired = hosts.map(()=>0);
    /** @param {any} host @param {number} at */
    const iteration = async(host, at)=>{
        retired[at] += host.runSlice(100_000);
        while (!host.halted())
        {
            await host.cork().translatePending();
            retired[at] += host.runSlice(100_000);
        }
        await host.cork().translatePending();
    };
    const peak = { published: 0, held: 0, aliveBefore: 0, heldBytes: 0 };
    /** @param {any} d */
    const aliveOf = d=>{
        if (typeof d.moduleLives !== 'object')
        {
            throw new Error(`live-modules: no count of what is alive (${d.moduleLives})`);
        }
        return d.moduleLives.functions - d.moduleLives.functionsCollected;
    };
    /** Each executor's diagnostics, read into the peaks. */
    const readPeaks = ()=>{
        const ds = hosts.map(host=>host.cork().diagnostics());
        const sum = (/** @type {(d: any) => number} */ of)=>ds.reduce((s, d)=>s + of(d), 0);
        peak.published = Math.max(peak.published, sum(d=>d.regions));
        peak.held = Math.max(peak.held, sum(d=>d.heldFunctions));
        peak.heldBytes = Math.max(peak.heldBytes, sum(d=>d.heldBytes));
        peak.aliveBefore = Math.max(peak.aliveBefore, sum(aliveOf));
        return ds;
    };
    /** What every executor has to translate or publish, done: until some turns make nothing. */
    const settle = async()=>{
        let same = 0;
        let last = '';
        for (let turn = 0; same < SETTLED_TURNS; turn++)
        {
            if (turn === SETTLE_MOST)
            {
                throw new Error('live-modules: the translation did not settle at a phase\'s end');
            }
            for (const host of hosts)
            {
                await host.cork().translatePending();
            }
            await new Promise(resolve=>setTimeout(resolve, 0));
            const now = JSON.stringify(hosts.map(host=>{
                const d = host.cork().diagnostics();
                return [d.regions, d.moduleLives.functions, d.relinks, d.relinked];
            }));
            same = now === last ? same + 1 : 0;
            last = now;
        }
    };
    /** @type {any[]} */
    const rows = [];
    const startedAt = performance.now();
    const compiledBefore = { ...compiles };
    for (const [name, ms] of PHASES)
    {
        new DataView(phaseWord.buffer).setUint32(0, /** @type {number} */ (phases.get(name)),
            true);
        first.writePhysical(PHASE_WORD, phaseWord);
        const until = retired[0] + ms * scale * PER_MS;
        for (let count = 0; retired[0] < until; count++)
        {
            for (let at = 0; at < hosts.length; at++)
            {
                await iteration(hosts[at], at);
            }
            if (count % PEAK_EVERY === 0)
            {
                readPeaks();
            }
        }
        // What the phase left to translate is published first, so both readings count the
        // same modules, and the phase's end is a reading of the peaks too.
        await settle();
        const ends = readPeaks();
        const before = ends.map(aliveOf);
        for (let round = 0; round < 4; round++)
        {
            gc();
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        rows.push({ phase: name, executors: hosts.map((host, at)=>{
            const d = host.cork().diagnostics();
            if (d.moduleLives.functions !== ends[at].moduleLives.functions)
            {
                throw new Error(`live-modules: modules were compiled during the collection of`
                    + ` ${name}'s end: the readings before and after it differ`);
            }
            return { published: d.regions, held: d.heldFunctions, heldBytes: d.heldBytes,
                heldModules: d.heldModules, aliveBefore: before[at], alive: aliveOf(d),
                aliveBytes: d.moduleLives.bytes - d.moduleLives.bytesCollected,
                made: d.moduleLives.functions, madeBytes: d.moduleLives.bytes,
                modules: d.moduleLives.compiled, relinks: d.relinks, adoptions: d.adoptions,
                inBatches: d.heldKinds.batch.regions, keptRelink: d.keptRelink,
                evictedCold: d.evictedCold };
        }) });
    }
    const seconds = (performance.now() - startedAt) / 1000;
    for (const host of hosts.toReversed())
    {
        // As a process ends: the store is written while the entries it names are there.
        await host.cork().flush();
        host.release();
    }
    return { inputs: INPUTS, bits, executors, share, rows, peak, seconds, retired,
        compiled: { modules: compiles.modules - compiledBefore.modules,
            functions: compiles.functions - compiledBefore.functions } };
}

/** @param {any[]} list @param {string} key */
const total = (list, key)=>list.reduce((sum, one)=>sum + one[key], 0);
/** The command line: each width and executor count asked, a table each. */
async function command(){
    const args = process.argv.slice(2);
    /** @param {string} name @param {string} fallback */
    const option = (name, fallback)=>(args.includes(`--${name}`)
        ? args[args.indexOf(`--${name}`) + 1] : fallback);
    const widths = { 32: [32], 64: [64], both: [32, 64] }[option('bits', 'both')] ?? [32, 64];
    const executorCounts = { 1: [1], 2: [2], both: [1, 2] }[option('executors', 'both')] ?? [1, 2];
    const scale = Number(option('scale', '0.25'));
    const share = args.includes('--share');
    /** @type {Record<string, number | boolean>} */
    const settings = {};
    args.forEach((arg, at)=>{
        if (arg === '--set')
        {
            const [key, value] = args[at + 1].split('=');
            settings[key] = value === 'true' || value === 'false' ? value === 'true'
                : Number(value);
        }
    });
    const json = args.includes('--json');
    if (!json)
    {
        console.log(`inputs: ${INPUTS}`);
    }
    for (const bits of widths)
    {
        for (const executors of executorCounts)
        {
            const result = await runOnce(/** @type {32 | 64} */ (bits), executors,
                { scale, share, settings });
            if (json)
            {
                console.log(JSON.stringify(result));
                continue;
            }
            console.log(`${bits}-bit, ${executors} executor${executors > 1 ? 's' : ''}`
                + `${share ? ' sharing modules' : ''}, scale ${scale}`
                + `${Object.keys(settings).length > 0 ? `, ${JSON.stringify(settings)}` : ''}`);
            console.log(' phase    published   held  alive  before    made modules  held KiB'
                + '  made KiB');
            for (const { phase, executors: per } of result.rows)
            {
                console.log(` ${phase.padEnd(8)}${String(total(per, 'published')).padStart(10)}`
                    + `${String(total(per, 'held')).padStart(7)}${String(total(per, 'alive'))
                        .padStart(7)}${String(total(per, 'aliveBefore')).padStart(8)}`
                    + `${String(total(per, 'made')).padStart(8)}${String(total(per, 'modules'))
                        .padStart(8)}${String(Math.round(total(per, 'heldBytes') / 1024))
                        .padStart(10)}${String(Math.round(total(per, 'madeBytes') / 1024))
                        .padStart(10)}`);
            }
            const last = result.rows.at(-1).executors;
            const { published } = result.peak;
            const heldKiB = Math.round(result.peak.heldBytes / 1024);
            console.log(` peak held ${result.peak.held} functions, ${heldKiB} KiB; peak alive`
                + ` before a collection ${result.peak.aliveBefore}; made`
                + ` ${total(last, 'made')} for ${published} published at most`
                + ` (${(total(last, 'made') / published).toFixed(2)}x); relinks`
                + ` ${total(last, 'relinks')}, adoptions ${total(last, 'adoptions')}, let go cold`
                + ` ${total(last, 'evictedCold')}; compiled in the process`
                + ` ${result.compiled.functions} functions in ${result.compiled.modules} modules;`
                + ` ${result.seconds.toFixed(1)} s of this machine`);
        }
    }
}

if (isMain(import.meta.url))
{
    await command();
}
