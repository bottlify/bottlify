/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * CommitChanges, BeginPass, EndPass and their Walk in the guest answer as
 * their JavaScript, input by input, on cork's test machine
 * (`scripts/guest-code/equivalence.mjs`): random commit tables of every kind
 * of entry, with triggers and versions on both sides of the pass's date,
 * stale pairs of an expression's input and its cell's date either way round,
 * constants of every conversion and setters of every arity, the device's
 * setters stand-ins that fold what they are given into a checksum in memory.
 * What the JavaScript does against the host's is `effect.test.js`'s gate. It
 * caught the compiler retargeting a load noted for another expression, whose
 * count and length matched by chance (`retarget`), when the trigger loop's
 * counter was in the frame.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMPILED } from './effect-commit.calls.js';
import * as sources from './effect-commit.js';
import { CALLBACK, DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';

// The i386 over its own layout; the x86-64 over a 64-bit process's, below.
const { same } = equivalence(COMPILED, sources, undefined, {});
const { sameAt64 } = equivalence(COMPILED, sources);

const SELF = DATA;
const BLOCK = DATA + 0x10;
const CLOCK = DATA + 0x80;
const CHECKSUM = DATA + 0x84;
const APPLIED = DATA + 0x88;
const DEVICE = DATA + 0x90;
const STATE_BLOCK = DATA + 0x98;
const VTABLE = DATA + 0xa0;
const BLOCK_VTABLE = DATA + 0xd0;
const VERSIONS = DATA + 0x100;
const PASSES = DATA + 0x140;
const TECHNIQUE = DATA + 0x180;
const TECHNIQUES = DATA + 0x1b0;
const OUT = DATA + 0x1f0;
const WORDS = DATA + 0x200;
const SCRATCH = DATA + 0x300;
const TABLE = DATA + 0x400;
const LAYOUTS = DATA + 0x700;
/** Eight expressions' cells (`CELL`), a program they may share, and its registers. */
const CELLS = DATA + 0x900;
const PROGRAM = DATA + 0xa00;
const REGISTERS = DATA + 0xd00;
/** An object's pointer for each entry, past 4 GiB now and then. */
const OBJECTS = DATA + 0xe00;
const SLOTS = 28;
/** The operations Evaluate runs, each with how many inputs it takes. */
const EVALUATED = [[256, 1], [257, 1], [259, 1], [260, 1], [262, 1], [263, 1], [268, 1],
    [512, 2], [513, 2], [514, 2], [515, 2], [516, 2], [517, 2], [518, 2], [520, 2], [768, 3],
    [1280, 2]];

/**
 * A double at random, the edges among them: zeros of both signs, NaN, the
 * infinities, huge and tiny values.
 *
 * @param {() => number} next
 */
const randomDouble = next=>{
    const pick = next() % 12;
    return pick < 5 ? (next() % 2000 - 1000) / 37
        : [0, -0, NaN, Infinity, -Infinity, 1e30, -1e-30][pick - 5];
};

/**
 * A program at random (`EXPRESSION`): inputs read from the words, then
 * instructions of every operation over registers in range, with the literals
 * and every register at random beforehand.
 *
 * @param {(at: number, value: number) => void} put
 * @param {(at: number, value: number) => void} putDouble
 * @param {() => number} next
 * @param {number} [w]  the process's pointer, every slot of a record as wide
 */
const program = (put, putDouble, next, w = 4)=>{
    const inputs = next() % 3;
    const count = next() % 7;
    [inputs, count, REGISTERS, SLOTS, next() % 5, next() % SLOTS, next() % 6]
        .forEach((value, k)=>put(PROGRAM + w * k, value));
    let at = PROGRAM + 7 * w;
    for (let i = 0; i < inputs; i++, at += 5 * w)
    {
        // A register's components, or a register each for a scalar array.
        const step = next() % 2 === 0 ? 1 : 4;
        const words = 1 + next() % 4;
        [WORDS + 4 * (next() % 60), next() % 3, words,
            next() % (SLOTS - (step === 4 ? 4 * words : 4)), step]
            .forEach((value, k)=>put(at + w * k, value));
    }
    for (let k = 0; k < count; k++, at += 8 * w)
    {
        const [op, arity] = EVALUATED[next() % EVALUATED.length];
        [op, arity, 1 + next() % 4, next() % 3 === 0 ? 1 : 0, next() % (SLOTS - 4),
            next() % (SLOTS - 4), next() % (SLOTS - 4), next() % (SLOTS - 4)]
            .forEach((value, j)=>put(at + w * j, value));
    }
    for (let slot = 0; slot < SLOTS; slot++)
    {
        putDouble(REGISTERS + 8 * slot, randomDouble(next));
    }
};

/** @param {number} value */
const le = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** Folds a word into the checksum: rotated left by seven, then added. */
const fold = [0xc1, 0x05, ...le(CHECKSUM), 0x07, 0x01, 0x05, ...le(CHECKSUM)];
/** EAX = 1 when the second argument's low three bits are all set, else 0: an answer to keep. */
const answerOf = [0x8b, 0x44, 0x24, 0x08, 0x83, 0xe0, 0x07, 0x83, 0xf8, 0x07, 0x0f, 0x94, 0xc0,
    0x0f, 0xb6, 0xc0];
/**
 * The device's setters: at CALLBACK one of three arguments (`this`, a value
 * and one more), at +0x30 one of four, at +0x60 a constant setter of four
 * whose second points at the registers, at +0x90 one of two; each folds what
 * it is given.
 */
/** A routine, padded with int3 to the 0x30 bytes each of SETTERS takes. @param {number[]} code */
const slot = code=>[...code, ...new Array(0x30 - code.length).fill(0xcc)];
const SETTERS = [
    ...slot([0x8b, 0x44, 0x24, 0x08, 0x33, 0x44, 0x24, 0x0c, ...fold, ...answerOf, 0xc2, 0x0c,
        0x00]),
    ...slot([0x8b, 0x44, 0x24, 0x08, 0x33, 0x44, 0x24, 0x0c, 0x33, 0x44, 0x24, 0x10, ...fold,
        ...answerOf, 0xc2, 0x10, 0x00]),
    ...slot([0x8b, 0x54, 0x24, 0x0c, 0x8b, 0x02, 0x03, 0x42, 0x04, 0x33, 0x44, 0x24, 0x08, 0x33,
        0x44, 0x24, 0x10, ...fold, 0x31, 0xc0, 0xc2, 0x10, 0x00]),
    ...slot([0x8b, 0x44, 0x24, 0x08, ...fold, ...answerOf, 0xc2, 0x08, 0x00]),
    // A state block's Capture and Apply: one argument, no answer to keep.
    ...slot([0x8b, 0x44, 0x24, 0x04, ...fold, 0x31, 0xc0, 0xc2, 0x04, 0x00]),
];

/** The same fold in x86-64: mov r10d, CHECKSUM; rol dword [r10], 7; add [r10], eax. */
const fold64 = [0x41, 0xba, ...le(CHECKSUM), 0x41, 0xc1, 0x02, 0x07, 0x41, 0x01, 0x02];
/** EAX = 1 when the second argument's (EDX's) low three bits are all set, else 0. */
const answerOf64 = [0x89, 0xd0, 0x83, 0xe0, 0x07, 0x83, 0xf8, 0x07, 0x0f, 0x94, 0xc0, 0x0f, 0xb6,
    0xc0];
/** The same five as the x64 convention calls them: RCX, RDX, R8 and R9. */
const SETTERS_64 = [
    ...slot([0x89, 0xd0, 0x44, 0x31, 0xc0, ...fold64, ...answerOf64, 0xc3]),
    ...slot([0x89, 0xd0, 0x44, 0x31, 0xc0, 0x44, 0x31, 0xc8, ...fold64, ...answerOf64, 0xc3]),
    ...slot([0x41, 0x8b, 0x00, 0x41, 0x03, 0x40, 0x04, 0x31, 0xd0, 0x44, 0x31, 0xc8, ...fold64,
        0x31, 0xc0, 0xc3]),
    ...slot([0x89, 0xd0, ...fold64, ...answerOf64, 0xc3]),
    ...slot([0x89, 0xc8, ...fold64, 0x31, 0xc0, 0xc3]),
];

/**
 * The setters' JavaScript stand-in, over the case's memory.
 *
 * @param {Uint8Array} memory @param {number} fn @param {number[]} args
 */
const setter = (memory, fn, args)=>{
    const view = new DataView(memory.buffer, memory.byteOffset);
    const at = (/** @type {number} */ address)=>address;
    const registers = args[2];
    const eax = fn === CALLBACK + 0x60
        ? (((view.getUint32(at(registers), true) + view.getUint32(at(registers) + 4, true)) | 0)
            ^ args[1] ^ args[3]) >>> 0
        : fn === CALLBACK + 0xc0 ? args[0] >>> 0
            : fn === CALLBACK + 0x90 ? args[1] >>> 0
                : (args[1] ^ args[2] ^ (fn === CALLBACK + 0x30 ? args[3] : 0)) >>> 0;
    const sum = view.getUint32(at(CHECKSUM), true);
    view.setUint32(at(CHECKSUM), (((sum << 7) | (sum >>> 25)) + eax) >>> 0, true);
    return fn === CALLBACK + 0x60 || fn === CALLBACK + 0xc0 ? 0 : ((args[1] & 7) === 7 ? 1 : 0);
};

/** The host's CommitChanges, as a stand-in: an answer of its own, nothing written. */
const HANDED = { host: ()=>0x8876086c };

/**
 * A commit table at random, with everything it names.
 *
 * @param {() => number} next
 * @param {4 | 8} [w]  The process's pointer: every slot of a record, a vtable's among them.
 */
function layout(next, w = 4){
    const bytes = new Uint8Array(0x1100);
    const view = new DataView(bytes.buffer);
    const put = (/** @type {number} */ at, /** @type {number} */ value)=>
        view.setUint32(at - DATA, value >>> 0, true);
    const putF = (/** @type {number} */ at, /** @type {number} */ value)=>
        view.setFloat32(at - DATA, value, true);
    const putDouble = (/** @type {number} */ at, /** @type {number} */ value)=>
        view.setFloat64(at - DATA, value, true);
    put(SELF + w, next() % 20 === 0 ? 0 : BLOCK);
    put(BLOCK + 3 * w, CLOCK);
    put(BLOCK + 4 * w, next() % 15 === 0 ? 0 : TABLE);
    // The pass begun, the passes (each a table, standing for one, and a number), Walk.
    put(BLOCK + 5 * w, next() % 3 === 0 ? 1 + next() % 3 : 0);
    put(BLOCK + 6 * w, next() % 5 === 0 ? 0 : PASSES);
    put(BLOCK + 7 * w, CALLBACK);
    // Begun or not and with what flags, the technique current, the techniques
    // (each a handle and its record), the state blocks Begin keeps.
    put(BLOCK + 8 * w, next() % 3 === 0 ? 0 : 1);
    put(BLOCK + 9 * w, next() % 8);
    put(BLOCK + 10 * w, next() % 6 === 0 ? 0 : TECHNIQUE);
    put(BLOCK + 11 * w, next() % 6 === 0 ? 0 : TECHNIQUES);
    put(TECHNIQUE, next() % 4 === 0 ? 0 : PASSES);
    for (let k = 0; k < 4; k++)
    {
        put(TECHNIQUE + w + w * k, next() % 3 === 0 ? 0 : STATE_BLOCK);
    }
    put(STATE_BLOCK, BLOCK_VTABLE);
    put(BLOCK_VTABLE + 4 * w, CALLBACK + 0xc0);
    put(BLOCK_VTABLE + 5 * w, CALLBACK + 0xc0);
    const techniques = next() % 4;
    put(TECHNIQUES, techniques);
    for (let i = 0; i < techniques; i++)
    {
        put(TECHNIQUES + w + 2 * w * i, 0x5000 + 16 * i);
        put(TECHNIQUES + 2 * w + 2 * w * i, next() % 5 === 0 ? 0 : TECHNIQUE);
    }
    const passes = next() % 4;
    put(PASSES, passes);
    for (let i = 0; i < passes; i++)
    {
        // BeginPass reads a table's stale pairs: the one table, or none.
        put(PASSES + w + 2 * w * i, next() % 4 === 0 ? 0 : TABLE);
        put(PASSES + 2 * w + 2 * w * i, 1 + next() % 5);
    }
    put(CLOCK, 1000 + next() % 100);
    const applied = 500 + next() % 100;
    put(APPLIED, applied);
    put(DEVICE, VTABLE);
    // Slot 2 the setter of three, 3 of four, 4 the constants', 5 the setter of two.
    put(VTABLE + 2 * w, CALLBACK);
    put(VTABLE + 3 * w, CALLBACK + 0x30);
    put(VTABLE + 4 * w, CALLBACK + 0x60);
    put(VTABLE + 5 * w, CALLBACK + 0x90);
    for (let i = 0; i < 16; i++)
    {
        // Versions before and after the pass's date.
        put(VERSIONS + 4 * i, applied - 50 + next() % 100);
    }
    for (let i = 0; i < 64; i++)
    {
        const pick = next() % 4;
        if (pick === 0)
        {
            putF(WORDS + 4 * i, (next() % 4000 - 2000) / 7);
        }
        else
        {
            put(WORDS + 4 * i, pick === 1 ? next() % 3 : pick === 2 ? next() % 300 - 150 : next());
        }
    }
    const triggers = next() % 3;
    // Stale pairs: an input's version and a cell's date, either side of each other.
    const stale = next() % 4;
    const entries = next() % 8;
    put(TABLE, DEVICE);
    put(TABLE + w, APPLIED);
    put(TABLE + 2 * w, entries);
    put(TABLE + 3 * w, SCRATCH);
    put(TABLE + 4 * w, triggers);
    put(TABLE + 5 * w, stale);
    for (let t = 0; t < triggers; t++)
    {
        put(TABLE + 6 * w + w * t, VERSIONS + 4 * (next() % 16));
    }
    // Each cell's date either side of the versions, and a program, or none:
    // the host's then.
    program(put, putDouble, next, w);
    for (let k = 0; k < 8; k++)
    {
        put(CELLS + 32 * k, next());
        put(CELLS + 32 * k + w, applied - 50 + next() % 100);
        put(CELLS + 32 * k + 2 * w, next() % 2 === 0 ? PROGRAM : 0);
    }
    for (let k = 0; k < stale; k++)
    {
        put(TABLE + (6 + triggers + 2 * k) * w, VERSIONS + 4 * (next() % 16));
        put(TABLE + (7 + triggers + 2 * k) * w, CELLS + 32 * (next() % 8) + w);
    }
    for (let e = 0; e < entries; e++)
    {
        const at = TABLE + (6 + triggers + 2 * stale + 8 * e) * w;
        // An object's pointer is an entry of its own at 64 bits.
        const kind = 1 + next() % (w === 8 ? 10 : 9);
        const constants = kind <= 6;
        const arity = constants ? 0 : 1 + next() % (kind === 10 ? 2 : 3);
        let data = WORDS + 4 * (next() % 64);
        if (kind === 10)
        {
            data = OBJECTS + 8 * e;
            put(data, next());
            put(data + 4, next() % 4);
        }
        if (constants)
        {
            data = LAYOUTS + 0x40 * e;
            const units = next() % 9;
            put(data, units);
            put(data + w, WORDS + 4 * (next() % 32));
            for (let i = 0; i < units; i++)
            {
                put(data + 2 * w + 4 * i, next() % 5 === 0 ? -1 : next() % 16);
            }
        }
        [kind, VERSIONS + 4 * (next() % 16), constants ? 4 : [0, 5, 2, 3][arity], next() % 300,
            next() % 300, data, next() % 4, arity].forEach((value, k)=>put(at + w * k, value));
    }
    return bytes;
}

test('Evaluate in the guest works an expression out as its JavaScript: every operation, edges'
    + ' of every kind, under the program\'s control word or another', ()=>{
    const next = random(31);
    for (let round = 0; round < 3000; round++)
    {
        const bytes = new Uint8Array(0x1100);
        const view = new DataView(bytes.buffer);
        const put = (/** @type {number} */ at, /** @type {number} */ value)=>
            view.setUint32(at - DATA, value >>> 0, true);
        program(put, (at, value)=>view.setFloat64(at - DATA, value, true), next);
        for (let w = 0; w < 64; w++)
        {
            if (next() % 2 === 0)
            {
                view.setFloat32(WORDS - DATA + 4 * w, randomDouble(next), true);
            }
            else
            {
                put(WORDS + 4 * w, next() % 3 === 0 ? next() % 5 : next());
            }
        }
        put(CELLS + 8, PROGRAM);
        put(CLOCK, 1000 + next() % 100);
        same('Evaluate', { stack: [CELLS, CLOCK], memory: [[DATA, bytes]],
            control: [0x27f, 0x07f, 0xc7f][round % 3] }, HANDED);
    }
    assert.ok(true);
});

test('Walk in the guest calls and dates as its JavaScript, every entry or the changed ones', ()=>{
    const next = random(23);
    for (let round = 0; round < 800; round++)
    {
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, layout(next)]]);
        same('Walk', { stack: [BLOCK, TABLE, next() % 2], memory,
            control: [0x27f, 0x07f][round % 2] }, { ...HANDED, callback: SETTERS, call: setter });
    }
    assert.ok(true);
});

