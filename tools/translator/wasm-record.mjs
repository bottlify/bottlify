/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What JavaScriptCore's interpreter holds of our wasm beside its bytes: a record of every
 * function, made as a module is compiled, whether it runs or not.
 *
 *     node tools/translator/wasm-record.mjs [--bits 32|64] [--regions N]
 *     node tools/translator/wasm-record.mjs PROGRAM.exe [ARGUMENT...] | MODULE.wasm...
 *     bun tools/translator/wasm-record.mjs --calibrate [--bits 32|64] [--regions N]
 *
 * The first counts the first N regions of each image of the stand, as a process of one run has
 * them. The prices are measured, not read: `--calibrate`, run by a Bun, holds the same modules
 * on its engine with one kind of instruction made less in place. A function of one piece over and
 * over will not do for it: its buffers, kept as they grew, held up to half as much again.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Bytes, CODE, sectionsOf } from '../../modules/cork/src/runtime/module-bytes.js';
import { isMain } from '../lib/common.mjs';
import { instructionsOf } from '../lib/wasm-code.mjs';

/** The engine the prices are of. */
export const ENGINE = 'JavaScriptCore of Bun 1.5.0 (webkit 98ba5155), Linux x64';
/** Bytes an instruction, a target of a table by itself; one not named here holds nothing. */
export const PRICES = Object.freeze({ block: 8, loop: 67, if: 9, else: 8, br: 13, br_table: 4,
    target: 12, call: 29, return_call: 26, global: 6 });

const NAMES = new Map([[0x02, 'block'], [0x03, 'loop'], [0x04, 'if'], [0x05, 'else'], [0x0c, 'br'],
    [0x0d, 'br'], [0x0e, 'br_table'], [0x10, 'call'], [0x11, 'call'], [0x12, 'return_call'],
    [0x13, 'return_call'], [0x23, 'global'], [0x24, 'global']]);

/** @typedef {{ modules: number, functions: number, wasm: number, toFallback: number,
 *     counts: Record<string, number> }} Counted  `toFallback`: targets that go where an index
 *     past the table does */

/** @returns {Counted} */
export const nothingCounted = ()=>({ modules: 0, functions: 0, wasm: 0, toFallback: 0,
    counts: Object.fromEntries(Object.keys(PRICES).map(name=>[name, 0])) });

/** The bodies of a module's functions, in place. @param {Uint8Array} wasm */
function* bodiesOf(wasm){
    const code = sectionsOf(wasm).find(one=>one.id === CODE);
    if (code === undefined)
    {
        return;
    }
    const bytes = new Bytes(wasm, code.from);
    for (let left = bytes.number(); left > 0; left--)
    {
        const length = bytes.number();
        bytes.at += length;
        yield wasm.subarray(bytes.at - length, bytes.at);
    }
}

/** A module's instructions that are priced, added up. @param {Counted} sum @param {Uint8Array} wasm */
export function count(sum, wasm){
    sum.modules++;
    sum.wasm += wasm.length;
    for (const body of bodiesOf(wasm))
    {
        sum.functions++;
        for (const { at, op } of instructionsOf(body))
        {
            const name = NAMES.get(op);
            if (name === undefined)
            {
                continue;
            }
            sum.counts[name]++;
            if (name === 'br_table')
            {
                const table = new Bytes(body, at + 1);
                const targets = Array.from({ length: table.number() }, ()=>table.number());
                const fallback = table.number();
                sum.counts.target += targets.length + 1;
                sum.toFallback += targets.filter(target=>target === fallback).length;
            }
        }
    }
    return sum;
}

/** @param {Counted} sum  by name, the bytes held */
export const priced = sum=>Object.fromEntries(Object.entries(PRICES).map(([name, price])=>
    [name, price * sum.counts[name]]));

