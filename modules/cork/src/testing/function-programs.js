/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * function-programs - seeded programs of functions as a compiler lays them out, the same
 * bytes at either width: loops, branches over code, calls in and out of loops, jumps into the
 * middle of another function, values left on the x87 stack over a call, and, at 32 bits,
 * functions only a table of the data names.
 * Beside each its image's map (`code-map.js`), and that map spoiled.
 */

import { codeMapSteps, packCodeMap } from '../runtime/code-map-made.js';
import { finish, imageFile, little, readerOf } from './images.js';
import { random } from './sequences.js';

/** Where the code and the data lie in the image. */
export const CODE = 0x1000, DATA = 0x8000;
const FUNCTIONS = 9;
/** The most instructions a function's call may take, so a program ends soon. */
const COST_MOST = 2500;

/** @typedef {number | { label: string } | { to: string, op: number[] }} Part */

/**
 * @param {number} seed @param {32 | 64} bits @param {number} base  the image's
 * @param {number[]} end  what main ends with; [] to fall off the code's end
 */
export function functionProgram(seed, bits, base, end){
    const drawn = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(drawn() * n);
    /** @type {{ parts: Part[], cost: number, middles: string[] }[]} */
    const made = [];
    /** @type {string[]} */
    const byTable = [];
    const plain = ()=>[[0x05, ...little(pick(1 << 16))], [0x31, 0xc2], [0x01, 0xc3],
        [0x69, 0xc0, ...little(3 + 2 * pick(50))], [0x35, ...little(pick(1 << 16))]][pick(5)];
    // From the last on: each calls those after it alone.
    for (let f = FUNCTIONS - 1; f >= 0; f--)
    {
        const name = `f${f}`;
        /** @type {Part[]} */
        const parts = [{ label: name }];
        /** @type {string[]} */
        const middles = [];
        let cost = 2, labels = 0;
        const more = ()=>{
            for (let k = 1 + pick(3); k > 0; k--)
            {
                parts.push(...plain());
                cost++;
            }
        };
        /** @param {number} times */
        const call = times=>{
            const g = f + 1 + pick(FUNCTIONS - f - 1);
            const callee = made[g];
            if (callee === undefined || cost + times * callee.cost > COST_MOST)
            {
                return;
            }
            cost += times * callee.cost;
            if (bits === 32 && g % 3 === 2)
            {
                // call [table + g * 4]
                byTable.push(`f${g}`);
                parts.push(0xff, 0x15, ...little(base + DATA + g * 4));
                return;
            }
            parts.push({ op: [0xe8], to: `f${g}` });
        };
        for (let k = 2 + pick(5); k > 0; k--)
        {
            const label = `${name}.${labels++}`;
            const kind = pick(8) - 2;
            if (kind <= 0)
            {
                // test al, imm8; jz past some code, or jnz past some that seldom runs: a
                // region is formed without it, and it by itself once it has run.
                parts.push(0xa8, ...pick(2) === 0 ? [1 << pick(8), { op: [0x0f, 0x84], to: label }]
                    : [0x1f << pick(4) & 0xff, { op: [0x0f, 0x85], to: label }]);
                more();
                parts.push({ label });
                middles.push(label);
            }
            else if (kind < 3)
            {
                // push ecx; mov ecx, n; L: code, a call in some; dec ecx; jnz L; pop ecx
                const times = 2 + pick(5);
                const before = cost;
                parts.push(0x51, 0xb9, ...little(times), { label });
                more();
                pick(2) === 0 && call(times);
                more();
                parts.push(0xff, 0xc9, { op: [0x0f, 0x85], to: label }, 0x59);
                cost += times * (cost - before);
            }
            else if (kind === 3)
            {
                // fld1; the call; fstp st: what it calls runs over a value of this one's
                parts.push(0xd9, 0xe8);
                call(1);
                parts.push(0xdd, 0xd8);
            }
            else if (kind === 4)
            {
                // push ecx; fld1; fld1; faddp; fistp dword [esp]; pop eax
                parts.push(0x51, 0xd9, 0xe8, 0xd9, 0xe8, 0xde, 0xc1, 0xdb, 0x1c, 0x24, 0x58);
                cost += 7;
            }
            else
            {
                more();
                call(1);
            }
        }
        more();
        const other = made[f + 1 + pick(FUNCTIONS - f - 1)];
        if (other !== undefined && other.middles.length > 0 && pick(3) === 0
            && cost + other.cost < COST_MOST)
        {
            parts.push({ op: [0xe9], to: other.middles[pick(other.middles.length)] });
            cost += other.cost;
        }
        else
        {
            parts.push(0xc3);
        }
        made[f] = { parts, cost, middles };
    }
    // main: mov ecx, 60; L: push ecx; call each of some; pop ecx; dec ecx; jnz L; end
    /** @type {Part[]} */
    const main = [0xb9, ...little(60), { label: 'main' }, 0x51];
    for (let f = 0; f < 4; f++)
    {
        main.push({ op: [0xe8], to: `f${f}` });
    }
    main.push(0x59, 0xff, 0xc9, { op: [0x0f, 0x85], to: 'main' });
    end.length > 0 ? main.push(...end) : main.push({ op: [0xe9], to: 'end' });
    const order = made.map((_, f)=>f).sort(()=>drawn() - 0.5);
    const all = [...main, ...order.flatMap(f=>[...made[f].parts,
        ...new Array(pick(8)).fill(0xcc)]), { label: 'end' }];
    /** @type {Map<string, number>} */
    const places = new Map();
    const lengthOf = (/** @type {Part} */ part)=>(typeof part === 'number' ? 1
        : 'to' in part ? part.op.length + 4 : 0);
    let at = 0;
    for (const part of all)
    {
        typeof part === 'object' && 'label' in part && places.set(part.label, at);
        at += lengthOf(/** @type {Part} */ (part));
    }
    /** @type {number[]} */
    const code = [];
    for (const part of /** @type {Part[]} */ (all))
    {
        if (typeof part === 'number')
        {
            code.push(part);
        }
        else if ('to' in part)
        {
            const next = code.length + part.op.length + 4;
            code.push(...part.op, ...little(/** @type {number} */ (places.get(part.to)) - next
                + 2 ** 32));
        }
    }
    const data = made.flatMap((_, f)=>little(byTable.includes(`f${f}`)
        ? base + CODE + /** @type {number} */ (places.get(`f${f}`)) : 0));
    const file = imageFile({ bits, base, entry: CODE, sections: [
        { at: CODE, bytes: code, code: true }, { at: DATA, bytes: data }] });
    return { code, data, map: /** @type {Uint8Array} */ (finish(codeMapSteps(readerOf(file)))),
        /** Where each function starts, and the labels inside it, by offset in the code. */
        places };
}

/**
 * A map of the same code that is wrong: blocks missing and others where none are, functions
 * begun in the middle of one and across several, loops at random.
 *
 * @param {number} seed @param {number} length  the code's
 */
export function spoiledMap(seed, length){
    const drawn = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(drawn() * n);
    /** @type {number[]} */
    const blocks = [];
    for (let at = pick(4); at < length; at += 1 + pick(4))
    {
        blocks.push(CODE + at);
    }
    // A start, one known by data alone, a loop's: any of them together (`scan.js`).
    const marks = blocks.map(()=>4 | (pick(40) === 0 ? 8 : 0) | (pick(80) === 0 ? 8 | 128 : 0)
        | (pick(4) === 0 ? 32 : 0));
    return packCodeMap({ blocks: Int32Array.from(blocks), marks: Uint8Array.from(marks) });
}
