#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter alone over the programs of `bench/micro`: how long an instruction takes it, and
 * what each program leaves - its instructions, its registers and a digest of its memory, by which
 * its gate holds it to the one in C (`interp-c.itest.js`).
 *
 *   node modules/cork/bench/interpreter/run.mjs [--bits 64] [--repeats 3] [--only lua] [--json]
 *       [--memory64] [--cold 2000] [--against c]
 *
 * `--against c` runs it over the interpreter in C too, the two by turns in processes of their
 * own, `--repeats` of each, and prints how they compare. A program much of which the interpreter
 * leaves to JavaScript says little of its speed: the share is printed.
 *
 * `--cold N` runs N instructions at a time, 2 MB of other memory written between: in a game the
 * interpreter meets code now and then, its records gone from the processor's caches. Hot loops
 * alone said a third faster of a layout that was slower than the C there.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { blockState, interpret } from '../../src/interp.js';
import { blockState64, interpret64 } from '../../src/interp64.js';
import { WASM_INTERPRETER_AREA, WasmExit, createWasmInterpreter,
    loadInterpreter } from '../../src/interp-wasm.js';
import { ownLayout, pagesFor, tablesSize } from '../../src/runtime/layout.js';
import { createPageTable } from '../../src/runtime/pages.js';

const { values } = parseArgs({ options: { bits: { type: 'string', default: '32' },
    repeats: { type: 'string', default: '3' }, only: { type: 'string', default: '' },
    json: { type: 'boolean', default: false }, against: { type: 'string' },
    memory64: { type: 'boolean', default: false }, cold: { type: 'string', default: '0' } } });
const bits = values.bits === '64' ? 64 : 32;
const repeats = Number(values.repeats);
const IMAGES = new URL(`../micro/images${bits === 64 ? '64' : ''}/`, import.meta.url);
const files = readdirSync(IMAGES).filter(file=>file.includes(values.only ?? ''));
const RAM = 32 << 20;
const START = 0x401000;
const STACK = 0x800000;
const cold = Number(values.cold);
const RUN = cold || 1 << 30;
const OTHERS = new Float64Array(cold ? 1 << 18 : 0);

/** A memory64 is a run's: the state past the program's memory, and long mode's in a space. */
const placed = !values.memory64 ? {} : { address: /** @type {const} */ ('i64'),
    entryBytes: /** @type {const} */ (8), ramBase: 0, stateAt: RAM,
    ...bits === 64 ? { space: 2 ** 33 } : {} };

/** @param {number[]} all */
const median = all=>[...all].sort((a, b)=>a - b)[all.length >> 1];

/** @typedef {{ file: string, build: string, retired: number, left: number, state: string,
 *     times: number[] }} Ran  `build`: of the sources the interpreter was made from */

