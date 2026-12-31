/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the wasm a run translates is made of: every byte the emitter writes, put to the
 * part of the emitter that wrote it (the innermost one of its call stack that says what
 * the byte is for), against the guest bytes the live regions hold.
 *   node tools/translator/emit-bytes.mjs [--bits 32|64] [--space GIB] [--warm N] [--top N]
 *       [--cork JSON] [--weights FILE] [workload... | --stretch FILE | --exe FILE [--args TEXT]]
 * The workloads are the stand's (`modules/cork/bench/micro`), run as the stand runs them
 * (`tools/bench/stand.js`), translation in this thread. "written" is the bytes written
 * into bodies, the dropped and the rewritten among them; "made" the modules' own.
 * `--space` runs them in a space of so many GiB, its accesses through the frame table, as
 * a Windows process runs (2 at 32 bits, 8 to 64 at 64); without it the RAM lies flat.
 * `--stretch` plays a recorded stretch of a program (`lib/stretch-host.mjs`) and `--exe` runs a
 * program as the app does, its memory flat over the run where it is in the product.
 * `--weights FILE` counts in place of bytes what each instruction weighs, by its opcode, in what an
 * engine makes of it (`jsc-code.mjs --weights`); `--cork JSON` translates so configured.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMemory } from '@bottlify/cellar';
import { Body } from '../../modules/cork/src/wasm/encoder.js';
import { createCorkHost } from '../../modules/core/src/layers/cpu/internal/cork-host.js';
import * as engine from '../../modules/cork/src/index.js';
import { createRunAccount } from '../../modules/core/src/layers/cache/account.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';

// This thread translates in a workspace of a run of its own (`emit/workspace.js`).
await placeTestWorkspace();

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const option = (name, fallback)=>{
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : fallback;
};
const bits = Number(option('--bits', '32'));
const warm = Number(option('--warm', '20'));
const top = Number(option('--top', '4'));
const space = Number(option('--space', '0')) * 2 ** 30;
/** The RAM a workload has, a space's frames given it as a kernel gives them. */
const RAM = 16 << 20;
const stretch = option('--stretch', '');
const exe = option('--exe', '');
const settings = JSON.parse(option('--cork', '{}'));
/** By opcode, what one instruction weighs, null for its bytes in the wasm.
 * @type {Record<number, number> | null} */
const weights = option('--weights', '') === '' ? null
    : JSON.parse(readFileSync(option('--weights', ''), 'utf8'));
const names = args.filter((arg, i)=>!arg.startsWith('--') && !args[i - 1]?.startsWith('--'));

/** The parts, by file and function: the first that matches from the innermost frame out. */
const FLAGS = /^(materialise|carryIntoWord|unknownCarryIntoWord|pushFlag|pushCondition|record|recordFloatCompare|eagerWrite|payResult|payResultFor|oweResult|orFlag|storeRecord|clearRecord|payBitTest|payFloatCompare|fuseBitTest)$/;
const ENTRY = /^(prologue|loadState|resetRun|checkStack|checkFrameAssumptions|loadStackDelta|frameDelta|stackDelta|fixedFrameDelta|x87EntryCheck|entryTested|passTested)$/;
const EXITS = /^(epilogue|storeState|storeCarriedState|storeUncarriedState|storeMemoryState|storeLocal|storeMixedRegisters|returnToCaller|returnedEpilogue|exitTails|exitCode|exitFrameEntry|transfer|endBudget|pushOrigin|fillDeferred|writtenOnEntry)$/;
const DISPATCH = /^(dispatchTable|entryLabel|labelBlocks|carryInto|carriesInto|wayInto|emitCopies)$/;
/** @param {string} file @param {string} fn @returns {string | null} */
function partOf(file, fn){
    if (file.endsWith('wasm/encoder.js'))
    {
        return /fram|widen|range|guest|place|memory64/i.test(fn) ? 'memory path' : null;
    }
    if (file.endsWith('emit/bases.js'))
    {
        // A state field's base goes with what reads or writes the field.
        return fn === 'atState' || fn === 'atTables' ? null : 'state access';
    }
    if (file.endsWith('emit/memory.js') && !/flag/i.test(fn))
    {
        return 'memory path';
    }
    if (/emit\/(flags|memory)\.js$/.test(file) || file.endsWith('emit/region.js') && FLAGS.test(fn))
    {
        return 'flags';
    }
    if (file.endsWith('emit/region.js'))
    {
        return ENTRY.test(fn) ? 'entry, checks' : EXITS.test(fn) ? 'exits, epilogue'
            : DISPATCH.test(fn) ? 'block dispatch' : null;
    }
    if (file.endsWith('emit/x87.js'))
    {
        return /shape|guard|check|dirty|empty|stack|spill|carr|landed|tag|top|precision|flush/i.test(fn)
            ? 'x87 bookkeeping' : 'x87 work';
    }
    if (file.endsWith('emit/simd.js'))
    {
        return 'sse work';
    }
    return /\/emit\/[a-z0-9-]+\.js$/.test(file) ? 'integer work' : null;
}

