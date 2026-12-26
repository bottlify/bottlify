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
import { random } from './testing/sequences.js';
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

/** What waits: the calls and returns, the vectors' piece, whose registers are eight
 * still. */
const WAITS = /^long mode: (x87 and vectors|functions)$|^fault: simd\.rs/;

test('each form of the decoder\'s tables between long mode\'s registers: the same', t=>{
    const { same, left, taken } = compared(everyForm());
    t.diagnostic(`${same} the same; ${[...left].map(([why, ops])=>`${why}: ${ops.size}`).join()}`);
    assert.deepEqual([...left.keys()].filter(why=>!WAITS.test(why)), []);
    // Of the integers none is left.
    for (const op of ['mov', 'movzx', 'movsx', 'movsxd', 'add', 'adc', 'sub', 'sbb', 'cmp',
        'and', 'or', 'xor', 'test', 'inc', 'dec', 'neg', 'not', 'shl', 'shr', 'sar', 'rol', 'ror',
        'rcl', 'rcr', 'shld', 'shrd', 'imul', 'mul', 'div', 'idiv', 'xchg', 'xadd', 'cmpxchg',
        'popcnt', 'cwde', 'cdq', 'bsf', 'bsr', 'bswap', 'bt', 'bts', 'btr', 'btc', 'lahf', 'sahf',
        'clc', 'stc', 'cmc', 'cld', 'std', 'rdtsc', 'loop', 'cmove', 'sete', 'push',
        'pop', 'pushf', 'popf', 'leave'])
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

/** Instructions of a memory operand: their bytes before it, its row, or 1 for a register's, and the
 * immediate past it. @type {[number[], number, number[]][]} */
const REACHING = [[[0x8b], 1, []], [[0x89], 1, []], [[0x01], 1, []], [[0x03], 1, []],
    [[0x3b], 1, []], [[0x39], 1, []], [[0x88], 1, []], [[0x8a], 1, []], [[0x0f, 0xb6], 1, []],
    [[0x0f, 0xbf], 1, []], [[0x63], 1, []], [[0x0f, 0xaf], 1, []], [[0x87], 1, []],
    [[0x0f, 0x44], 1, []], [[0x0f, 0xb1], 1, []], [[0x0f, 0xc1], 1, []], [[0x85], 1, []],
    [[0x8f], 0, []], [[0xff], 0, []], [[0xff], 6, []], [[0xf7], 3, []], [[0xf7], 4, []],
    [[0xf7], 6, []], [[0xc1], 4, [3]], [[0xd3], 5, []], [[0x80], 7, [5]], [[0x83], 0, [0xfb]],
    [[0xc7], 0, [1, 2, 3, 0x84]], [[0xc6], 0, [9]], [[0x0f, 0x94], 0, []], [[0x0f, 0xba], 5, [9]],
    [[0x0f, 0xbc], 1, []], [[0x0f, 0xa4], 1, [5]], [[0x0f, 0xad], 1, []], [[0x0f, 0xa3], 1, []],
    [[0x0f, 0xab], 1, []]];
/** [rax], by a displacement of either sign, rsp's, an index, `rip`'s, an address the code gives:
 * inside a frame, across the end of one, and past 2 GiB. */
const REACHED = [[0x00], [0x43, 0x10], [0x45, 0xf8], [0x04, 0x24], [0x44, 0x24, 0x18],
    [0x84, 0x24, 0, 0, 2, 0], [0x84, 0xf5, 0x40, 0x23, 1, 0], [0x04, 0x48], [0x05, 0x10, 0, 1, 0],
    [0x04, 0x25, 0x44, 0x33, 0x12, 0], [0x04, 0x25, 0xfe, 0xff, 0x12, 0],
    [0x04, 0x25, 0, 0, 0, 0x80], [0x83, 0, 0, 0, 0x80]];
const STACKED = [[0x50], [0x41, 0x54], [0x54], [0x58], [0x5c], [0x66, 0x50], [0x66, 0x58],
    [0x68, 1, 2, 3, 0x84], [0x6a, 0xff], [0x9c], [0x9d], [0xc9], [0x66, 0xc9],
    [0x50, 0x53, 0x51, 0x56], [0x5e, 0x59, 0x5b, 0x58],
    // Two loads and a store off one register, a prologue, a frame of locals, an index.
    [0x48, 0x8b, 0x03, 0x48, 0x8b, 0x4b, 8, 0x48, 0x89, 0x43, 0x10],
    [0x48, 0x89, 0x5c, 0x24, 8, 0x48, 0x89, 0x6c, 0x24, 0x10, 0x57],
    [0x48, 0x83, 0xec, 0x20, 0x48, 0x89, 0x04, 0x24, 0x48, 0x8b, 0x4c, 0x24, 8],
    [0x48, 0x8b, 0x04, 0xcb, 0x48, 0x89, 0x44, 0xcb, 8]];

test('accesses however they are reached, the stack\'s among them: the same', t=>{
    const programs = [...STACKED];
    for (const [bytes, row, immediate] of REACHING)
    {
        for (const size of [[], [0x48], [0x66], [0x4c], [0x41]])
        {
            for (const [modrm, ...rest] of REACHED)
            {
                programs.push([...size, ...bytes, modrm | row << 3, ...rest, ...immediate]);
            }
            for (const segment of [0x64, 0x65])
            {
                programs.push([segment, ...size, ...bytes, 0x43 | row << 3, 0x10, ...immediate]);
            }
        }
    }
    const { same, left } = compared(programs);
    t.diagnostic(`${same} the same`);
    assert.deepEqual([same, [...left.keys()]], [programs.length, []]);
});

/** The string instructions, each alone, repeated both ways, at each size, by narrower pointers and
 * off a segment: after nothing, with a count the block set, and between accesses it plans. */
function *everyString(){
    for (const op of [0xa4, 0xa5, 0xa6, 0xa7, 0xaa, 0xab, 0xac, 0xad, 0xae, 0xaf])
    {
        for (const repeat of [[], [0xf3], [0xf2]])
        {
            for (const under of [[], [0x48], [0x66], [0x67], [0x64], [0x65]])
            {
                const string = [...under.filter(byte=>!isRex(byte)), ...repeat,
                    ...under.filter(isRex), op];
                yield string;
                yield [0xb9, 18, 0, 0, 0, ...string, 0x74, 1, 0x90];
                yield [0x48, 0x8b, 0x06, ...string, 0x48, 0x89, 0x47, 8];
            }
        }
    }
}

test('the string instructions, however they repeat: the same', ()=>{
    const { same, left, taken } = compared(everyString());
    assert.deepEqual([...left.keys()], []);
    assert.ok(same >= 400, `${same} regions`);
    assert.deepEqual(['movs', 'cmps', 'stos', 'lods', 'scas'].filter(op=>!taken.has(op)), []);
});

/** What a loop's turn is made of: loads and stores off rsi, rdi and an index, the registers moved
 * whole and by their low halves, kept in others, summed, exchanged; strings and the stack. */
const TURNS = [[0x8b, 0x07], [0x48, 0x8b, 0x06], [0x89, 0x07], [0x48, 0x89, 0x06],
    [0x88, 0x04, 0x0f], [0x0f, 0xb6, 0x04, 0x0e], [0x42, 0x89, 0x04, 0x8f],
    [0x48, 0x89, 0x44, 0xcf, 8], [0x41, 0x89, 0x01], [0x41, 0x8b, 0x04, 0x24],
    [0x89, 0x05, 0, 1, 0, 0], [0x01, 0x44, 0x24, 8], [0x48, 0x83, 0xc7, 8], [0x48, 0x83, 0xee, 4],
    [0x48, 0xff, 0xc1], [0xff, 0xc1], [0xff, 0xc9], [0x83, 0xc1, 4], [0x83, 0xe9, 1],
    [0x83, 0xc7, 0xfc], [0x89, 0xc8], [0x89, 0xf9], [0x41, 0x89, 0xc9], [0x89, 0xc9],
    [0x48, 0x8d, 0x4c, 0x0f, 4], [0x8d, 0x4c, 0x8f, 4], [0x48, 0x8d, 0x7f, 0x10], [0x8d, 0x49, 1],
    [0x67, 0x8d, 0x49, 1], [0x4c, 0x8d, 0x0c, 0x4e], [0x4a, 0x8d, 0x0c, 0xc9],
    [0x48, 0x8d, 0x0c, 0x3d, 1, 0, 0, 0], [0x48, 0x63, 0xc9], [0x48, 0x01, 0xc8],
    [0x48, 0x87, 0xfe], [0x48, 0x89, 0xf7], [0xa4], [0x48, 0xa5], [0x48, 0xab], [0xac], [0x50],
    [0x58]];
const TESTS = [[0x48, 0x39, 0xd1], [0x39, 0xd1], [0x48, 0x39, 0xd7], [0x85, 0xc9],
    [0x48, 0x83, 0xf9, 0x40]];
const LOOPS = 1500;

/** Loops of those, and a byte copy by an index as a compiler makes one: up and down, the index kept
 * or not, either register compared. */
function *everyLoop(){
    const next = random(64);
    const oneOf = (/** @type {number[][]} */ list)=>list[Math.floor(next() * list.length)];
    const back = (/** @type {number[]} */ turn)=>[...turn, 0x75, -(turn.length + 2) & 0xff];
    for (let n = 0; n < LOOPS; n++)
    {
        const turn = Array.from({ length: 1 + Math.floor(next() * 6) }, ()=>oneOf(TURNS)).flat();
        yield back([...turn, ...oneOf(TESTS)]);
    }
    for (const kept of [[], [0x48, 0x89, 0xc1], [0x48, 0x89, 0xc3]])
    {
        for (const step of [[0x48, 0x83, 0xc0, 1], [0x48, 0x83, 0xe8, 1], [0x48, 0xff, 0xc0]])
        {
            for (const last of [0xd0, 0xc2, 0xd1, 0xd3])
            {
                for (const [at, ...past] of [[0x0c], [0x4c, 5]])
                {
                    // Once for each layout.
                    yield *LAYOUTS.map(()=>back([0x0f, 0xb6, at, 0x06, ...past, 0x88, at, 0x07,
                        ...past, ...kept, ...step, 0x48, 0x39, last]));
                }
            }
        }
    }
}

test('loops whose accesses are tested for many turns at once: the same', t=>{
    const { same, left } = compared(everyLoop());
    t.diagnostic(`${same} the same`);
    assert.deepEqual([...left.keys()], []);
    assert.ok(same >= LOOPS, `${same} loops`);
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