test('CommitChanges, BeginPass, EndPass, Begin, End, SetTechnique and GetTechnique in the guest'
    + ' hand over, walk and answer as their'
    + ' JavaScript', ()=>{
    // Walk stands in as the setter of three: what it is given folded, an answer
    // of the table's low bits.
    const next = random(29);
    for (let round = 0; round < 3500; round++)
    {
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, layout(next)]]);
        const index = next() % 6 === 0 ? next() : next() % 4;
        const handle = next() % 5 === 0 ? next() : 0x5000 + 16 * (next() % 4);
        const [name, stack] = /** @type {[string, number[]]} */ ([['CommitChanges', [SELF]],
            ['BeginPass', [SELF, index]], ['EndPass', [SELF]],
            ['Begin', [SELF, next() % 4 === 0 ? 0 : OUT, next() % 8]], ['End', [SELF]],
            ['SetTechnique', [SELF, next() % 9 === 0 ? 0 : handle]],
            ['GetTechnique', [SELF, index]]][round % 7]);
        same(name, { stack, memory }, { ...HANDED, callback: SETTERS, call: setter });
    }
    assert.ok(true);
});

test('at 64 bits the same methods, Walk and Evaluate answer, call and date as their JavaScript:'
    + ' the block a quadword into the interface, every slot of a record as wide, no control word',
()=>{
    const double = { ...HANDED, callback64: SETTERS_64, call: setter };
    const next = random(64);
    /** The calls the x86-64 answered itself, by method. @type {Record<string, number>} */
    const taken = {};
    for (let round = 0; round < 2100; round++)
    {
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, layout(next, 8)]]);
        const index = next() % 6 === 0 ? next() : next() % 4;
        const handle = next() % 5 === 0 ? next() : 0x5000 + 16 * (next() % 4);
        const [name, stack] = /** @type {[string, number[]]} */ ([['CommitChanges', [SELF]],
            ['BeginPass', [SELF, index]], ['EndPass', [SELF]],
            ['Begin', [SELF, next() % 4 === 0 ? 0 : OUT, next() % 8]], ['End', [SELF]],
            ['SetTechnique', [SELF, next() % 9 === 0 ? 0 : handle]],
            ['GetTechnique', [SELF, index]]][round % 7]);
        taken[name] = (taken[name] ?? 0) + (sameAt64(name, { stack, memory }, double).handedOver
            ? 0 : 1);
        if (round % 3 === 0)
        {
            sameAt64('Walk', { stack: [BLOCK, TABLE, next() % 2], memory }, double);
        }
    }
    for (const name of ['CommitChanges', 'BeginPass', 'EndPass', 'Begin', 'End', 'SetTechnique',
        'GetTechnique'])
    {
        assert.ok(taken[name] > 10 && taken[name] < 300, `${name} took ${taken[name]} of 300`);
    }
    for (let round = 0; round < 1500; round++)
    {
        const bytes = new Uint8Array(0x1100);
        const view = new DataView(bytes.buffer);
        const put = (/** @type {number} */ at, /** @type {number} */ value)=>
            view.setUint32(at - DATA, value >>> 0, true);
        program(put, (at, value)=>view.setFloat64(at - DATA, value, true), next, 8);
        for (let w = 0; w < 64; w++)
        {
            if (next() % 2 === 0)
            {
                view.setFloat32(WORDS - DATA + 4 * w, randomDouble(next), true);
            }
            else
            {
                put(WORDS + 4 * w, next() % 3 === 0 ? next() % 5 : next());
            }
        }
        put(CELLS + 16, PROGRAM);
        put(CLOCK, 1000 + next() % 100);
        sameAt64('Evaluate', { stack: [CELLS, CLOCK], memory: [[DATA, bytes]] }, HANDED);
    }
});