/** By part, its bytes, and by function its own. @type {Map<string, { bytes: number, by: Map<string, number> }>} */
const parts = new Map();
let written = 0;
let depth = 0;
const callSites = (/** @type {unknown} */ _, /** @type {NodeJS.CallSite[]} */ sites)=>sites;
/** @param {number} bytes */
function attribute(bytes){
    const saved = Error.prepareStackTrace;
    const limit = Error.stackTraceLimit;
    Error.prepareStackTrace = callSites;
    Error.stackTraceLimit = 40;
    const holder = /** @type {{ stack: NodeJS.CallSite[] }} */ ({});
    Error.captureStackTrace(holder, attribute);
    const sites = holder.stack;
    Error.prepareStackTrace = saved;
    Error.stackTraceLimit = limit;
    let part = 'region other';
    let name = '?';
    for (const site of sites)
    {
        const file = site.getFileName() ?? '';
        const fn = site.getFunctionName() ?? site.getMethodName() ?? '';
        const found = partOf(file, fn);
        if (found !== null)
        {
            part = found;
            name = `${file.split('/').pop()}:${fn}`;
            break;
        }
        if (name === '?' && file.endsWith('emit/region.js'))
        {
            name = `region.js:${fn}`;
        }
    }
    let one = parts.get(part);
    if (!one)
    {
        parts.set(part, one = { bytes: 0, by: new Map() });
    }
    one.bytes += bytes;
    one.by.set(name, (one.by.get(name) ?? 0) + bytes);
    written += bytes;
}
// The writes, each counted once where it starts: the ones the others call are inside it.
for (const method of ['byte', 'u32', 's32', 'op', 'i32const', 'i64const', 'f32const', 'f64const'])
{
    const own = /** @type {any} */ (Body.prototype)[method];
    if (typeof own !== 'function')
    {
        continue;
    }
    /** @type {any} */ (Body.prototype)[method] = function(/** @type {any[]} */ ...given){
        const before = this.size;
        depth++;
        try
        {
            return own.apply(this, given);
        }
        finally
        {
            depth--;
            if (depth === 0 && this.size !== before)
            {
                const bytes = weights === null ? this.size - before
                    : method === 'byte' || method === 'op' ? weights[given[0]] ?? 0 : 0;
                bytes > 0 && attribute(bytes);
            }
        }
    };
}

const dir = new URL(`../../modules/cork/bench/micro/${bits === 64 ? 'images64' : 'images'}/`,
    import.meta.url);
const files = readdirSync(dir).filter(file=>stretch === '' && exe === '' && file.endsWith('.bin')
    && (names.length === 0 || names.some(name=>file.startsWith(name)))).sort();
