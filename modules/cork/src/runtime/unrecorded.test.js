/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The gate of a region formed without its instruction records (`records: false`), as an
// executor forms one: forming decides everything as with them, what the runtime asks of it
// answers the same at every x87 entry top, its blocks' records decoded again (`recorded`)
// are the records, and formed again for the emitter (`withRecords`) it is that region. Each
// block's x87 stack transition, folded as it was formed, is what its instructions do from
// every top, and a region a record's summary stands for answers without being formed.
// Over the micro workloads' images and seeded programs, 32- and 64-bit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { MODE_64 } from '../decode/decoder.js';
import { FTOL2 } from '../helpers.js';
import { fingerprint } from '../fingerprint.js';
import { formRegion, hashRegion, instructionCount, keptRecords, markAt, recorded, releaseBlocks,
    startAt, withRecords } from '../region.js';
import { CODE, POOL, bodyOf, preambleOf, programBytes, random } from '../testing/sequences.js';
import { nested, pool } from '../testing/long-machine.js';
import { summaryOf, usesX87 } from './summary.js';
import { regionOfSummary, sourcesOf } from './standing-region.js';
import { hashOfSummary, listsOfBlocks, listsOfWords } from '../testing/summary-lists.js';
import { packRegion, unpackRegion } from './cache.js';
import { NO_FACTS } from './region-facts.js';
import { afterBlock, isX87, stackUse, stackUseRecord } from '../emit/x87-stack.js';
import { step } from '../emit/x87.js';
import { emitBatch } from './emit-built.js';
import { relinkJob } from './relink-job.js';
import { ownLayout } from './layout.js';
import { features } from '../wasm/features.js';
import { stopsOf } from './translated-once.js';
import { resultsOf } from '../testing/batch-results.fixture.js';

const IMAGE_BASE = 0x401000;
const REGIONS = 40;
const FEATURES = features();
const LAYOUT = ownLayout({ ramSize: 8 << 20, hashSlots: 1 << 16 });
const LAYOUT_64 = ownLayout({ ramSize: 8 << 20, hashSlots: 1 << 16, bits: 64 });

/** @typedef {import('../region.js').Region} Region */
/** @typedef {{ name: string, read: (address: number) => number, entries: number[],
 *     form: Parameters<typeof formRegion>[2] }} Body */

/** Code held elsewhere at every third address, for `stopsOf`. @param {number} address */
const holderAt = address=>(address % 3 === 0 ? 0 : NO_FACTS);

/** What publishing asks of a region, of its summary's words; formed, they say what its
 * blocks do.
 * @param {import('./summary.js').SummedRegion} region @param {number} top */
function published(region, top){
    const said = listsOfWords(summaryOf(region, top), top);
    if (region.summary === undefined)
    {
        assert.deepEqual(said, listsOfBlocks(region, top));
    }
    return said;
}

/** @param {Region} region @param {number} top */
const answers = (region, top)=>({ stops: stopsOf(region, top, holderAt, ()=>true),
    ...published(region, top) });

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
        exit: block.exit,
        starts: Array.from({ length: instructionCount(block) }, (_, i)=>startAt(block, i)),
        marks: block.notes === undefined ? block.instructions.map(markOf)
            : Array.from({ length: instructionCount(block) }, (_, i)=>markAt(block, i) & 15),
        kept: keptRecords(block).filter(one=>one.helper !== undefined),
        stack: [block.x87Stack, block.x87Reset, block.x87Reads] })) };
};

/** @param {import('../emit/x87.js').StackState} state */
const pack = state=>state.slot.reduce((packed, local, k)=>packed | local << 3 * k + 3, state.top);

/**
 * The states a block's transition is tried from: every top, with the registers in their own
 * locals and in a seeded permutation.
 * @param {() => number} next
 */
const startsOf = next=>Array.from({ length: 16 }, (_, i)=>{
    const slot = [0, 1, 2, 3, 4, 5, 6, 7];
    for (let k = i >= 8 ? 7 : 0; k > 0; k--)
    {
        const j = Math.floor(next() * (k + 1));
        [slot[k], slot[j]] = [slot[j], slot[k]];
    }
    return { top: i & 7, slot };
});

const LOOKED = stackUseRecord();

/**
 * What a block does to the stack, stepped an instruction at a time from `state` (`step`),
 * and whether its first x87 instruction to read or set a register reads one, as the code
 * after a call was looked at for its float.
 * @param {import('../decode/decoder.js').Instruction[]} instructions
 * @param {import('../emit/x87.js').StackState} state
 */
function stepped(instructions, state){
    /** @type {import('../emit/x87.js').StackState | null} */
    let at = state;
    for (const one of instructions)
    {
        at = at === null ? null : step(one, at);
    }
    let reads = false;
    for (const one of instructions)
    {
        const use = isX87(one) ? stackUse(one, 0, LOOKED) : null;
        if (use !== null && (use.sourceCount > 0 || use.pushes || use.whole !== null
            || use.markCount > 0))
        {
            reads = use.sourceCount > 0;
            break;
        }
    }
    return { after: at === null ? -1 : pack(at), reads };
}

