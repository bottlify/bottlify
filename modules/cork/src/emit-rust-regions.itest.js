/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the Rust emitter inside the JavaScript one: batches as a translator emits them,
 * several regions a module, first compiles and those with copies, under every option set a run
 * uses. With the Rust asked first the batch's module, its rows and its bodies are the same as
 * without it, whichever of the regions it took.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { corpus } from '../../../tools/lib/emit-corpus.mjs';
import { batchesOf, compareRoom } from '../../../tools/lib/two-emitters.mjs';
import { BEFORE } from './emit-rust.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { rustEmitter } from './emit-rust-told.js';
import { copyLoopOf } from './emit/copy-loop.js';
import { planInTables } from './emit/memory.js';
import { emitFirstBy } from './emit/region.js';
import { closeTables, openTables } from './emit/workspace.js';
import { RUNTIME_HELPERS, routineKinds } from './helpers.js';
import { fingerprint } from './fingerprint.js';
import { formRegion } from './region.js';
import { emitBatch } from './runtime/emit-built.js';
import { RUST_MOST } from './runtime/emitters.js';
import { batchOptions, LEAST, memory, SETS } from './testing/emit-rust.fixture.js';
import { LEFT } from '../scripts/build-emit-rust.mjs';
import { MMX_OPS, PLAIN_FORMS, TABLE_FORMS, VECTOR_OPS, integerProgram }
    from './testing/integer-programs.js';
import { calls, copying, longProgram, pairs } from './testing/plan-limits.fixture.js';
import { chainOf } from './testing/single-chains.js';
import { CLASSES, PORT, portProgram, program } from './testing/vector-exits.fixture.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const MODULE = await loadRustEmitter();

/** Regions a batch, as one of a loading program has. */
const BATCH = 4;
const SEEDS = 200;
/** Programs with the x87's instructions among them. */
const X87_SEEDS = 1500;
/** Chains of arithmetic on singles (`testing/single-chains.js`). */
const CHAIN_SEEDS = 1500;
/** Programs with string instructions: enough that each form is met. */
const STRING_SEEDS = 4000;
/** Programs with SSE's: enough that each operation is met. */
const SIMD_SEEDS = 3000;
/** Programs with MMX's. */
const MMX_SEEDS = 2000;
/** Programs with any instruction of the decoder's tables. */
const ANY_SEEDS = 3000;

before(placeTestWorkspace);

/** The regions, formed once: emitting changes nothing of them. */
function regionsOf(){
    const own = Array.from({ length: SEEDS }, (_, seed)=>({
        code: integerProgram(seed + 1, undefined, 0, seed % 2 / 3),
        at: 0x80000, entry: 0x80000 }));
    return [...corpus(32, 40, 40), ...own].map(({ code, at, entry })=>
        formRegion(address=>code[address - at] ?? 0xf4, entry));
}

SETS.forEach((set, which)=>{
    test(`option set ${which}: a batch is the same with the Rust asked first`, ()=>{
        const regions = regionsOf();
        const { layout, features, options, job } = batchOptions(set);
        /** @param {boolean} copies */
        const batches = copies=>{
            const out = [];
            for (let from = 0; from < regions.length; from += BATCH)
            {
                const { module, rows, bodies } = emitBatch(regions.slice(from, from + BATCH)
                    .map(region=>({ region, entryTop: 0, copies, ...job })), layout, features,
                options);
                out.push({ module: Buffer.from(module), rows: structuredClone(rows), bodies });
            }
            return out;
        };
        for (const copies of [false, true])
        {
            emitFirstBy(null);
            const wanted = batches(copies);
            const { emitter, told } = rustEmitter(memory, 1024, MODULE);
            emitFirstBy(emitter);
            const got = batches(copies);
            emitFirstBy(null);
            got.forEach((batch, k)=>{
                assert.ok(batch.module.equals(wanted[k].module), `batch ${k}: the module`);
                assert.deepEqual(batch.rows, wanted[k].rows, `batch ${k}: the rows`);
                assert.deepEqual(batch.bodies, wanted[k].bodies, `batch ${k}: the bodies`);
            });
            const taken = told.taken.regions;
            assert.ok(taken >= LEAST * regions.length, `${taken} of ${regions.length} taken`);
        }
    });
});

/** What a translator's thread gives the Rust at most. */
const THREAD_ROOM = RUST_MOST;
/** Where the guest's code is put, past the emitter. */
const CODE_AT = RUST_MOST + (1 << 20);

/** Ways out few programs have: a write to the host's port, bytes that are no instruction, one
 * that always faults, a `loop`; and a callee of three calls, which each get a copy of it. */
