/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The gate of a region formed without its instruction records (`records: false`), as an
// executor forms one: forming decides everything as with them, what the runtime asks of it
// answers the same at every x87 entry top, its blocks' records decoded again (`recorded`)
// are the records, and formed again for the emitter (`withRecords`) it is that region.
// Over the micro workloads' images and seeded programs, 32- and 64-bit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { MODE_64 } from '../decode/decoder.js';
import { FTOL2, fingerprint } from '../helpers.js';
import { formRegion, instructionMarks, instructionStarts, keptRecords, recorded,
    withRecords } from '../region.js';
import { CODE, POOL, bodyOf, preambleOf, programBytes, random } from '../testing/sequences.js';
import { nested, pool } from '../testing/long-machine.js';
import { callsOf, codeSpansOf, crtOf, emptiesOf, spansOf, summaryOf, throughStack,
    usesX87 } from './summary.js';
import { flatSpans } from './spans.js';
import { isX87 } from '../emit/x87.js';
import { stopsOf } from './translated-once.js';

const IMAGE_BASE = 0x401000;
const REGIONS = 40;

/** @typedef {import('../region.js').Region} Region */
/** @typedef {{ name: string, read: (address: number) => number, entries: number[],
 *     form: Parameters<typeof formRegion>[2] }} Body */

/** Code held elsewhere at every third address, for `stopsOf`. @param {number} address */
const holderAt = address=>(address % 3 === 0 ? flatSpans([[0, 2 ** 32]]) : null);

/** @param {Region} region @param {number} top */
const answers = (region, top)=>({
    stops: stopsOf(region, top, holderAt),
    x87: usesX87(region),
    stack: throughStack(region),
    calls: callsOf(region, top),
    spans: spansOf(region),
    code: codeSpansOf(region),
    empties: [...emptiesOf(region)],
    crt: crtOf(region),
    summary: summaryOf(region, top),
});

/**
 * What an instruction is, as this test reads it off its record: x87, through esp alone, a
 * call, MMX (`MARK_X87`, `MARK_STACK`, `MARK_CALL`, `MARK_MMX`).
 * @param {import('../decode/decoder.js').Instruction} one
 */
const markOf = one=>(isX87(one) ? 1 : 0) | (one.op.startsWith('push') || one.op === 'call'
    || one.op === 'enter' || one.operands.some(operand=>operand.kind === 'mem'
        && operand.base === 4 && (operand.index ?? -1) < 0) ? 2 : 0) | (one.op === 'call' ? 4 : 0)
    | (one.op === 'emms' || one.operands.some(operand=>operand.kind === 'mm') ? 8 : 0);

/**
 * Everything forming decides but the records: of a region with them, what each instruction is
 * read off its record here; of one without, as its blocks say.
 * @param {Region} region
 */
const decided = region=>{
    const rest = { ...region };
    delete rest.mode;
    return { ...rest, blocks: region.blocks.map(block=>({ start: block.start, end: block.end,
        exit: block.exit, starts: instructionStarts(block),
        marks: block.starts === undefined ? block.instructions.map(markOf)
            : instructionMarks(block),
        kept: keptRecords(block).filter(one=>one.helper !== undefined) })) };
};

/**
 * The regions of an image, found as its code reaches them: breadth first from its entry
 * over every block's exits (`emit-digest.mjs`).
 * @param {number} bits @returns {Body[]}
 */
function images(bits){
    const folder = new URL(bits === 64 ? '../../bench/micro/images64/'
        : '../../bench/micro/images/', import.meta.url);
    return readdirSync(folder).filter(name=>name.endsWith('.bin')).sort().map(name=>{
        const image = readFileSync(new URL(name, folder));
        const end = IMAGE_BASE + image.length;
        /** @param {number} address */
        const read = address=>(address >= IMAGE_BASE && address < end
            ? image[address - IMAGE_BASE] : 0xf4);
        const form = { ...bits === 64 ? { mode: MODE_64 } : {},
            translatable: (/** @type {number} */ address)=>address >= IMAGE_BASE && address < end };
        const queue = [IMAGE_BASE];
        const seen = new Set(queue);
        const entries = [];
        while (queue.length > 0 && entries.length < REGIONS)
        {
            const entry = /** @type {number} */ (queue.shift());
            entries.push(entry);
            for (const block of formRegion(read, entry, form).blocks)
            {
                for (const target of block.exit.targets)
                {
                    if (target >= IMAGE_BASE && target < end && !seen.has(target))
                    {
                        seen.add(target);
                        queue.push(target);
                    }
                }
            }
        }
        return { name, read, entries, form };
    });
}

/** @param {Uint8Array} code @param {number} at @param {string} name
 * @param {Parameters<typeof formRegion>[2]} form @returns {Body} */
const program = (code, at, name, form)=>({ name, entries: [at], form,
    read: address=>code[address - at] ?? 0xf4 });

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24];

/**
 * Calls forming makes records of its own for (`kept`): runtime helpers by their bytes, one
 * x87, one the C runtime's through an import slot, and a call through an import thunk, in a
 * loop whose head splits the block they are in.
 * @returns {Body}
 */
