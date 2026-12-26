/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the emitter leaves a scratch local unwritten (`leftUnwritten`) - an address no test
 * asks for, a stack fault that cannot be, a return's `eip`, what a call's return does not
 * reload - nothing reads that local
 * before its next write, on any way through the finished function: proved on the module's
 * own code (`testing/wasm-liveness.js`), at both widths, flat, through the frame table and
 * as a process in a space has it. A program's run sees a stale scratch only where the value
 * left there happens to be wrong. A read found is walked again before it counts
 * (`readOnAWay`): the first pass takes a dispatch to go anywhere, whatever label it was given.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODE_64 } from '../decode/decoder.js';
import { formRegion } from '../region.js';
import { inRun, ownLayout, placedLayout, sharedLayout } from '../runtime/layout.js';
import { nested, pool, program, stacked } from '../testing/long-machine.js';
import { CODE, POOL, bodyOf, preambleOf, programBytes, random } from '../testing/sequences.js';
import { decodeFunctions, readAfterMarksIn } from '../testing/wasm-liveness.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { features } from '../wasm/features.js';
import { UNWRITTEN_MARK } from './memory.js';
import { emitRegion } from './region.js';
import { finishModule, prepareModule } from './module.js';
import { CallStack } from '../runtime/state-places.js';

const IMAGE_BASE = 0x401000;
const RAM = 16 << 20;
/** Where a flat program's RAM lies in the run's memory. */
const RUN = { at: 2 * RAM, bytes: RAM };
/** Regions an image gives, breadth first from its entry. */
const REGIONS = 24;
const CALLS = { hash: true, callReturn: true, looseStacks: true };

/** @typedef {{ name: string, code: Uint8Array, at: number, entry: number }} Program */
/** @typedef {{ layout: ReturnType<typeof ownLayout>, options: any, fallback?: number }} Variant
 *     fallback: the frame deltas the region is made without (`emitRegion`'s `frameFallback`) */

/** A process's layout, its state and tables past its RAM, made for any place and executor. */
const placed = (/** @type {object} */ more)=>placedLayout(sharedLayout(ownLayout({ ramSize: RAM,
    ramBase: 0, stateAt: RAM, processors: 2, ...more })));

/** Long mode's precise code leaves nothing out: no variant of it.
 * @type {Record<32 | 64, Record<string, () => Variant>>} */
const VARIANTS = {
    32: {
        flat: ()=>({ layout: inRun(ownLayout({ ramSize: RAM, ramBase: 0, stateAt: RAM }), RUN),
            options: { ...CALLS, flat: true } }),
        framed: ()=>({ layout: ownLayout({ ramSize: RAM }), options: CALLS }),
        'in a space': ()=>({ layout: placed({}), options: { ...CALLS, atomic: true } }),
        'its deltas looked up': ()=>({ layout: ownLayout({ ramSize: RAM }), options: CALLS,
            fallback: 3 }),
        precise: ()=>({ layout: ownLayout({ ramSize: RAM }), options: { precise: true } }),
    },
    64: {
        framed: ()=>({ layout: ownLayout({ ramSize: RAM, bits: 64 }), options: CALLS }),
        'in a space': ()=>({ layout: placed({ bits: 64, space: 8 * 2 ** 30 }),
            options: { ...CALLS, atomic: true } }),
        'in a space, its deltas looked up': ()=>({ layout: placed({ bits: 64,
            space: 8 * 2 ** 30 }), options: { ...CALLS, atomic: true }, fallback: 3 }),
    },
};

/** @param {Program} what @param {32 | 64} bits */
const regionAt = ({ code, at, entry }, bits)=>formRegion(address=>code[address - at] ?? 0xf4,
    entry, bits === 64 ? { mode: MODE_64 } : {});

/** The micro images' regions. @param {32 | 64} bits @returns {Program[]} */
function images(bits){
    const folder = new URL(`../../bench/micro/images${bits === 64 ? '64' : ''}/`,
        import.meta.url);
    return readdirSync(folder).filter(file=>file.endsWith('.bin')).flatMap(name=>{
        const code = new Uint8Array(readFileSync(new URL(name, folder)));
        const entries = new Set([IMAGE_BASE]);
        for (const entry of entries)
        {
            for (const { exit } of regionAt({ name, code, at: IMAGE_BASE, entry }, bits).blocks)
            {
                for (const target of exit.targets)
                {
                    if (entries.size < REGIONS && target >= IMAGE_BASE
                        && target < IMAGE_BASE + code.length)
                    {
                        entries.add(target);
                    }
                }
            }
        }
        return [...entries].map(entry=>({ name, code, at: IMAGE_BASE, entry }));
    });
}