const ENDS = [[0x40, 0xef, 0x40, 0xc3], [0x40, 0x0f, 0x04, 0xc3], [0x40, 0x0f, 0x0b, 0xc3],
    [0x40, 0xe2, 0xfd, 0xc3],
    // call 24; test eax, eax; jnz 0; call 24; call 24; ret; then at 24 a branch over `inc`.
    [0xe8, 19, 0, 0, 0, 0x85, 0xc0, 0x75, 0xf7, 0xe8, 10, 0, 0, 0, 0xe8, 5, 0, 0, 0, 0xc3,
        0xcc, 0xcc, 0xcc, 0xcc, 0x85, 0xc9, 0x74, 1, 0x40, 0x49, 0x75, 0xf8, 0xc3]]
    .map(code=>({ code: Uint8Array.from(code), at: 0x80000, entry: 0x80000 }));

SETS.forEach((set, which)=>{
    test(`option set ${which}: a region formed by the Rust and emitted by it untold is the same`,
        ()=>{
            /** @type {Map<any, { code: Uint8Array, at: number, entry: number }>} */
            const cases = new Map();
            const seeded = Array.from({ length: SEEDS }, (_, seed)=>({
                code: integerProgram(seed + 1, undefined, 0, seed % 2 / 3), at: 0x80000,
                entry: 0x80000 }));
            for (const one of [...corpus(32, 40, 40), ...ENDS, ...seeded])
            {
                cases.set(formRegion(address=>one.code[address - one.at] ?? 0xf4, one.entry), one);
            }
            const { layout, features, options, job } = batchOptions(set);
            const { emitter, told, rust, emitKept } = rustEmitter(memory, 1024, MODULE,
                { room: THREAD_ROOM });
            let copies = false;
            /** By region, whether each of the two took it. @type {boolean[][]} */
            let met = [];
            /** @param {any} first */
            const batches = first=>{
                emitFirstBy(first);
                try
                {
                    const regions = [...cases.keys()];
                    return Array.from({ length: Math.ceil(regions.length / BATCH) }, (_, k)=>{
                        const { module, rows, bodies } = emitBatch(regions.slice(k * BATCH,
                            (k + 1) * BATCH).map(region=>({ region, entryTop: 0, copies, ...job })),
                        layout, features, options);
                        return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
                    });
                }
                finally
                {
                    emitFirstBy(null);
                }
            };
            /** @type {boolean[]} */
            const own = [];
            /** The region kept, as it is told to the JavaScript. */
            const words = ()=>{
                rust.exports.tell_kept();
                return Buffer.from(rust.bytes.slice(4 * rust.formed[2],
                    4 * (rust.formed[2] + rust.formed[3])));
            };
            /** Forms the region again in the Rust and has it emit what it kept. */
            const formedAgain = (/** @type {any} */ context, /** @type {any} */ region,
                /** @type {any} */ under)=>
            {
                const { code, at, entry } = /** @type {any} */ (cases.get(region));
                rust.bytes.set(code, CODE_AT);
                const asked = [0, 0, 128, 8192, 0, 0, 0, 0];
                const from = rust.exports.input(asked.length, 0);
                new Uint32Array(rust.bytes.buffer, 4 * from, asked.length).set(asked);
                assert.equal(rust.exports.form_region(CODE_AT / 4, code.length, at, entry, 0, from,
                    asked.length), 0);
                const said = words();
                const made = emitKept(context, under);
                assert.ok(words().equals(said), 'told the same after it was emitted');
                own.push(typeof made !== 'string');
                return typeof made === 'string' ? null : made;
            };
            for (copies of [false, true])
            {
                const wanted = batches(null);
                own.length = 0;
                const got = batches({ left(){}, ask: formedAgain });
                got.forEach((batch, k)=>{
                    assert.ok(batch.module.equals(wanted[k].module), `batch ${k}: the module`);
                    assert.deepEqual(batch.rows, wanted[k].rows, `batch ${k}: the rows`);
                    assert.deepEqual(batch.bodies, wanted[k].bodies, `batch ${k}: the bodies`);
                });
                met = [[...own], []];
                const ask = (/** @type {any[]} */ ...asked)=>{
                    const made = /** @type {any} */ (emitter).ask(...asked);
                    met[1].push(made !== null);
                    return made;
                };
                batches({ left(){}, ask });
                assert.deepEqual(met[0], met[1], 'the same regions taken as told to it');
            }
            assert.ok(told.taken.regions >= LEAST * cases.size);
        });
});

