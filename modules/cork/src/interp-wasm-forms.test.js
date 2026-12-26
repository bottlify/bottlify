/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every form of an instruction of the decoder's tables, alone and under each prefix, on the
 * interpreter in wasm and on the JavaScript one: the same registers, flags, floats and memory, the
 * same fault. What the tier leaves is listed by name and fails when it is not what is written here:
 * the list only shrinks, and at its end no program needs the JavaScript interpreter.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { MODE_64, decode } from './decode/decoder.js';
import { blockState, interpret } from './interp.js';
import { blockState64, interpret64 } from './interp64.js';
import { WASM_INTERPRETER_AREA, WASM_INTERPRETER_STATICS_AT, WasmExit, createWasmInterpreter }
    from './interp-wasm.js';
import { eflagsOf } from './emit/flags.js';
import { ownLayout, pagesFor, tablesSize } from './runtime/layout.js';
import { PageFlag, createPageTable } from './runtime/pages.js';
import { TABLE_FORMS } from './testing/integer-programs.js';
import { random } from './testing/sequences.js';

const RAM = 1 << 20;
const CODE = 0x1000;
const DATA = 0x8000;
const STACK = 0x9000;
/** Where a program's state is looked at after: its data and its stack. */
const SEEN = 0x1400;
const TRAP_PORT = 0xb077;
/** The memory a form may touch, set anew before each: bytes of a longer random run. */
const REACHED = 0x12000;
const NOISE = (()=>{
    const next = random(1);
    return Uint8Array.from({ length: REACHED + 0x4000 }, ()=>Math.floor(next() * 256));
})();

/** The x87's forms, by their two bytes; the tables' rows and pages of them are the decoder's. */
const X87_FORMS = Array.from({ length: 64 }, (_, k)=>({ op: 'x87', prefix: [],
    bytes: [0xd8 | k >> 3], row: k & 7 }));
/** @type {Record<string, number[]>} */
const PREFIXES = { '-': [], '66': [0x66], '67': [0x67], 'f2': [0xf2], 'f3': [0xf3], 'fs': [0x64],
    'gs': [0x65], 'lock': [0xf0], 'rex.w': [0x48] };

const ORDER = Object.keys(PREFIXES).sort();

/** @param {32 | 64} bits */
function machine(bits){
    const layout = ownLayout({ ramSize: RAM, hashSlots: 1 << 16, bits });
    const area = layout.tables + tablesSize(layout);
    const pages = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    const table = createPageTable(memory, layout);
    /** @type {number[][]} */
    const written = [];
    const ports = { trapPort: TRAP_PORT, read: (/** @type {number} */ port)=>port * 0x10001,
        write: (/** @type {number[]} */ ...what)=>void written.push(what) };
    const tier = createWasmInterpreter({ memory, layout, area, precise: true, hotThreshold: 200,
        statics: (bits === 64 ? layout.regs : 0) + WASM_INTERPRETER_STATICS_AT,
        trapPort: TRAP_PORT, parkBase: 0x100000, ports });
    assert.ok(tier);
    const state = ()=>/** @type {any} */ ((bits === 64 ? blockState64 : blockState)({ memory,
        layout, ports }));
    return { bits, layout, table, tier, state, written, view: new DataView(memory.buffer),
        bytes: new Uint8Array(memory.buffer) };
}

/** @typedef {ReturnType<typeof machine>} Machine */

/**
 * How the memory a form meets is: open; its data's page shut; the next one shut, with every address
 * a few bytes before it; both watched for writes; or the code's next page shut, the form's end
 * at it or `over` past it.
 * @typedef {'open' | 'shut' | 'across' | 'watched' | 'beside' | 'over'} Memory
 */
const PAGE = 0x1000;

/** A program's start: its code, and registers, floats and data made of `seed`.
 * @param {Machine} m @param {number[]} code @param {number} seed @param {Memory} memory
 * @param {number} length  the instruction's */