/**
 * Every one- and two-byte opcode that takes a memory operand, each `reg` field of it, at
 * [esp+16] between a store and a load off esp: in one group with them where it may be. What
 * the decoder or the emitter refuses ends its region, and costs nothing.
 * @returns {Program[]}
 */
function offStack(){
    const opcodes = Array.from({ length: 256 }, (_, op)=>op).flatMap(op=>[[op], [0x0f, op],
        [0x66, 0x0f, op], [0xf3, 0x0f, op], [0xf2, 0x0f, op], [0xf0, op], [0xf0, 0x0f, op]]);
    return opcodes.flatMap(opcode=>Array.from({ length: 8 }, (_, reg)=>({
        name: `${Buffer.from(opcode).toString('hex')} /${reg} [esp+16]`, at: CODE, entry: CODE,
        code: Uint8Array.from([0x89, 0x44, 0x24, 0x08, ...opcode, 0x44 | reg << 3, 0x24, 0x10,
            0x8b, 0x4c, 0x24, 0x0c, 0xf4]) })));
}

/** Seeded programs of the width's own forms. @param {32 | 64} bits @returns {Program[]} */
function seeded(bits){
    if (bits === 32)
    {
        const next = random(0x11fe);
        return [...offStack(), ...Array.from({ length: 400 }, (_, i)=>({ name: `sequence ${i}`,
            at: CODE, entry: CODE, code: programBytes([...preambleOf(next),
                ...bodyOf(next, { longest: 24, pool: POOL })]) }))];
    }
    const instructions = pool();
    return Array.from({ length: 80 }, (_, i)=>[
        program(instructions, 0x11fe + i, 8 + i % 40), nested(instructions, 0x11fe0 + i),
        stacked(instructions, 0x11fe00 + i, 10 + i % 30)]).flat().map(({ code, text }, i)=>({
        name: `program ${i} ${text}`, at: CODE, entry: CODE,
        code: new Uint8Array(Buffer.from(code, 'hex')) }));
}

/** A program's module, its marks in it. @param {Program} what @param {32 | 64} bits
 * @param {Variant} variant */
function marked(what, bits, { layout, options, fallback = 0 }){
    const m = new ModuleBuilder();
    const context = prepareModule(m, layout, { ...features(), armHost: false }, {}, options);
    context.markUnwritten = true;
    const { functionIndex } = emitRegion(context, regionAt(what, bits),
        { entryTop: 0, checked: options.precise === true, frameFallback: fallback });
    finishModule(context, [functionIndex]);
    return m.toBytes();
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`the flag record is reloaded after a call only where a flag of it is read, ${bits}-bit`,
        ()=>{
            /** Loads of the record past the call. @param {number[]} first  what L begins with */
            const reloads = first=>{
                // call out of the region; L: first; sub ecx, 1; jnz L; hlt. The spent budget
                // at L is a way out that hands on what L reads of the flags, or no flag.
                const back = -(first.length + 5) & 0xff;
                const code = Uint8Array.from([0xe8, 0, 0x10, 0, 0, ...first, 0x83, 0xe9, 0x01,
                    0x75, back, 0xf4]);
                const variant = VARIANTS[bits].framed();
                const at = /** @type {number} */ (variant.layout.flagRecord);
                const functions = decodeFunctions(marked({ name: 'loop', code, at: CODE,
                    entry: CODE }, bits, variant));
                const { ops } = functions[functions.length - 1];
                const left = variant.layout.regs + CallStack.BUDGET;
                const call = ops.findIndex(({ op, value })=>op === 0x28 && value === left);
                assert.ok(call > 0, 'the budget the callee left is loaded back');
                return ops.slice(call).filter(({ op, value = 0 })=>(op === 0x28 || op === 0x29)
                    && value >= at && value < at + 32).length;
            };
            // At 32 bits `cin` alone: the way out at hlt stores it beside a `sub`'s record,
            // which has no use for it.
            assert.equal(reloads([]), bits === 32 ? 1 : 0);
            assert.ok(reloads([0x11, 0xd8]) > 0, 'adc eax, ebx reads the carry the callee left');
        });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [name, variant] of Object.entries(VARIANTS[bits]))
    {
        test(`nothing reads a scratch local left unwritten, ${bits}-bit, ${name}`, ()=>{
            const made = variant();
            let marks = 0;
            for (const what of [...images(bits), ...seeded(bits)])
            {
                const found = readAfterMarksIn(marked(what, bits, made), UNWRITTEN_MARK);
                marks += found.marks.length;
                assert.deepEqual(found.read, [],
                    `${what.name} at ${what.entry.toString(16)} reads a local left unwritten`);
            }
            assert.ok(marks > 100, `${marks} places marked`);
        });
    }
}