test('where the Rust runs out of room the region is the JavaScript\'s, and the next is whole', ()=>{
    /** What an emitter with so much room takes and leaves. @type {number[][]} */
    const met = [];
    const batches = [...batchesOf(32, { regions: 6, sequences: 0 })].filter((_, k)=>k % 7 === 0);
    for (const batch of batches)
    {
        const { differences, refused } = compareRoom(emitBatch, (bytes, run)=>{
            const { emitter, told } = rustEmitter(memory, 1024, MODULE, { room: bytes });
            emitFirstBy(emitter);
            try
            {
                run();
            }
            finally
            {
                emitFirstBy(null);
            }
            met.push([told.taken.regions, told.why.get('room') ?? 0]);
            assert.ok(![...told.why.keys()].some(why=>why.startsWith('fault')), [...told.why.keys()]
                .join(', '));
        }, batch, [34, 84, 184, 394].map(kib=>BEFORE + (kib << 10)));
        assert.deepEqual(differences, []);
        assert.equal(refused, 0);
    }
    const sum = (/** @type {number} */ k)=>met.reduce((all, one)=>all + one[k], 0);
    assert.ok(sum(0) > 0 && sum(1) > 0, `${sum(0)} taken, ${sum(1)} out of room`);
});

test('lent more room in the middle of a batch the Rust takes every region, the same', ()=>{
    /** The end of the memory at first: each range lent is past what was seen of it. */
    const LENT_AT = 1 << 20;
    const batches = [...batchesOf(32, { regions: 6, sequences: 0 })].filter((_, k)=>k % 7 === 0);
    let lends = 0, taken = 0;
    for (const { jobs, layout, features, options } of batches)
    {
        const wanted = emitBatch(jobs(), layout, features, options);
        let from = LENT_AT;
        const own = new WebAssembly.Memory({ initial: LENT_AT >> 16, maximum: 1024, shared: true });
        const { emitter, told, rust } = rustEmitter(own, 1024, MODULE, { room: BEFORE + (34 << 10),
            lend(bytes){
                const at = from;
                lends++;
                from += bytes;
                own.grow(Math.max(0, (from - own.buffer.byteLength) / 65536));
                new Uint8Array(own.buffer).fill(0xa5, at, from);
                return at;
            } });
        emitFirstBy(emitter);
        try
        {
            // Again after what was lent went back, and is another's.
            for (let turn = 0; turn < 2; turn++)
            {
                const got = emitBatch(jobs(), layout, features, options);
                assert.ok(Buffer.from(got.module).equals(Buffer.from(wanted.module)));
                assert.deepEqual(got.rows, wanted.rows);
                rust.narrow();
                new Uint8Array(own.buffer).fill(0x5a, LENT_AT, from);
                from = LENT_AT;
            }
        }
        finally
        {
            emitFirstBy(null);
        }
        assert.equal(told.why.get('room'), undefined, 'a region left for want of room');
        taken += told.taken.regions;
    }
    assert.ok(lends > 10 && taken > 100, `${lends} lent, ${taken} taken`);
});

/** Each program the same with the Rust asked first, and every one taken.
 * @param {((floats?: boolean) => { module: Buffer, rows: any, bodies: any })[]} asked
 * @param {{ module: Buffer, rows: any, bodies: any }[]} wanted  the JavaScript's own
 * @param {{ room?: number, mayLeave?: boolean, name?: (at: number) => string }} [options]
 *     mayLeave: for more ways out than it notes; name: what one is called where it differs */
function sameByRust(asked, wanted, { room, mayLeave = false,
    name = seed=>`seed ${seed + 1}` } = {})
{
    const { emitter, told } = rustEmitter(memory, 1024, MODULE, { room });
    emitFirstBy(emitter);
    try
    {
        asked.forEach((emit, seed)=>{
            const { module, rows, bodies } = emit();
            assert.ok(module.equals(wanted[seed].module), `${name(seed)}: the module`);
            assert.deepEqual(rows, wanted[seed].rows, `${name(seed)}: the rows`);
            assert.deepEqual(bodies, wanted[seed].bodies, `${name(seed)}: the bodies`);
        });
    }
    finally
    {
        emitFirstBy(null);
    }
    const left = mayLeave ? told.why.get('ways out') ?? 0 : 0;
    assert.deepEqual([...told.why], left === 0 ? [] : [['ways out', left]]);
    assert.equal(told.taken.regions, asked.length - left);
}

