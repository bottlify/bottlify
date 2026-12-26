/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Long mode's instructions by the Rust, one at a time: a region of each form the decoder's tables
 * have, under each prefix that changes it, is the JavaScript's byte for byte, or left by the name
 * of the piece it waits for. Whole programs are `two-emitters.mjs --bits 64`'s.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { HOSTS, layoutsOf } from '../../../tools/lib/two-emitters.mjs';
import { MODE_64 } from './decode/decoder.js';
import { emitFirstBy } from './emit/region.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { rustEmitter } from './emit-rust-told.js';
import { formRegion } from './region.js';
import { emitBatch } from './runtime/emit-built.js';
import { TABLE_FORMS } from './testing/integer-programs.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const MODULE = await loadRustEmitter();
const PAGES = 600;
const memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true });
const CODE_AT = 0x80000;
/** The Rust has no code for a memory64. */
const LAYOUTS = layoutsOf(64).filter(({ name })=>name !== 'memory64');
const OPTIONS = { hash: true, callReturn: true };

before(placeTestWorkspace);

/**
 * How many of the programs the Rust emits, all the same as the JavaScript does; why it leaves the
 * others, and the operations each is of.
 * @param {Iterable<number[]>} programs
 */
function compared(programs){
    const { emitter, told } = rustEmitter(memory, 1024, MODULE);
    /** @type {Map<string, Set<string>>} */
    const left = new Map();
    /** @type {Set<string>} */
    const taken = new Set();
    let same = 0, met = 0;
    for (const code of programs)
    {
        const region = formRegion(address=>code[address - CODE_AT] ?? 0xf4, CODE_AT,
            { mode: MODE_64 });
        // A branch back has its target's block before its own.
        const first = region.blocks.flatMap(({ instructions })=>instructions)
            .find(({ eip })=>eip === CODE_AT);
        if (first === undefined)
        {
            continue;
        }
        const number = met++;
        const { layout, options } = LAYOUTS[number % LAYOUTS.length];
        const emitted = (/** @type {any} */ by)=>{
            emitFirstBy(by);
            const { module, rows } = emitBatch([{ region, entryTop: 0, copies: true }], layout,
                HOSTS[0].features, { ...OPTIONS, looseStacks: number % 2 === 0, ...options });
            emitFirstBy(null);
            return { module: Buffer.from(module), rows: structuredClone(rows) };
        };
        const had = told.taken.regions;
        const got = emitted(emitter);
        if (told.taken.regions === had)
        {
            left.set(emitter.why, (left.get(emitter.why) ?? new Set()).add(first.op));
            continue;
        }
        const wanted = emitted(null);
        const name = Buffer.from(code).toString('hex');
        assert.ok(got.module.equals(wanted.module), `${name}: the module`);
        assert.deepEqual(got.rows, wanted.rows, `${name}: the rows`);
        taken.add(first.op);
        same++;
    }
    return { same, left, taken };
}

/** Nothing, a quadword's, r8 to r15, a word's, both, a byte of the lower registers, ecx. */
const UNDER = [[], [0x48], [0x4d], [0x41], [0x66], [0x66, 0x48], [0x40], [0x67]];
const IMMEDIATES = [[1, 2, 0, 0], [0, 0, 0, 0], [0x85, 0xff, 0xff, 0xff], [33, 0, 0, 0],
    [65, 0, 0, 0]];
const isRex = (/** @type {number} */ byte)=>(byte & 0xf0) === 0x40;

/** Each form between registers: with an immediate or a few, and then rsp's. */
function *everyForm(){
    for (const { prefix = [], bytes, row } of TABLE_FORMS)
    {
        for (const under of UNDER)
        {
            for (const modrm of [0xc1, 0xda, 0xe4])
            {
                for (const immediate of modrm === 0xc1 ? IMMEDIATES : IMMEDIATES.slice(0, 1))
                {
                    yield [...under.filter(byte=>!isRex(byte)), ...prefix, ...under.filter(isRex),
                        ...bytes, modrm | Math.max(row, 0) << 3, ...immediate];
                }
            }
        }
    }
}

/** What waits for accesses, and for the vectors' piece, whose registers are eight still. */
const WAITS = /^long mode: (accesses|x87 and vectors|functions)$|^fault: simd\.rs/;