const run = await createMemory({ memory: { hot: 2 ** 31 } });
let made = 0;
let guest = 0;
let distinct = 0;
/** @param {any} d  the translator's `diagnostics()` */
const add = d=>{
    made += d.moduleBytes;
    guest += d.overlap.bytes;
    distinct += d.overlap.distinctBytes;
};
if (stretch !== '')
{
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const { host, play } = await (await import('../lib/stretch-host.mjs')).stretchHost(root, stretch, settings);
    play({});
    add(host.cork().diagnostics());
}
if (exe !== '')
{
    const { createApp } = await import('../../modules/core/src/app.js');
    const app = await createApp({ memorySize: 2 ** 30, executable: readFileSync(exe),
        commandLine: `program.exe ${option('--args', '')}`, exitNotice: false,
        cork: { config: { clock: 'virtual', worker: false, ...settings } } });
    // Looked at as it runs: a translator that has ended says no more what its regions held.
    /** @type {any} */
    let seen = null;
    const looks = setInterval(()=>{
        const { cork } = app.debug.tables().find((/** @type {any} */ layer)=>
            layer.name === 'cpu')?.metrics ?? {};
        seen = cork?.overlap ? cork : seen;
    }, 1000);
    const code = await app.run({ timeoutMs: 3.6e6, maxTurns: Number.MAX_SAFE_INTEGER });
    clearInterval(looks);
    if (seen === null)
    {
        throw new Error(`not measured: ${exe} ended with ${code} before it was looked at`);
    }
    add(seen);
    console.log(`${exe.split('/').pop()} ended with ${code}`);
}
for (const file of files)
{
    const host = createCorkHost({ memoryBudget: createRunAccount(run), engine, memorySize: RAM,
        trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x800000, stack: [0x700000, 0x810000],
        ...bits === 64 ? { bits: 64 } : {}, ...space > 0 ? { space, run } : {},
        cork: { clock: 'virtual', worker: false, ...settings } });
    if (space > 0)
    {
        host.back(0, RAM);
    }
    host.writePhysical(0x401000, new Uint8Array(readFileSync(new URL(file, dir))));
    const vector = new Uint8Array(4);
    new DataView(vector.buffer).setUint32(0, 0x401000, true);
    host.writePhysical(0x7000, vector);
    for (let i = 0; i < warm; i++)
    {
        host.runSlice(100_000);
        while (!host.halted())
        {
            await host.cork().translatePending();
            host.runSlice(100_000);
        }
    }
    add(host.cork().diagnostics());
    if (space > 0)
    {
        host.unback(0, RAM);
    }
    host.release?.();
}
const share = (/** @type {number} */ n)=>`${(100 * n / written).toFixed(1)}%`;
const what = stretch !== '' ? `stretch ${stretch.split('/').pop()}`
    : exe !== '' ? `${exe.split('/').pop()} ${option('--args', '')}`.trim()
        : `${bits}-bit ${space > 0 ? 'in a space' : 'flat'}`
            + ` ${files.map(file=>file.slice(0, -4)).join(' ')}`;
console.log(`${what}: ${weights === null ? 'written' : 'weighed'} ${Math.round(written)} B,`
    + ` made ${made} B; guest code in live regions ${guest} B (${distinct} distinct):`
    + ` ${(made / guest).toFixed(1)} wasm B a guest byte, ${(made / distinct).toFixed(1)} a distinct one`);
for (const [part, { bytes, by }] of [...parts].sort((a, b)=>b[1].bytes - a[1].bytes))
{
    const most = [...by].sort((a, b)=>b[1] - a[1]).slice(0, top)
        .map(([name, n])=>`${name} ${share(n)}`).join(', ');
    console.log(`  ${part.padEnd(16)} ${String(Math.round(bytes)).padStart(9)} `
        + `${share(bytes).padStart(6)}  ${(bytes / guest).toFixed(2).padStart(6)} a guest byte;`
        + `  ${most}`);
}
process.exit(0);