/**
 * Each program is the Rust's under every option set, and the same.
 * @param {number[][]} programs @param {boolean[]} atomics  whether locked instructions are atomics
 * @param {(code: number[])=>import('./region.js').Region} [form]
 */
function takenAlike(programs, atomics, form = code=>
    formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000))
{
    const regions = programs.map(form);
    for (const atomic of atomics)
    {
        SETS.forEach((set, which)=>{
            const { layout, features, options, job } = batchOptions({ ...set, atomic });
            const emit = ()=>regions.map(region=>Buffer.from(emitBatch(
                [{ region, entryTop: 0, copies: false, ...job }], layout, features,
                options).module));
            emitFirstBy(null);
            const wanted = emit();
            const { emitter, told } = rustEmitter(memory, 1024, MODULE);
            emitFirstBy(emitter);
            const got = emit();
            emitFirstBy(null);
            const differ = got.findIndex((module, k)=>!module.equals(wanted[k]));
            assert.equal(differ, -1, `set ${which}: ${programs[differ]?.map(byte=>
                byte.toString(16)).join(' ')}`);
            assert.deepEqual([...told.why], [], `set ${which}`);
            assert.equal(told.taken.regions, regions.length);
        });
    }
}

/** Each instruction that may be locked, by its opcode bytes, the modrm's middle field and what
 * follows it, at a byte and at a word or dword. */
const LOCKED = /** @type {{ wide: number[], narrow?: number[], middle: number,
 *     after?: number[] }[]} */ ([
    // add, or, adc, sbb, and, sub, xor with a register and with an immediate.
        ...[0, 1, 2, 3, 4, 5, 6].flatMap(op=>[
            { wide: [op * 8 + 1], narrow: [op * 8], middle: 1 },
            { wide: [0x83], narrow: [0x80], middle: op, after: [0x05] }]),
        { wide: [0xff], narrow: [0xfe], middle: 0 }, { wide: [0xff], narrow: [0xfe], middle: 1 },
        { wide: [0xf7], narrow: [0xf6], middle: 2 }, { wide: [0xf7], narrow: [0xf6], middle: 3 },
        // xchg, xadd and cmpxchg; ah to bh among their bytes.
        ...[0x87, 0x0fc1, 0x0fb1].flatMap(op=>[1, 6].map(middle=>({ middle,
            wide: op > 255 ? [0x0f, op & 255] : [op],
            narrow: op > 255 ? [0x0f, op - 1 & 255] : [op - 1] }))),
        // bts, btr and btc.
        ...[5, 6, 7].flatMap(op=>[{ wide: [0x0f, 0x83 + op * 8], middle: 1 },
            { wide: [0x0f, 0xba], middle: op, after: [0x0d] }]),
        // cmpxchg8b.
        { wide: [0x0f, 0xc7], middle: 1 },
    ]);
/** [ebx], [esp + 8], [ebx + esi * 4 + 0x1234], an address, and fs:[ebx]: the prefix, the modrm
 * without its middle field, and the rest. */
const PLACES = [{ prefix: [], modrm: 0x03, rest: [] },
    { prefix: [], modrm: 0x44, rest: [0x24, 8] },
    { prefix: [], modrm: 0x84, rest: [0xb3, 0x34, 0x12, 0, 0] },
    { prefix: [], modrm: 0x05, rest: [0, 0x20, 0x40, 0] },
    { prefix: [0x64], modrm: 0x03, rest: [] }];
/** Nothing after that reads a flag; all of them, by pushfd; the carry, by adc. */
const READERS = [[0x31, 0xd2], [0x9c], [0x83, 0xd2, 0]];

test('every locked instruction, by width, place and flags read: taken, and the same', ()=>{
    const programs = LOCKED.flatMap(({ wide, narrow, middle, after = [] })=>
        PLACES.flatMap(({ prefix, modrm, rest })=>READERS.flatMap(reader=>
            [[[], wide], [[0x66], wide], ...narrow ? [[[], narrow]] : []].map(([size, opcode])=>
                [0xf0, ...prefix, ...size, ...opcode, modrm | middle << 3, ...rest, ...after,
                    ...reader, 0xc3]))));
    takenAlike(programs, [true, false]);
});