/**
 * Every block's transition against its instructions stepped, from every top: how many
 * blocks do anything to the stack, and how many reset it.
 * @param {Region} region @param {Region} full  the same, with records @param {string} where
 * @param {() => number} next
 */
function transitions(region, full, where, next){
    let moved = 0;
    let reset = 0;
    region.blocks.forEach((block, at)=>{
        const { instructions } = full.blocks[at];
        for (const state of startsOf(next))
        {
            const { after, reads } = stepped(instructions, state);
            assert.equal(afterBlock(block, pack(state)), after, `${where}: the block at`
                + ` 0x${block.start.toString(16)} from ${JSON.stringify(state)}`);
            assert.equal(block.x87Reads, reads, `${where}: the block at`
                + ` 0x${block.start.toString(16)} read first otherwise`);
            moved += state.top === 0 && after !== pack(state) ? 1 : 0;
        }
        reset += block.x87Reset >= 0 ? 1 : 0;
    });
    return { moved, reset };
}

/**
 * A region standing for `full` by its record's summary, by way of a record.
 * @param {Region} full @param {number} top @param {(address: number) => number} read
 * @param {() => Region} form
 */
function standing(full, top, read, form){
    const record = unpackRegion(packRegion({ module: new Uint8Array(3), labels: [], cut: [],
        entryTop: top, instructions: 0,
        shape: { hash: full.hash, summary: summaryOf(full, top) } }));
    return /** @type {Region} */ (regionOfSummary(full.entry, full.hash,
        /** @type {import('./summary.js').RegionSummary} */ (record?.shape?.summary), {
            read, formable: ()=>true, form }));
}

/**
 * A region standing on its record, copied with other blocks, loses nothing the formed one
 * says: its records decoded again and the module emitted from it are the formed region's.
 * @param {Body} body @param {number} entry
 * @returns {boolean}  whether it is emitted in another order than its blocks'
 */
function copied({ name, read, form }, entry){
    const where = `${name} at 0x${entry.toString(16)}`;
    const full = formRegion(read, entry, form);
    const lean = ()=>formRegion(read, entry, { ...form, records: false });
    // Not `refused`, which a record does not keep.
    const fields = (/** @type {Region} */ of)=>[of.entry, of.entries, of.bytes, of.hash,
        of.tables ?? [], of.stops, of.bases, of.mode,
        ...[of.pages, of.reads, of.formable].map(pages=>[...pages ?? []].sort((a, b)=>a - b))];
    const again = recorded(standing(full, 0, read, lean));
    assert.deepEqual(again.blocks.map(block=>block.instructions),
        full.blocks.map(block=>block.instructions), `${where}: decoded otherwise`);
    assert.deepEqual(fields(again), fields(recorded(lean())), `${where}: copied otherwise`);
    assert.deepEqual(sourcesOf(summaryOf(full, 0), (start, end)=>Uint8Array.from(
        { length: end - start }, (_, k)=>read(start + k))), lean().sources,
    `${where}: read otherwise`);
    const module = (/** @type {Region} */ region)=>emitBatch([{ region, entryTop: 0 }],
        form?.mode ? LAYOUT_64 : LAYOUT, FEATURES);
    const made = module(standing(full, 0, read, ()=>full));
    assert.deepEqual(made, module(full), `${where}: emitted otherwise`);
    const [one] = resultsOf(made);
    return one.ok && Array.from(one.region.labels).some((at, i, all)=>
        i > 1 && i % 2 === 0 && at < all[i - 2]);
}

test('a region standing on its record is copied and emitted as the region formed', ()=>{
    let reordered = 0;
    for (const bits of [32, 64])
    {
        for (const body of images(bits))
        {
            for (const entry of body.entries.slice(0, 12))
            {
                reordered += copied(body, entry) ? 1 : 0;
            }
        }
    }
    assert.ok(reordered > 20, `${reordered} emitted in another order`);
});

/**
 * A region a record's summary stands for (`regionOfSummary`): what publishing and a relink
 * ask of it answered as of the region, and nothing of it formed.
 * @param {Region} full @param {number} top @param {(address: number) => number} read
 * @param {string} where
 */
function stored(full, top, read, where){
    const summed = standing(full, top, read, ()=>assert.fail(`${where}: a stored region formed`));
    // Over the words as over the blocks, of these bytes and of others.
    for (const other of [0, 0x55])
    {
        const bytes = (/** @type {number} */ address)=>read(address) ^ other;
        assert.equal(hashOfSummary(summaryOf(full, top), bytes), hashRegion(bytes, full), where);
    }
    const job = (/** @type {Region} */ region)=>relinkJob(region, { entryTop: top }, {});
    const lists = (/** @type {Region} */ of)=>[of.entries, job(of), of.bytes,
        ...[of.pages, of.reads ?? []].map(pages=>[...pages].sort((a, b)=>a - b))];
    assert.deepEqual(lists(summed), lists(full),
        `${where}, top ${top}: stored, answered otherwise`);
    assert.deepEqual(published(summed, top), published(full, top),
        `${where}, top ${top}: stored, answered otherwise`);
}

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