/** @param {Counted} sum */
export function tell(sum){
    const held = priced(sum);
    const all = Object.values(held).reduce((total, bytes)=>total + bytes, 0);
    const share = (/** @type {number} */ bytes)=>
        `${(100 * bytes / Math.max(1, all)).toFixed(1)} %`.padStart(8);
    return [`${sum.modules} modules, ${sum.functions} functions, ${sum.wasm} B of wasm: a record`
        + ` of ${all} B, ${(all / Math.max(1, sum.wasm)).toFixed(2)} a byte of wasm`,
    `prices of ${ENGINE}; what a function and a module hold besides is not measured`,
    ...Object.entries(held).sort((a, b)=>b[1] - a[1]).map(([name, bytes])=>`  ${
        name.padEnd(12)}${String(sum.counts[name]).padStart(9)} at ${
        String(PRICES[/** @type {keyof typeof PRICES} */ (name)]).padStart(2)}${
        String(bytes).padStart(10)} B${share(bytes)}`),
    `  of the targets ${sum.toFallback} go where an index past the table does: ${
        PRICES.target * sum.toFallback} B`].join('\n');
}

/** A function's kind of instruction made one of as many bytes that holds nothing, or, of a loop, a
 * block: what is held less is the kind's own. The rest of the bytes are `nop`s.
 * @type {Record<string, (body: Uint8Array, at: number, end: number) => number>} by its name, how
 *     many of the priced one instruction was */
const LESS = {
    loop: (body, at)=>{
        body[at] = 0x02;
        return 1;
    },
    br_if: (body, at, end)=>{
        body.fill(0x01, at, end)[at] = 0x1a; // drop
        return 1;
    },
    target: (body, at, end)=>{
        const table = new Bytes(body, at + 1);
        const targets = table.number();
        for (let k = 0; k < targets; k++)
        {
            table.number();
        }
        // The index dropped, and a branch to the fallback, whose own price is added below.
        const fallback = table.at;
        body.fill(0x01, at, fallback)[at] = 0x1a;
        body[fallback - 1] = 0x0c;
        return fallback - 1 > at && end > fallback ? targets + 1 : 0;
    },
    'i32.const': (body, at, end)=>{
        body.fill(0x01, at + 2, end)[at + 1] = 0;
        return Number(end - at > 2);
    },
};
/** The opcode of each. @type {Record<string, number>} */
const OPCODES = { loop: 0x03, br_if: 0x0d, target: 0x0e, 'i32.const': 0x41 };

/** A module with a kind of instruction made less, and how many there were.
 * @param {Uint8Array} wasm @param {string} kind */
export function lessOf(wasm, kind){
    const made = wasm.slice();
    let times = 0;
    for (const body of bodiesOf(made))
    {
        for (const { at, end, op } of [...instructionsOf(body)])
        {
            times += op === OPCODES[kind] ? LESS[kind](body, at, end) : 0;
        }
    }
    return { made, times };
}

/** This process's own memory the modules take, after as many were compiled before.
 * @param {Uint8Array[]} modules */
function heldBy(modules){
    const { Bun } = /** @type {any} */ (globalThis);
    const own = ()=>{
        Bun.gc(true);
        Bun.gc(true);
        return 1024 * Number(/^Pss_Anon:\s+(\d+)/m.exec(
            readFileSync('/proc/self/smaps_rollup', 'utf8'))?.[1]);
    };
    /** @type {WebAssembly.Module[]} */
    const held = [];
    const TURNS = 8;
    const turn = ()=>modules.forEach(wasm=>
        held.push(new WebAssembly.Module(/** @type {any} */ (wasm))));
    turn();
    const before = own();
    for (let k = 0; k < TURNS; k++)
    {
        turn();
    }
    const bytes = (own() - before) / TURNS;
    return held.length === (TURNS + 1) * modules.length ? bytes : NaN;
}

/**
 * What each of `LESS` holds in the modules themselves. An arm is a process that holds modules and
 * does no more: one that made them too held what making them left, half a megabyte either way.
 * @param {Uint8Array[]} modules
 */