test('every runtime routine a call is made as, called and through an import: the same', ()=>{
    const FUNCTION = 0x90000, SLOT = 0x91000, STUB = 0x92000;
    const dword = (/** @type {number} */ value)=>[0, 8, 16, 24].map(by=>value >>> by & 255);
    const rel = (/** @type {number} */ to, /** @type {number} */ at)=>dword(to - at - 5);
    // A word the runtime set: on a page, across two, and past the memory.
    const words = [0x404010, 0x404ffe, 0x7ffffff0];
    for (const [kind, helper] of routineKinds(RUNTIME_HELPERS.filter(({ bits })=>bits !== 64)))
    {
        if (helper.bits === 64)
        {
            continue;
        }
        for (const word of helper.word === undefined ? [0] : words)
        {
            // The function's own bytes are another's: these stand for it, its word at 2.
            const body = [0x90, 0x90, ...dword(word), ...Buffer.from(kind), 0xc3];
            const { name, does, lead, precise } = helper;
            const known = { name, does, lead, precise, body: helper.body, length: body.length,
                hash: fingerprint(at=>body[at], 0, body.length),
                ...helper.word === undefined ? {} : { word: 2 } };
            const held = new Map();
            for (const [at, bytes] of /** @type {[number, number[]][]} */ ([[FUNCTION, body],
                [SLOT, dword(FUNCTION)], [STUB, [0xff, 0x25, ...dword(SLOT)]]]))
            {
                bytes.forEach((byte, k)=>held.set(at + k, byte));
            }
            // Two on the x87's stack, a push, a byte written, the call, the flags left.
            const first = [0xd9, 0xe8, 0xd9, 0xeb, 0x53, 0xb0, 5];
            const at = 0x80000 + first.length;
            const ways = [[0xe8, ...rel(FUNCTION, at)], [0xff, 0x15, ...dword(SLOT)],
                [0xe8, ...rel(STUB, at)]];
            takenAlike(ways.map(call=>[...first, ...call, 0x01, 0xc8, 0x8b, 0x4c, 0x24, 4,
                0x5b, 0xc3]), [true], code=>{
                const region = formRegion(address=>code[address - 0x80000]
                    ?? held.get(address) ?? 0xf4, 0x80000, { helpers: [known] });
                assert.ok(region.blocks.some(({ instructions })=>instructions.some(one=>
                    one.helper?.name === name)) || does === undefined, `${kind}: not formed`);
                return region;
            });
        }
    }
});

test('the flags and all registers pushed and popped, and the flags written alone: the same', ()=>{
    // pushfd, popfd, pushad, popad, lahf, sahf, clc, stc and cmc.
    const each = [0x9c, 0x9d, 0x60, 0x61, 0x9f, 0x9e, 0xf8, 0xf9, 0xf5];
    // Before: nothing, a compare, a byte written apart from its register, the stack moved.
    const befores = [[], [0x39, 0xd8], [0xb0, 5], [0x53, 0x51], [0x83, 0xec, 8]];
    // After, besides what reads the flags: an access by esp, and a push.
    const afters = [[0x8b, 0x4c, 0x24, 4], [0x53]];
    takenAlike(each.flatMap(op=>[[], [0x66]].flatMap(size=>befores.flatMap(first=>
        READERS.flatMap(reader=>afters.map(after=>
            [...first, ...size, op, ...reader, ...after, 0xc3]))))), [true]);
    // An fnstsw whose answer goes to sahf reads no more than a compare gives.
    takenAlike([[0xd8, 0xd1, 0xdf, 0xe0, 0x9e, 0x77, 1, 0x90, 0xc3]], [true]);
});

test('seeded x87 programs, entered at any top under each precision: every one taken, the same',
    ()=>{
        const sets = SETS.map(batchOptions);
        const precisions = /** @type {const} */ (['mixed', 'wide', 'narrow', 'narrow', undefined]);
        const met = new Set();
        const asked = Array.from({ length: X87_SEEDS }, (_, seed)=>{
            const code = integerProgram(seed + 1, undefined, 0.3 + seed % 7 * 0.1,
                seed % 3 * 0.1);
            const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
            region.blocks.forEach(({ instructions })=>instructions.forEach(({ op })=>
                op[0] === 'f' && met.add(op)));
            const { layout, features, options, job } = sets[seed % sets.length];
            return (floats = seed % 4 > 0)=>{
                const { module, rows, bodies } = emitBatch([{ region, ...job,
                    copies: seed % 2 === 0, entryTop: (seed >> 1) % 8, checked: seed % 3 === 0,
                    precision: precisions[seed % 5], floats }], layout, features, options);
                return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
            };
        });
        emitFirstBy(null);
        const wanted = asked.map(emit=>emit());
        // Else the arithmetic in floats was asked for and never met: it needs a stack in order.
        const inFloats = asked.filter((emit, seed)=>
            !emit(false).module.equals(wanted[seed].module)).length;
        assert.ok(inFloats > X87_SEEDS / 8, `${inFloats} programs compute in floats`);
        sameByRust(asked, wanted);
        assert.ok(met.size >= 86, `${met.size} of the x87's operations met`);
    });