function stand(m, code, seed, memory, length){
    const { bits, layout, view, bytes } = m;
    const next = random(seed);
    const below = (/** @type {number} */ n)=>Math.floor(next() * n);
    const ram = layout.ramBase;
    m.written.length = 0;
    // All an address of sixteen bits reaches, and a bit's number past it.
    bytes.set(NOISE.subarray(below(NOISE.length - REACHED), NOISE.length).subarray(0, REACHED),
        ram);
    const at = startOf(memory, length);
    bytes.fill(0xf4, ram + at, ram + at + 0x40);
    bytes.set(code, ram + at);
    const shut = memory === 'shut' ? DATA : memory === 'across' ? STACK : CODE + PAGE;
    for (const page of [CODE + PAGE, DATA, STACK])
    {
        m.table.clearRange(page, PAGE, 0xff);
        m.table.markRange(page, PAGE, memory === 'watched' && page !== CODE + PAGE
            ? PageFlag.WATCH : page === shut && !['open', 'watched'].includes(memory)
                ? PageFlag.INACCESSIBLE : 0);
    }
    const width = bits / 8;
    for (let r = 0; r < width * 2; r++)
    {
        // The registers an address is made of point at the data.
        const value = r === 1 ? below(40) : r === 0 ? below(2 ** 31)
            : memory === 'across' ? STACK - 4 - below(12) - (r === 4 ? 16 : 0)
                : r === 4 ? STACK : DATA + 0x200 + below(0x600);
        bits === 64 ? view.setBigUint64(layout.regs + r * 8, BigInt(value), true)
            : view.setUint32(layout.regs + r * 4, value, true);
        for (let i = 0; i < 4; i++)
        {
            view.setUint32(layout.xmm + r * 16 + i * 4, below(2) === 0 ? below(2 ** 31)
                : 0x3f000000 + below(1 << 24), true);
        }
    }
    for (let r = 0; r < 8; r++)
    {
        view.setFloat64(layout.x87 + r * 16, (below(2000) - 1000) / 8, true);
    }
    view.setUint8(layout.x87Top, below(8));
    view.setUint8(layout.x87Empty, below(4) === 0 ? below(256) : 0);
    view.setUint16(layout.x87Control, 0x37f, true);
    view.setUint16(layout.x87Status, 0, true);
    view.setUint32(layout.mxcsr, 0x1f80, true);
    view.setUint32(layout.fsBase, 0x40, true);
    if (bits === 64)
    {
        view.setUint32(/** @type {number} */ (layout.gsBase), 0x80, true);
        view.setUint32(layout.eip + 4, 0, true);
    }
    view.setUint32(layout.eip, at, true);
    view.setUint32(layout.eflags, 2 | below(0x1000) & 0x8d5, true);
}

/** Where the form lies. @param {Memory} memory @param {number} length */
const startOf = (memory, length)=>(memory === 'beside' ? CODE + PAGE - length
    : memory === 'over' ? CODE + PAGE - length + 1 : CODE);

/** What a program could see. @param {Machine} m @param {string} ended */
function seen(m, ended){
    const { bits, layout, view, bytes } = m;
    const hex = (/** @type {number} */ at, /** @type {number} */ length)=>
        Buffer.from(bytes.subarray(at, at + length)).toString('hex');
    const width = bits / 8;
    return /** @type {Record<string, unknown>} */ ({ ended, ip: view.getUint32(layout.eip, true), flags: eflagsOf(view, layout),
        regs: Array.from({ length: width * 2 }, (_, r)=>hex(layout.regs + r * width, width)),
        xmm: Array.from({ length: width * 2 }, (_, r)=>hex(layout.xmm + r * 16, 16)),
        x87: Array.from({ length: 8 }, (_, r)=>hex(layout.x87 + r * 16, 8)),
        x87State: [view.getUint8(layout.x87Top), view.getUint8(layout.x87Empty),
            view.getUint16(layout.x87Control, true), view.getUint16(layout.x87Status, true),
            view.getUint32(layout.mxcsr, true)],
        written: m.written.map(what=>what.join()),
        pages: [DATA, STACK].map(page=>m.table.get(page / PAGE)),
        memory: hex(layout.ramBase + DATA, SEEN) });
}

/** @param {number} vector @param {{ address: number, write: boolean } | null} access */
const faultOf = (vector, access)=>`fault ${vector}${access === null ? ''
    : ` ${access.write ? 'write' : 'read'} 0x${access.address.toString(16)}`}`;

/** One instruction on the JavaScript interpreter, `none` where it has no model of it.
 * @param {Machine} m */
function onJs(m){
    const state = m.state();
    state.syncIn();
    try
    {
        while (state.retired === 0)
        {
            (m.bits === 64 ? interpret64 : interpret)(state, 1);
        }
    }
    catch (e){
        const { vector, eip, address, write } = /** @type {{ vector?: number, eip?: number,
            address?: number, write?: boolean }} */ (e);
        if (vector === undefined)
        {
            return 'none';
        }
        state.syncOut();
        m.view.setUint32(m.layout.eip, eip ?? CODE, true);
        return faultOf(vector, address === undefined ? null : { address, write: write === true });
    }
    state.syncOut();
    return state.trapped.length > 0 ? `trap ${state.trapped[0]}` : state.halted ? 'halt' : 'ran';
}