test('each form of the decoder\'s tables between long mode\'s registers: the same', t=>{
    const { same, left, taken } = compared(everyForm());
    t.diagnostic(`${same} the same; ${[...left].map(([why, ops])=>`${why}: ${ops.size}`).join()}`);
    assert.deepEqual([...left.keys()].filter(why=>!WAITS.test(why)), []);
    // Of the integers none is left where it reaches no memory.
    for (const op of ['mov', 'movzx', 'movsx', 'movsxd', 'add', 'adc', 'sub', 'sbb', 'cmp',
        'and', 'or', 'xor', 'test', 'inc', 'dec', 'neg', 'not', 'shl', 'shr', 'sar', 'rol', 'ror',
        'rcl', 'rcr', 'shld', 'shrd', 'imul', 'mul', 'div', 'idiv', 'xchg', 'xadd', 'cmpxchg',
        'popcnt', 'cwde', 'cdq', 'bsf', 'bsr', 'bswap', 'bt', 'bts', 'btr', 'btc', 'lahf', 'sahf',
        'clc', 'stc', 'cmc', 'cld', 'std', 'rdtsc', 'loop', 'cmove', 'sete'])
    {
        assert.ok(taken.has(op), `${op} was never taken`);
    }
});

test('an address taken, however it is reached and at each size: the same', ()=>{
    // [rax], [rcx * 4 + rax], [r9 * 8 + r8 + 16], [rbp - 8], rip's, an absolute one, [rsp + 256].
    const reached = [[0x03], [0x04, 0x88], [0x44, 0xc8, 16], [0x45, 0xf8], [0x05, 0x10, 0, 0, 0],
        [0x05, 0xf0, 0xff, 0xff, 0xff], [0x04, 0x25, 0, 0x10, 0, 0x80], [0x84, 0x24, 0, 1, 0, 0]];
    const programs = [[], [0x67], [0x66], [0x64], [0x65]].flatMap(under=>[[], [0x48], [0x4f]]
        .flatMap(rex=>reached.map(address=>[...under, ...rex, 0x8d, ...address])));
    const { same, left } = compared(programs);
    assert.deepEqual([same, [...left.keys()]], [programs.length, []]);
});

/** What sets the flags, each way the record keeps them. */
const SETTERS = [[0x01, 0xc8], [0x11, 0xc8], [0x29, 0xc8], [0x19, 0xc8], [0x39, 0xc8], [0x21, 0xc8],
    [0x85, 0xc8], [0xff, 0xc0], [0xff, 0xc8], [0xf7, 0xd8], [0xc1, 0xe0, 3], [0xc1, 0xe8, 3],
    [0xc1, 0xf8, 3], [0xd3, 0xe0], [0xd3, 0xf8], [0xc1, 0xc0, 5], [0xd1, 0xd0], [0xd3, 0xd8],
    [0x0f, 0xa3, 0xc8], [0x0f, 0xba, 0xe0, 9], [0x0f, 0xaf, 0xc1], [0xf7, 0xe1], [0xf7, 0xe9],
    [0x0f, 0xb1, 0xc8], [0x0f, 0xc1, 0xc8], [0x0f, 0xa4, 0xc8, 7], [0x0f, 0xad, 0xc8],
    [0x0f, 0xbc, 0xc1], [0x83, 0xe8, 0x7f], [0x00, 0xc8], [0x38, 0xc8], [0xfe, 0xc0], [0xf6, 0xd8]];

test('each condition after each way the flags are set, at each size: the same', t=>{
    const programs = SETTERS.flatMap(setter=>[[], [0x48], [0x66]].flatMap(size=>
        Array.from({ length: 16 }, (_, cc)=>[
            [0x0f, 0x90 | cc, 0xc3], [0x70 | cc, 0x02, 0xff, 0xc2, 0x90],
            [0x48, 0x0f, 0x40 | cc, 0xd9], [0x0f, 0x40 | cc, 0xd9], [0x9f, 0x70 | cc, 0x01, 0x90],
            [0xff, 0xc1, 0x0f, 0x90 | cc, 0xc3]].map(reader=>[...size, ...setter, ...reader]))
            .flat()));
    const { same, left } = compared(programs);
    t.diagnostic(`${same} the same`);
    assert.deepEqual([same, left.size], [programs.length, 0]);
});