test('seeded chains of singles in floats, on hosts of either NaN: every one taken, the same', ()=>{
    const { layout, features, options, job } = batchOptions(SETS[0]);
    const asked = Array.from({ length: CHAIN_SEEDS }, (_, seed)=>{
        const code = [...chainOf(seed + 1).code, 0xf4];
        const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
        return ()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, entryTop: seed % 8,
                checked: false, precision: 'narrow', floats: true }], layout,
            { ...features, defaultNaNNegative: seed % 2 === 0 }, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        };
    });
    emitFirstBy(null);
    sameByRust(asked, asked.map(emit=>emit()));
});

test('seeded SSE programs, on hosts of either NaN and either kind: every one taken, the same', ()=>{
    // What a processor's own NaN and its loads of a lane decide (`owesLoads` in simd.js).
    const hosts = [{ defaultNaNNegative: true }, { defaultNaNNegative: false },
        { defaultNaNNegative: false, armHost: false },
        { defaultNaNNegative: false, armHost: true }];
    const sets = SETS.map(batchOptions);
    const met = new Set();
    const asked = Array.from({ length: SIMD_SEEDS }, (_, seed)=>{
        const code = integerProgram(seed + 1, undefined, seed % 5 === 0 ? 0.2 : 0,
            seed % 4 === 0 ? 0.2 : 0, 0.3 + seed % 7 * 0.1);
        const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
        region.blocks.forEach(({ instructions })=>instructions.forEach(({ op })=>met.add(op)));
        const { layout, features, options, job } = sets[seed % sets.length];
        return ()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, copies: seed % 2 === 0,
                entryTop: 0, checked: true }], layout, { ...features, simd: true, tailCalls: true,
                ...hosts[seed % hosts.length] }, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        };
    });
    emitFirstBy(null);
    sameByRust(asked, asked.map(emit=>emit()));
    assert.deepEqual(VECTOR_OPS.filter(op=>!met.has(op)), []);
});

test('seeded MMX programs, alone and beside the x87\'s and SSE\'s: every one taken, the same', ()=>{
    const sets = SETS.map(batchOptions);
    const met = new Set();
    let both = 0;
    const asked = Array.from({ length: MMX_SEEDS }, (_, seed)=>{
        // Few beside much x87 code: an `emms` with no MMX register in the region.
        const code = integerProgram(seed + 1, undefined, [0, 0.3, 0.75][seed % 3],
            seed % 4 === 0 ? 0.2 : 0, seed % 5 === 0 ? 0.3 : 0, [0.3, 0.6, 0.06][seed % 3]);
        const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
        const all = region.blocks.flatMap(({ instructions })=>instructions);
        all.forEach(({ op })=>met.add(op));
        both += Number(all.some(({ op })=>/^f/.test(op))
            && all.some(({ operands })=>operands.some(({ kind })=>kind === 'mm')));
        const { layout, features, options, job } = sets[seed % sets.length];
        return ()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, copies: seed % 2 === 0,
                entryTop: (seed >> 1) % 8, checked: seed % 5 < 2, floats: true,
                precision: seed % 2 ? 'narrow' : 'mixed' }], layout, features, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        };
    });
    emitFirstBy(null);
    sameByRust(asked, asked.map(emit=>emit()));
    assert.deepEqual(MMX_OPS.filter(op=>!met.has(op)), []);
    assert.ok(both > MMX_SEEDS / 4, `${both} programs with both of the registers' views`);
});

