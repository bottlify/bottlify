/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of accesses that go off one sum of their registers, each with its displacement in
 * the instruction (`sharesBase`): seeded programs at both widths that read and write off a few
 * pointers, near and far either way, the pointers moved between. They lie in the middle of a
 * piece of memory and at either end of one: past the null range, where the space's memory ends,
 * below 0 and past 4 GiB. Translated flat, by the frame table and interpreted, a program leaves
 * the same registers and memory, and faults at the same instruction and address.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le, random } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000;
const CODE = 0x20000;
/** A `hlt` past the programs, where one that faulted is sent. */
const END = CODE + 2 * FRAME - 16;
const PROGRAMS = 400;
/** Pieces of memory apart: the first past the null range, one with nothing past it, the last. */
const PIECES = [[FRAME, 2 * FRAME], [0x200000, 0x220000], [0x700000, 0x720000]];
/**
 * Where a program's pointers begin and how far off them it goes, so that what it reaches lies
 * mostly inside a piece: any distance off the middle of one; far off pointers about 0, some
 * below it, into what lies past the null range; about the ends; and off pointers past 4 GiB.
 */
const THEMES = [
    { places: [0x208000, 0x210000, 0x209000],
        disps: [0, 4, 8, 0x10, 0x7c, -4, -8, -0x80, 0xffc, 0x1000, -0x1004, 0x7ff8, -0x7000] },
    { places: [0, 8, -8, -0x20, -0x1000, 0x40],
        disps: [0x10000, 0x10010, 0x11ff0, 0x12000, 0x18000, 0x1fff0, 0x11000] },
    { places: [0x10000, 0x10010, 0x21ffc0, 0x71ffc0, 0x71fff0, 0x720000, 0x720010],
        disps: [0, 4, 8, 0x10, -4, -8, -0x10, -0x1000, 0x20] },
    { places: [0x208000, 2 ** 32 + 0x208000, 2 ** 32 - 0x20, 2 ** 32 + 8],
        disps: [0, 8, -8, 0x20, 0x40] },
];
const POINTERS = [3, 6, 7];
const FILL = Uint8Array.from({ length: 2 * FRAME + 8 }, (_, i)=>i * 7 + (i >> 8));

/**
 * @param {(n: number) => number} next  a number below `n` @param {32 | 64} bits
 * @param {number[]} disps
 */
function programOf(next, bits, disps){
    const pick = (/** @type {any[]} */ of)=>of[next(of.length)];
    /** @type {number[]} */
    const code = [];
    // A few displacements a program lives with, so its accesses fall into groups.
    const near = [pick(disps), pick(disps), pick(disps)];
    for (let i = 0; i < 6 + next(12); i++)
    {
        const upper = bits === 64 && next(3) === 0;
        const wide = bits === 64 && next(3) === 0;
        const rex = bits === 64 ? [0x40 | +wide << 3 | +upper] : [];
        const base = pick(POINTERS);
        // A few write the pointer itself.
        const reg = next(24) === 0 ? base : pick([0, 2]);
        const bit = reg === 2 ? 2 : 0;
        const indexed = next(4) === 0;
        // [base + disp32], or with ecx or ecx*4 beside it.
        const at = [...indexed ? [0x84 | reg << 3, pick([0x08, 0x88]) | base]
            : [0x80 | reg << 3 | base], ...le(pick(near) + pick([0, 0, 4, 8]))];
        code.push(...pick([
            [...rex, 0x8b, ...at], [...rex, 0x8b, ...at], [...rex, 0x03, ...at], // mov, add r, m
            [...rex, 0x89, ...at], [...rex, 0x89, ...at], [...rex, 0x01, ...at], // mov, add m, r
            [...rex, 0x0f, 0xb6, ...at], [...rex, 0x88, ...at], //     movzx r, byte; mov byte, r
            [...rex, 0x87, ...at], [...rex, 0x3b, ...at], //                     xchg; cmp
            [0x66, ...rex, 0x8b, ...at],
            [...rex, 0x0f, 0xc1, ...at], [...rex, 0x0f, 0xb1, ...at], //         xadd, cmpxchg m, r
            [...rex, 0x0f, 0xaf, ...at], [...rex, 0x13, ...at], //              imul, adc r, m
            // bt or bts m, r, the bit's number under 128, its carry into the register: the
            // number moves the address, which the instruction computes itself.
            ...[0xa3, 0xab].map(op=>[0x83, 0xe0 | bit, 0x7f, ...rex, 0x0f, op, ...at,
                0x83, 0xd0 | bit, 0]),
            // push m; pop m
            [...rex, 0xff, at[0] & 0xc7 | 0x30, ...at.slice(1),
                ...rex, 0x8f, at[0] & 0xc7, ...at.slice(1)],
            // add base, 8; mov it to another; load it.
            [...bits === 64 ? [0x48 | +upper] : [], 0x83, 0xc0 | base, 8],
            [...bits === 64 ? [0x48] : [], 0x89, 0xc0 | pick(POINTERS) << 3 | pick(POINTERS)],
            [...bits === 64 ? [0x48 | +upper << 2 | +upper] : [], 0x8b, 0x80 | base << 3 | base,
                ...le(pick(near))],
        ]));
    }
    return [...code, 0xf4];
}