/** The same on the tier, `left` where it leaves it. @param {Machine} m */
function onTier(m){
    // A repeat is charged by the element, and goes on in the next run.
    let code = m.tier.run(1);
    while (code === WasmExit.BUDGET && m.tier.retired() === 0)
    {
        code = m.tier.run(1);
    }
    return code === WasmExit.UNSUPPORTED ? 'left' : code === WasmExit.HALT ? 'halt'
        : code === WasmExit.TRAP ? `trap ${m.tier.exitValue()}`
            : code === WasmExit.FAULT ? faultOf(m.tier.exitValue(), m.tier.fault()) : 'ran';
}

const MEMORIES = /** @type {const} */ (['open', 'shut', 'across', 'watched', 'beside', 'over']);
/** The prefixes under which the other memories are met. */
const WAYS = new Set(['-', '66', '67', 'rex.w']);
/** Random by their nature: `rdrand` fills a register anew. */
const APART = new Set(['rdrand']);

/**
 * What the tier leaves of each instruction: the prefixes it does under, `-` for none.
 * @param {32 | 64} bits
 */
function leftOf(bits){
    const m = machine(bits);
    /** @type {Map<string, Set<string>>} */
    const left = new Map();
    /** @type {string[]} */
    const differ = [];
    let ran = 0;
    for (const [index, form] of [...TABLE_FORMS, ...X87_FORMS].entries())
    {
        for (const [name, prefix] of Object.entries(PREFIXES))
        {
            for (const [k, modrm] of [0x03, 0x44, 0xc2].entries())
            {
                if (name === 'rex.w' && bits === 32)
                {
                    continue;
                }
                const code = [...name === 'rex.w' ? [] : prefix, ...form.prefix,
                    ...name === 'rex.w' ? prefix : [], ...form.bytes,
                    modrm | Math.max(form.row, 0) << 3, 0x24, 0x10, 0, 0, 0, 0, 0, 0, 0];
                const bytes = Buffer.from(code).toString('hex');
                const decoded = decode(at=>code[at - CODE] ?? 0xf4, CODE,
                    bits === 64 ? MODE_64 : undefined);
                if ('refused' in decoded)
                {
                    continue;
                }
                for (const [way, memory] of MEMORIES.entries())
                {
                    if (memory !== 'open' && !WAYS.has(name))
                    {
                        continue;
                    }
                    const { length, op } = decoded;
                    const seed = (index * 32 + k) * MEMORIES.length + way;
                    stand(m, code, seed, memory, length);
                    const tier = onTier(m);
                    if (tier === 'left')
                    {
                        left.set(op, (left.get(op) ?? new Set()).add(name));
                        continue;
                    }
                    const actual = seen(m, tier);
                    stand(m, code, seed, memory, length);
                    const js = onJs(m);
                    if (js === 'none' || APART.has(op))
                    {
                        continue;
                    }
                    ran++;
                    const expected = seen(m, js);
                    if (!isDeepStrictEqual(actual, expected))
                    {
                        differ.push(`${op} ${name} ${memory} ${bytes}: ${Object.entries(expected)
                            .filter(([key, value])=>!isDeepStrictEqual(value, actual[key]))
                            .map(([key, value])=>`${key} ${String(actual[key]).slice(0, 80)} for `
                                + String(value).slice(0, 80)).join('; ')}`);
                    }
                }
            }
        }
    }
    return { left, differ, ran };
}

/**
 * What the tier still leaves, by width and by the prefixes it does under: forms to write in
 * `interp-wasm.c`. `popf` and `iret` are left where they set TF.
 * @type {Record<32 | 64, Record<string, string>>}
 */
const LEFT = {
    32: {
        '- 66 67 f2 f3 fs gs': 'cli sti',
        '66': 'call ja jae jb jbe je jecxz jg jge jl jle jmp jne jno jnp jns '
            + 'jo jp js loop loope loopne',
    },
    64: {
        '- 66 67 f2 f3 fs gs rex.w': 'cli sgdt sidt sldt smsw sti str',
    },
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`each form runs on the tier as on the JavaScript interpreter, at ${bits} bits`, t=>{
        const { left, differ, ran } = leftOf(bits);
        /** @type {Record<string, string[]>} */
        const still = {};
        for (const [op, under] of left)
        {
            (still[ORDER.filter(name=>under.has(name)).join(' ')] ??= []).push(op);
        }
        const wanted = Object.fromEntries(Object.entries(still)
            .map(([under, ops])=>[under, ops.sort().join(' ')]));
        t.diagnostic(`${ran} compared, ${Object.values(still).flat().length} instructions left`
            + ' under some prefix');
        assert.deepEqual(differ, []);
        assert.deepEqual(wanted, LEFT[bits]);
    });
}