test('seeded string programs: each form, those done at once and the loops made of them', ()=>{
    const hosts = [{ defaultNaNNegative: true }, { defaultNaNNegative: false, armHost: true }];
    const sets = SETS.map(batchOptions);
    /** What was met, by how many programs. @type {Map<string, number>} */
    const met = new Map();
    const asked = Array.from({ length: STRING_SEEDS }, (_, seed)=>{
        const code = integerProgram(seed + 1, undefined, seed % 5 === 0 ? 0.2 : 0,
            seed % 4 === 0 ? 0.2 : 0, seed % 7 === 0 ? 0.2 : 0, 0, 0.2 + seed % 5 * 0.15);
        const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
        const seen = new Set(region.blocks.flatMap(block=>[
            ...copyLoopOf(block) === null ? [] : ['a copy loop'],
            ...block.instructions.filter(({ op })=>/^(movs|stos|lods|scas|cmps)$/.test(op))
                .map(({ op, size, prefixes: { rep, repne, segment } })=>`${rep ? 'rep ' : repne
                    ? 'repne ' : ''}${op} ${size}${segment === 4 ? ' fs' : ''}`)]));
        seen.forEach(form=>met.set(form, (met.get(form) ?? 0) + 1));
        const { layout, features, options, job } = sets[seed % sets.length];
        return ()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, copies: seed % 2 === 0,
                entryTop: 0, checked: true }], layout, { ...features,
                ...hosts[seed % hosts.length] }, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        };
    });
    emitFirstBy(null);
    sameByRust(asked, asked.map(emit=>emit()));
    const every = ['movs', 'stos', 'lods', 'scas', 'cmps'].flatMap(op=>[1, 2, 4].flatMap(size=>
        ['', 'rep ', 'repne '].map(prefix=>`${prefix}${op} ${size}`)));
    assert.deepEqual([...every, 'a copy loop', 'rep movs 4 fs', 'lods 1 fs', 'rep cmps 1 fs']
        .filter(form=>!met.has(form)), []);
});

test('a way out written before a loop\'s write of a vector register: taken, and the same', ()=>{
    const programs = Object.values(CLASSES).flatMap(of=>[program(of), portProgram(of)]);
    SETS.map(batchOptions).forEach(({ layout, features, options, job })=>{
        const asked = programs.map(pieces=>{
            const read = (/** @type {number} */ address)=>pieces.reduce((byte, { at, code })=>
                code[address - at] ?? byte, 0xf4);
            const region = formRegion(read, pieces[0].at);
            return ()=>{
                const { module, rows, bodies } = emitBatch([{ region, ...job, entryTop: 0,
                    copies: true }], layout, features, { ...options, trapPort: PORT });
                return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
            };
        });
        emitFirstBy(null);
        sameByRust(asked, asked.map(emit=>emit()));
    });
});

test('regions at the limits of a plan and of a stack\'s proofs, and past them: the same', ()=>{
    // Those first may have more ways out than the Rust notes (`EXITS_MOST`), and are then left.
    const programs = [longProgram(1, 4000, 12), longProgram(2, 2500, 6), longProgram(4, 7000, 400),
        pairs(1500), copying(510), copying(550), calls(50), calls(200)];
    const dense = 4;
    const regions = programs.map(code=>
        formRegion(at=>code[at - 0x80000] ?? 0xf4, 0x80000, { maxBlocks: 640 }));
    openTables();
    const planned = regions.map(({ blocks })=>planInTables(blocks, {}) !== null);
    closeTables();
    assert.deepEqual(planned.slice(dense, dense + 2), [true, false]);
    SETS.map(batchOptions).forEach(({ layout, features, options, job })=>{
        const asked = regions.map(region=>()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, entryTop: 0,
                copies: false }], layout, features, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        });
        emitFirstBy(null);
        const wanted = asked.map(emit=>emit());
        sameByRust(asked.slice(0, dense), wanted, { room: 16 << 20, mayLeave: true });
        sameByRust(asked.slice(dense), wanted.slice(dense), { room: 16 << 20 });
    });
});

test('an address taken under a segment prefix is the address alone: the same', ()=>
    takenAlike([[0x64, 0x8d, 0x03, 0xc3], [0x64, 0x8d, 0x44, 0xb3, 0x08, 0xc3],
        [0x64, 0x8d, 0x15, 0, 0x20, 0x40, 0, 0xc3]], [false]));

/** The prefixes a form is tried under: none, each size's, the repeats, segments and the lock. */
const UNDER = [[], [0x66], [0x67], [0xf2], [0xf3], [0x64], [0x65], [0x36], [0x3e], [0xf0]];
/** What no region takes, the interpreters' alone. */
const SYSTEM_STORES = ['sldt', 'str', 'sgdt', 'sidt', 'smsw'];
/** Operations with code but for a form: another port than the host's, a nested frame, a store in
 * a segment of its own, and a processor's name where the code does not know whose it is. */
const IN_PART = ['cpuid', 'enter', 'maskmovdqu', 'maskmovq', 'out'];