/** @param {32 | 64} bits @param {object} cork */
async function run(bits, cork){
    const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 30, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x610000, closedBelow: FRAME,
        stack: /** @type {any} */ ([0x600000, 0x610000]), pageFile: testPageFile(),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
            clock: 'virtual', ...cork } });
    for (const [from, to] of [[CODE, CODE + 2 * FRAME], [0x600000, 0x610000], ...PIECES])
    {
        assert.ok(h.back(from, to));
    }
    h.writePhysical(END, Uint8Array.of(0xf4));
    /** @type {string | null} */
    let faulted = null;
    h.onFault((/** @type {any} */ fault)=>{
        faulted = `${fault.vector} at ${fault.eip.toString(16)} for ${fault.address?.toString(16)}`;
        h.writeReg32('eip', END);
        return true;
    });
    const next = random(0x5a5e + bits);
    const set = (/** @type {string} */ name, /** @type {number} */ value)=>(bits === 64
        ? h.writeReg64(/** @type {any} */ (name), BigInt.asUintN(64, BigInt(value)))
        : h.writeReg32(/** @type {any} */ (name), value | 0));
    const names = bits === 64 ? ['rax', 'rcx', 'rdx', 'rbx', 'rsi', 'rdi', 'r11', 'r14', 'r15']
        : ['eax', 'ecx', 'edx', 'ebx', 'esi', 'edi'];
    const ends = [];
    for (let k = 0; k < PROGRAMS; k++)
    {
        const at = CODE + k * 0x100;
        const { places, disps } = THEMES[k % THEMES.length];
        // One in four begins with a block that points ebx at the stack and stores there; its rest
        // is then entered from outside too, with ebx another pointer.
        // lea ebx, [esp + 16]; mov [esp + 16], eax; test eax, eax; jz +0
        const wide = bits === 64 ? [0x48] : [];
        const inside = next(4) === 0 ? [...wide, 0x8d, 0x5c, 0x24, 16,
            ...wide, 0x89, 0x44, 0x24, 16, 0x85, 0xc0, 0x74, 0] : [];
        const code = [...inside, ...programOf(next, bits, disps)];
        h.writePhysical(at, Uint8Array.from(code));
        const place = ()=>places[next(places.length)];
        const starts = names.map(name=>(/[ac]x|dx/.test(name) ? next(16) * 4 : place()));
        // Run anew a few times, so that the last is its region's.
        for (let turn = 0; turn < (inside.length > 0 ? 4 : 3); turn++)
        {
            for (const [from, to] of PIECES)
            {
                h.writePhysical(from, FILL.subarray(turn, turn + to - from));
            }
            names.forEach((name, i)=>set(name, starts[i]));
            set(bits === 64 ? 'rsp' : 'esp', 0x608000);
            h.writeReg32('eip', turn === 3 ? at + inside.length : at);
            faulted = null;
            h.runSlice(1000);
            assert.ok(h.halted(), `program ${k} ended`);
            h.cork().noteHot(at, 0);
            await h.cork().translatePending();
        }
        const sums = createHash('sha256');
        PIECES.forEach(([from, to])=>sums.update(h.readPhysical(from, to - from)));
        ends.push(`${Buffer.from(code).toString('hex')}: ${faulted ?? 'halt'} ${names.map(name=>(
            bits === 64 ? h.readReg64(/** @type {any} */ (name)).toString(16)
                : (h.readReg32(/** @type {any} */ (name)) >>> 0).toString(16))).join(' ')} ${
            sums.digest('hex').slice(0, 16)}`);
    }
    const { retired } = h.corkDiagnostics();
    memory.close();
    return { ends, retired };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: accesses off one sum of registers leave what they leave interpreted,`
        + ' wherever the pointers lie', { timeout: 300_000 }, async()=>{
        const interpreted = await run(bits, { translate: false });
        const table = await run(bits, { flatSpace: false });
        const flat = await run(bits, {});
        assert.deepEqual(table.ends, interpreted.ends, 'by the frame table');
        assert.deepEqual(flat.ends, interpreted.ends, 'flat');
        const faults = flat.ends.filter(end=>!end.includes(': halt')).length;
        assert.ok(faults > PROGRAMS / 10 && faults < PROGRAMS * 0.8, `${faults} faulted`);
        assert.ok(flat.retired > PROGRAMS * 4, `${flat.retired} translated`);
    });
}