function helped(){
    const [at, ftol, set, other, slot, thunk, other2] = [0x8000, 0x9800, 0x9900, 0x9a00,
        0xa9c0, 0xa900, 0xa9c4];
    /** @type {[number, number[]][]} */
    const fillers = [[ftol, [0x90, 0x90, 0x90, 0x90, 0xc3]],
        [set, [0x40, 0x48, 0x90, 0x90, 0xc3]], [other, [0x41, 0x49, 0x90, 0x90, 0xc3]]];
    /** @type {Map<number, number>} */
    const bytes = new Map();
    /** @param {number} where @param {number[]} values */
    const put = (where, values)=>values.forEach((value, i)=>bytes.set(where + i, value));
    /** @param {number} from @param {number} to  a rel32 from the end of a 5-byte call */
    const rel = (from, to)=>u32(to - (from + 5));
    const code = [0xd9, 0xe8];                                       // fld1
    code.push(0xe8, ...rel(at + code.length, ftol));                  // call _ftol2
    code.push(0xb9, ...u32(3));                                      // mov ecx, 3
    const loop = at + code.length;
    code.push(0xe8, ...rel(at + code.length, set));                   // L: call memset
    code.push(0xe8, ...rel(at + code.length, thunk));                 // call thunk
    code.push(0x49, 0x0f, 0x85, ...u32(loop - (at + code.length + 7)));  // dec ecx; jnz L
    code.push(0xff, 0x15, ...u32(slot), 0xc3);                       // call [slot]; ret
    put(at, code);
    fillers.forEach(([where, filler])=>put(where, filler));
    put(slot, u32(set));
    put(other2, u32(other));
    put(thunk, [0xff, 0x25, ...u32(other2)]);
    /** @param {number} where @param {number[]} filler @param {object} more */
    const helper = (where, filler, more)=>({ name: `helper at ${where}`, length: filler.length,
        hash: fingerprint(address=>filler[address - where] ?? 0, where, filler.length), ...more });
    const helpers = [helper(ftol, fillers[0][1], { body: FTOL2.body }),
        helper(set, fillers[1][1], { does: /** @type {any} */ ('memset') })];
    return { name: 'helpers', entries: [at, loop], form: { helpers },
        read: address=>bytes.get(address) ?? 0 };
}

/**
 * x87 code with a block of MMX alone between two of x87: the MMX puts the top at zero, which
 * the call after it is made at.
 * @returns {Body}
 */
function mmx(){
    // fld1; jmp; emms; jmp; fld1; call F; ret; F: ret
    const code = [0xd9, 0xe8, 0xeb, 0x00, 0x0f, 0x77, 0xeb, 0x00, 0xd9, 0xe8,
        0xe8, ...u32(1), 0xc3, 0xc3];
    return program(Uint8Array.from(code), CODE, 'mmx', {});
}

/** @param {Body[]} bodies */
function judge(bodies){
    let regions = 0;
    let x87 = 0;
    let kept = 0;
    let tables = 0;
    for (const { name, read, entries, form } of bodies)
    {
        for (const entry of entries)
        {
            const where = `${name} at 0x${entry.toString(16)}`;
            const full = formRegion(read, entry, form);
            const lean = formRegion(read, entry, { ...form, records: false });
            assert.deepEqual(decided(lean), decided(full), `${where}: formed otherwise`);
            assert.throws(()=>lean.blocks[0]?.instructions ?? assert.fail('no block'),
                /without its instructions/);
            assert.deepEqual(recorded(lean).blocks.map(block=>block.instructions),
                full.blocks.map(block=>block.instructions), `${where}: decoded again otherwise`);
            // A summary is made once a region: each top's from a region of its own.
            const tops = usesX87(full) ? [0, 1, 3, 5, 7] : [0];
            for (const top of tops)
            {
                assert.deepEqual(answers(formRegion(read, entry, { ...form, records: false }), top),
                    answers(formRegion(read, entry, form), top),
                    `${where}, top ${top}: answers otherwise`);
            }
            const given = { ...form, translatable: undefined };
            assert.deepEqual(withRecords(lean, given), full, `${where}: formed again otherwise`);
            regions++;
            x87 += tops.length > 1 ? 1 : 0;
            kept += full.blocks.some(block=>keptRecords(block).some(one=>one.helper)) ? 1 : 0;
            tables += full.tables?.length ? 1 : 0;
        }
    }
    return { regions, x87, kept, tables };
}

test('a region formed without records is formed and answers as with them: 32-bit',
    ()=>{
        const next = random(0x1ea4);
        const sequences = Array.from({ length: 200 }, (_, i)=>program(
            programBytes([...preambleOf(next), ...bodyOf(next, { pool: POOL })]), CODE,
            `sequence ${i}`, {}));
        const found = judge([helped(), mmx(), ...images(32), ...sequences]);
        console.log(found);
        // Not hollow: x87 regions, switch tables, calls formed as helpers, and many others.
        assert.ok(found.regions > 700 && found.x87 > 100 && found.tables > 0 && found.kept > 0,
            JSON.stringify(found));
    });

test('a region formed without records is formed and answers as with them: 64-bit',
    ()=>{
        const instructions = pool();
        const programs = Array.from({ length: 150 }, (_, i)=>{
            const { code } = nested(instructions, 0x2005 + i);
            return program(Buffer.from(code, 'hex'), 0x10000, `nested ${i}`, { mode: MODE_64 });
        });
        const found = judge([...images(64), ...programs]);
        console.log(found);
        assert.ok(found.regions > 500 && found.tables > 0, JSON.stringify(found));
    });

test('a region whose code was written while it was formed is not formed again as another', ()=>{
    // Forming reads the code a byte at a time and copies what it read once it is done: a
    // store by another thread in between leaves a region whose blocks are not its bytes'.
    const code = Uint8Array.from([0x40, 0x41, 0x42, 0xc3]);
    const region = formRegion(address=>code[address - CODE] ?? 0xf4, CODE, { records: false });
    assert.notEqual(withRecords(region, {}), null);
    region.sources?.[0].bytes.set([0xeb, 0xfe], 1);
    assert.equal(withRecords(region, {}), null);
});