test('every operation the decoder knows, in each form and under each prefix: taken, the same, and'
    + ' left before only where neither emitter has code', ()=>{
    const sets = SETS.filter(({ leaveOut })=>leaveOut === undefined).map(batchOptions);
    const forms = [...TABLE_FORMS, ...Array.from({ length: 64 }, (_, k)=>({ op: 'x87', prefix: [],
        bytes: [0xd8 | k >> 3], row: k & 7 }))];
    /** @type {{ op: string, code: number[], short: boolean, emit: () => any }[]} */
    const asked = [];
    // Counted with those skipped, so that a form keeps its set whatever others no region takes.
    let tried = 0;
    for (const { op, prefix, bytes, row } of forms)
    {
        for (const under of UNDER)
        {
            // By [ebx], by a register and a byte past it, and of registers.
            for (const modrm of [0x03, 0x44, 0xc1])
            {
                const code = [...under, ...prefix, ...bytes, modrm | Math.max(row, 0) << 3,
                    1, 2, 0, 0, 0, 0x90, 0x8b, 0x04, 0x24, 0xc3];
                const region = formRegion(address=>code[address - 0x80000] ?? 0xc3, 0x80000);
                const [first] = region.blocks[0].instructions;
                const { layout, features, options, job } = sets[tried++ % sets.length];
                if (first === undefined)
                {
                    continue;
                }
                asked.push({ op: op === 'x87' ? op : first.op, code, short: under[0] === 0x67,
                    emit(){
                        const { module, rows, bodies } = emitBatch([{ region, ...job, copies: true,
                            entryTop: 0, checked: true }], layout, features, options);
                        return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
                    } });
            }
        }
    }
    const met = new Set(asked.map(({ op })=>op));
    assert.deepEqual(TABLE_FORMS.map(({ op })=>op).filter(op=>!met.has(op)
        && !CONDITIONAL.test(op)), SYSTEM_STORES);
    emitFirstBy(null);
    const wanted = asked.map(({ emit })=>emit());
    sameByRust(asked.map(({ emit })=>emit), wanted,
        { name: at=>Buffer.from(asked[at].code).toString('hex') });
    const refused = new Set(asked.filter(({ short }, at)=>!short
        && wanted[at].rows.text?.some((/** @type {string} */ text)=>/no-lowering/.test(text)))
        .map(({ op })=>op));
    assert.deepEqual([...refused].sort(), [...LEFT, ...IN_PART].sort());
});
/** Those the table names without the condition the instruction has. */
const CONDITIONAL = /^(j|set|cmov)$/;

test('seeded programs of any instruction, `loop` and `jecxz` among them: every one taken, the same',
    ()=>{
        const sets = SETS.map(batchOptions);
        const met = new Set();
        const asked = Array.from({ length: ANY_SEEDS }, (_, seed)=>{
            const code = integerProgram(seed + 1, undefined, seed % 3 === 0 ? 0.2 : 0,
                seed % 4 === 0 ? 0.2 : 0, seed % 5 === 0 ? 0.2 : 0, seed % 7 === 0 ? 0.2 : 0, 0,
                0.2 + seed % 4 * 0.2);
            const region = formRegion(address=>code[address - 0x80000] ?? 0xf4, 0x80000);
            region.blocks.forEach(({ instructions, exit })=>{
                met.add(`exit ${exit.kind}`);
                instructions.forEach(({ op })=>met.add(op));
            });
            const { layout, features, options, job } = sets[seed % sets.length];
            return ()=>{
                const { module, rows, bodies } = emitBatch([{ region, ...job,
                    copies: seed % 2 === 0, entryTop: 0, checked: seed % 3 !== 0 }], layout,
                features, options);
                return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
            };
        });
        emitFirstBy(null);
        sameByRust(asked, asked.map(emit=>emit()));
        const every = PLAIN_FORMS.map(({ op })=>op).filter(op=>!CONDITIONAL.test(op)
            && !/^(set|cmov)/.test(op));
        assert.deepEqual([...every, 'loop', 'loope', 'loopne', 'jecxz', 'exit loop', 'exit fault',
            'exit trap', 'exit refused'].filter(form=>!met.has(form)), SYSTEM_STORES);
    });

test('large regions, dense in stores and branches: the most room a worker has does for each', ()=>{
    const regions = [[600, 4], [1200, 6], [2000, 12], [2700, 6], [4000, 12]].map(([count, every])=>{
        const code = longProgram(count + every, count, every);
        return formRegion(at=>code[at - 0x80000] ?? 0xf4, 0x80000);
    });
    SETS.map(batchOptions).forEach(({ layout, features, options, job })=>{
        const asked = regions.map(region=>()=>{
            const { module, rows, bodies } = emitBatch([{ region, ...job, entryTop: 0,
                copies: true }], layout, features, options);
            return { module: Buffer.from(module), rows: structuredClone(rows), bodies };
        });
        emitFirstBy(null);
        sameByRust(asked, asked.map(emit=>emit()), { room: RUST_MOST });
    });
});