function calibrate(modules){
    const RUNS = 5;
    const folder = mkdtempSync(join(tmpdir(), 'wasm-record-'));
    const env = { ...process.env, BUN_JSC_useBBQJIT: '0', BUN_JSC_useOMGJIT: '0' };
    try
    {
        const arms = ['nothing', ...Object.keys(LESS)].map(kind=>{
            const less = modules.map(wasm=>kind === 'nothing' ? { made: wasm, times: 0 }
                : lessOf(wasm, kind));
            const file = join(folder, kind);
            writeFileSync(file, Buffer.concat(less.flatMap(({ made })=>
                [Buffer.from(Uint32Array.of(made.length).buffer), made])));
            return { kind, file, times: less.reduce((sum, one)=>sum + one.times, 0),
                held: /** @type {number[]} */ ([]) };
        });
        for (let k = 0; k < RUNS; k++)
        {
            for (const { kind, file, held } of arms)
            {
                const { status, stdout, stderr } = spawnSync(process.execPath,
                    [fileURLToPath(import.meta.url), '--held', file], { encoding: 'utf8', env });
                if (status !== 0)
                {
                    throw new Error(`not measured: without ${kind}, ended with ${status}: ${
                        stderr}`);
                }
                held.push(Number(stdout.trim()));
            }
        }
        const [whole, ...others] = arms.map(({ held, ...arm })=>
            ({ ...arm, held: held.sort((a, b)=>a - b) }));
        console.log(`${modules.length} modules hold ${whole.held.join(' ')} B`);
        others.forEach(({ kind, times, held })=>console.log(`  without ${times} of ${kind}: ${
            held.join(' ')} B, ${((whole.held[RUNS >> 1] - held[RUNS >> 1]) / times).toFixed(1)
        } B each`));
    }
    finally
    {
        rmSync(folder, { recursive: true });
    }
}

/** The modules of a file `calibrate` wrote, each after its length. @param {string} file */
function modulesOf(file){
    const all = readFileSync(file);
    const modules = [];
    for (let at = 0; at < all.length;)
    {
        const length = all.readUInt32LE(at);
        modules.push(new Uint8Array(all.subarray(at + 4, at + 4 + length)));
        at += 4 + length;
    }
    return modules;
}

/** The first regions of each image of the stand, as a process of one run has them.
 * @param {32 | 64} bits @param {number} regions */
async function standModules(bits, regions){
    const { corpus, RUN_OPTIONS } = await import('../lib/emit-corpus.mjs');
    const { regionModule } = await import('../../modules/cork/src/region-module.js');
    const { placeTestWorkspace } =
        await import('../../modules/cork/src/testing/workspace.fixture.js');
    await placeTestWorkspace();
    return Array.from(corpus(bits, regions, 0), ({ code, at, entry })=>regionModule({ code, at,
        entry, ...RUN_OPTIONS[0], ...bits === 64 ? { bits, space: 2 ** 33 } : {} }).wasm);
}

/** @param {string} program @param {string[]} words */
async function programModules(program, words){
    const { run } = await import('./live-wasm.mjs');
    const { modules } = await run(program, words, {}, 1);
    return [...modules.values()].filter(wasm=>wasm !== null);
}

if (isMain(import.meta.url))
{
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
        bits: { type: 'string', default: '32' }, regions: { type: 'string', default: '40' },
        calibrate: { type: 'boolean', default: false }, held: { type: 'string' } } });
    if ((values.calibrate || values.held !== undefined) && !('Bun' in globalThis))
    {
        throw new Error('not measured: --calibrate is for a Bun, whose engine it measures');
    }
    if (values.held !== undefined)
    {
        console.log(heldBy(modulesOf(values.held)));
        process.exit(0);
    }
    const modules = positionals[0]?.endsWith('.exe')
        ? await programModules(positionals[0], positionals.slice(1))
        : positionals.length > 0 ? positionals.map(file=>new Uint8Array(readFileSync(file)))
            : await standModules(values.bits === '64' ? 64 : 32, Number(values.regions));
    if (values.calibrate)
    {
        calibrate(modules);
    }
    else
    {
        console.log(tell(modules.reduce(count, nothingCounted())));
    }
    process.exit(0);
}