/**
 * x87 code whose blocks move the top, swap registers, reset the stack (`emms`, an MMX
 * instruction, `fninit`) and stop the tracking (`fbld`), and a call whose return address
 * reads the float the callee returned: entered at the call's return too.
 * @returns {Body}
 */
function stacks(){
    const at = CODE;
    // fld1; fld1; fxch st1; fldz; fxch st2; call F
    const code = [0xd9, 0xe8, 0xd9, 0xe8, 0xd9, 0xc9, 0xd9, 0xee, 0xd9, 0xca, 0xe8, ...u32(0x31)];
    const back = at + code.length;
    code.push(0xd8, 0xc1, 0xeb, 0x00);              // fadd st0, st1; jmp
    // fstp st0; emms; fld1; fxch st1; movq mm0, mm1; fld1; fxch st3; jmp
    code.push(0xdd, 0xd8, 0x0f, 0x77, 0xd9, 0xe8, 0xd9, 0xc9, 0x0f, 0x6f, 0xc1, 0xd9, 0xe8,
        0xd9, 0xcb, 0xeb, 0x00);
    // fninit; fldz; fxch st3; faddp; fbld [eax]; fld1; ret
    code.push(0xdb, 0xe3, 0xd9, 0xee, 0xd9, 0xcb, 0xde, 0xc1, 0xdf, 0x20, 0xd9, 0xe8, 0xc3);
    while (code.length < 0x40)
    {
        code.push(0xcc);
    }
    code.push(0xc3);                                // F: ret
    return { ...program(Uint8Array.from(code), at, 'stacks', {}), entries: [at, back] };
}

/**
 * Functions that do nothing: a return alone, by way of a jump, of two, and popping its
 * arguments; and one whose jump goes to code that does something.
 * @returns {Body}
 */
function empties(){
    // 0: jmp 4; 4: jmp 8; 8: ret; 12: ret 8; 16: jmp 20; 20: inc eax; ret
    const code = new Uint8Array(24).fill(0xcc);
    [[0, 0xeb, 2], [4, 0xeb, 2], [8, 0xc3], [12, 0xc2, 8, 0], [16, 0xeb, 2], [20, 0xff, 0xc0, 0xc3]]
        .forEach(([at, ...bytes])=>code.set(bytes, at));
    return { ...program(code, CODE, 'empties', {}),
        entries: [0, 4, 8, 12, 16].map(at=>CODE + at) };
}

/** @param {Body[]} bodies */
function judge(bodies){
    let regions = 0;
    let x87 = 0;
    let kept = 0;
    let tables = 0;
    let moved = 0;
    let reset = 0;
    const next = random(0x5ac);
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
            const made = transitions(lean, full, where, next);
            transitions(full, full, where, next);
            moved += made.moved;
            reset += made.reset;
            // A summary is made once a region: each top's from a region of its own.
            const tops = usesX87(full) ? [0, 1, 3, 5, 7] : [0];
            for (const top of tops)
            {
                assert.deepEqual(answers(formRegion(read, entry, { ...form, records: false }), top),
                    answers(formRegion(read, entry, form), top),
                    `${where}, top ${top}: answers otherwise`);
                stored(formRegion(read, entry, form), top, read, where);
            }
            const given = { ...form, translatable: undefined };
            assert.deepEqual(withRecords(lean, given), full, `${where}: formed again otherwise`);
            releaseBlocks(lean);
            regions++;
            x87 += tops.length > 1 ? 1 : 0;
            kept += full.blocks.some(block=>keptRecords(block).some(one=>one.helper)) ? 1 : 0;
            tables += full.tables?.length ? 1 : 0;
        }
    }
    return { regions, x87, kept, tables, moved, reset };
}

test('a region formed without records is formed and answers as with them: 32-bit',
    ()=>{
        const next = random(0x1ea4);
        const sequences = Array.from({ length: 200 }, (_, i)=>program(
            programBytes([...preambleOf(next), ...bodyOf(next, { pool: POOL })]), CODE,
            `sequence ${i}`, {}));
        const found = judge([helped(), mmx(), stacks(), empties(), ...images(32), ...sequences]);
        console.log(found);
        // Not hollow: x87 regions, blocks that move and reset the stack, switch tables, calls
        // formed as helpers, and many others.
        assert.ok(found.regions > 700 && found.x87 > 100 && found.tables > 0 && found.kept > 0
            && found.moved > 100 && found.reset > 2, JSON.stringify(found));
    });

test('a region formed without records is formed and answers as with them: 64-bit',
    ()=>{
        const instructions = pool();
        const programs = Array.from({ length: 150 }, (_, i)=>{
            const { code } = nested(instructions, 0x2005 + i);
            return program(Buffer.from(code, 'hex'), 0x10000, `nested ${i}`, { mode: MODE_64 });
        });
        const found = judge([...images(64), { ...empties(), form: { mode: MODE_64 } },
            ...programs]);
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