function measured(){
    const layout = ownLayout({ ramSize: RAM, bits, hashSlots: 1 << 16, ...placed });
    const pages = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
    const memory = values.memory64
        ? new WebAssembly.Memory(/** @type {any} */ ({ address: 'i64', initial: BigInt(pages),
            maximum: BigInt(pages) }))
        : new WebAssembly.Memory({ initial: pages, maximum: pages });
    createPageTable(memory, layout);
    const tier = createWasmInterpreter({ memory, layout, area: layout.tables + tablesSize(layout),
        // Past what the counts tell only at its powers: a program is run to its end.
        hotThreshold: 255, trapPort: 0xb077, parkBase: 0x100000 });
    if (tier === null)
    {
        throw new Error('the interpreter does not run over this layout');
    }
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const registers = bytes.subarray(layout.regs, layout.regs + bits * 2);

    /** @param {Uint8Array} image @returns {Omit<Ran, 'file' | 'build' | 'times'> & { time: number }} */
    const once = image=>{
        bytes.fill(0, layout.ramBase, layout.ramBase + RAM);
        bytes.set(image, layout.ramBase + START);
        registers.fill(0);
        bytes.fill(0, layout.x87, layout.x87 + 128);
        bytes.fill(0, layout.xmm, layout.xmm + bits * 4);
        view.setUint32(layout.regs + 4 * bits / 8, STACK, true);
        view.setUint32(layout.eflags, 2, true);
        view.setUint32(layout.eip, START, true);
        view.setUint8(layout.x87Top, 0);
        view.setUint8(layout.x87Empty, 0xff);
        view.setUint16(layout.x87Control, 0x37f, true);
        view.setUint16(layout.x87Status, 0, true);
        view.setUint32(layout.mxcsr, 0x1f80, true);
        const state = /** @type {any} */ ((bits === 64 ? blockState64 : blockState)({ memory,
            layout }));
        let retired = 0;
        let left = 0;
        let time = 0;
        for (;;)
        {
            OTHERS.fill(retired);
            const started = performance.now();
            const code = tier.run(RUN);
            time += performance.now() - started;
            retired += tier.retired();
            if (code === WasmExit.HALT)
            {
                break;
            }
            if (code === WasmExit.FAULT)
            {
                throw new Error(`fault ${tier.exitValue()} at ${view.getUint32(layout.eip, true)
                    .toString(16)}`);
            }
            if (code === WasmExit.UNSUPPORTED)
            {
                state.syncIn();
                if (bits === 32)
                {
                    state.eip = view.getUint32(layout.eip, true);
                }
                state.retired = 0;
                (bits === 64 ? interpret64 : interpret)(state, 1);
                state.syncOut();
                retired += state.retired;
                left += state.retired;
            }
        }
        const digest = createHash('sha256')
            .update(bytes.subarray(layout.ramBase, layout.ramBase + RAM)).update(registers)
            .update(String(view.getUint32(layout.eflags, true))).digest('hex');
        return { retired, left, state: digest, time };
    };

    return files.map(file=>{
        const image = readFileSync(new URL(file, IMAGES));
        const { retired, left, state } = once(image);
        const times = Array.from({ length: repeats }, ()=>once(image).time * 1e6 / retired);
        return { file, build: tier.compiled()?.source ?? '', retired, left, state, times };
    });
}

/** The same in a process of its own, `loaded` before it. @returns {Ran[]} */
const elsewhere = (/** @type {string[]} */ ...loaded)=>JSON.parse(execFileSync(process.execPath,
    [...loaded, fileURLToPath(import.meta.url), '--json', '--bits', String(bits),
        ...values.memory64 ? ['--memory64'] : [], '--cold', String(cold), '--repeats',
        // The first are before the browser's better code of it.
        '5', '--only', values.only ?? ''], { maxBuffer: 1 << 26 }).toString());

if (values.against === undefined)
{
    await loadInterpreter({ bits, ...placed });
    const all = measured();
    if (values.json)
    {
        process.stdout.write(JSON.stringify(all));
    }
    else
    {
        for (const { file, retired, left, times } of all)
        {
            console.log(`${file.padEnd(28)} ${median(times).toFixed(1).padStart(6)} ns an`
                + ` instruction, ${retired} of them, ${(100 * left / retired).toFixed(1)} % left`);
        }
    }
}
else if (values.against === 'c')
{
    const preload = new URL('../../src/testing/c-builds.preload.js', import.meta.url).href;
    /** @type {Ran[][]} */
    const both = [[], []];
    for (let round = 0; round < repeats; round++)
    {
        for (const [k, all] of [elsewhere('--import', preload), elsewhere()].entries())
        {
            all.forEach((one, i)=>(both[k][i] ??= { ...one, times: [] }).times.push(...one.times));
        }
    }
    const [inC, rust] = both;
    /** @type {number[]} */
    const ratios = [];
    for (const [k, own] of inC.entries())
    {
        const its = rust[k];
        const [a, b] = [median(own.times), median(its.times)];
        const same = own.state === its.state && own.retired === its.retired;
        const fair = its.left / its.retired < 0.002 && own.left / own.retired < 0.002;
        fair && ratios.push(b / a);
        console.log(`${own.file.padEnd(28)} ${same ? 'same' : 'DIFFERS'}  C ${a.toFixed(1)}`
            + `  Rust ${b.toFixed(1)} ns, ${(b / a).toFixed(2)}${fair ? ''
                : `, ${(100 * its.left / its.retired).toFixed(1)} % left to JavaScript`}`);
    }
    console.log(`geometric mean of ${ratios.length}: ${Math.exp(ratios.reduce((sum, ratio)=>
        sum + Math.log(ratio), 0) / ratios.length).toFixed(2)} of C`);
}
else
{
    throw new Error(`--against ${values.against}: only c is known`);
}
