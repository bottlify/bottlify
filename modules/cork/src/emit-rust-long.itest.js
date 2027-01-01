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
import { HOSTS, JOB_KINDS, OPTION_SETS, USUAL, layoutsOf } from '../../../tools/lib/two-emitters.mjs';
import { MODE_64, decode } from './decode/decoder.js';
import { emitFirstBy } from './emit/region.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { rustEmitter } from './emit-rust-told.js';
import { RUNTIME_HELPERS } from './helpers.js';
import { fingerprint } from './fingerprint.js';
import { formRegion } from './region.js';
import { emitBatch } from './runtime/emit-built.js';
import { MMX_OPS, TABLE_FORMS, VECTOR_OPS } from './testing/integer-programs.js';
import { random } from './testing/sequences.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const MODULE = await loadRustEmitter();
const PAGES = 600;
const memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true });
const CODE_AT = 0x80000;
const LAYOUTS = layoutsOf(64);
/** What is asked of a region besides, but for a job whose bytes changed. */
const JOBS = JOB_KINDS.filter(job=>job !== null);
const OPTIONS = { hash: true, callReturn: true };
/** A run's, each of which changes something of the usual; none but the last two has no trap port. */
const ASKED = [...OPTION_SETS.filter(set=>!('blockProfile' in set))
    .map(set=>({ ...USUAL, ...set })), OPTIONS, OPTIONS];

before(placeTestWorkspace);

/**
 * How many of the programs the Rust emits, all the same as the JavaScript does; why it leaves the
 * others, and the operations each is of, its first one's or all.
 * @param {Iterable<number[]>} programs
 * @param {{ jobs?: any[], all?: boolean, atomic?: boolean, helpers?: any[], checkReads?: boolean,
 *     held?: Map<number, number> }} [how]  jobs: what is asked besides, by turns; held: the bytes
 *     beside the program
 */
function compared(programs, { jobs = [{ entryTop: 0, copies: true }], all = false, atomic,
    helpers, held, checkReads } = {})
{
    const { emitter, told } = rustEmitter(memory, 1024, MODULE);
    /** @type {Map<string, Set<string>>} */
    const left = new Map();
    /** @type {Set<string>} */
    const taken = new Set();
    let same = 0;
    // What each is emitted under is drawn, so that no layout goes with one stack or host alone.
    const next = random(1);
    const oneOf = (/** @type {readonly any[]} */ list)=>list[Math.floor(next() * list.length)];
    for (const code of programs)
    {
        const region = formRegion(address=>code[address - CODE_AT] ?? held?.get(address)
            ?? 0xf4, CODE_AT, { mode: MODE_64, ...helpers === undefined ? {} : { helpers } });
        // A branch back has its target's block before its own.
        const first = region.blocks.flatMap(({ instructions })=>instructions)
            .find(({ eip })=>eip === CODE_AT);
        if (first === undefined)
        {
            continue;
        }
        const { name: under, layout, options } = oneOf(LAYOUTS);
        const job = oneOf(jobs);
        const { features } = oneOf(HOSTS);
        const asked = oneOf(ASKED);
        const looseStacks = oneOf([true, false]);
        const emitted = (/** @type {any} */ by)=>{
            emitFirstBy(by);
            const { module, rows } = emitBatch([{ region, ...job }], layout, features, {
                ...asked, looseStacks, ...options,
                ...atomic === undefined ? {} : { atomic },
                ...checkReads === undefined ? {} : { checkReads } });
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
        const name = `${Buffer.from(code).toString('hex')}, ${under}, ${JSON.stringify(
            { ...job, ...features, ...asked, looseStacks })}`;
        assert.ok(got.module.equals(wanted.module), `${name}: the module`);
        assert.ok(WebAssembly.validate(got.module), `${name}: valid`);
        assert.deepEqual(got.rows, wanted.rows, `${name}: the rows`);
        (all ? region.blocks.flatMap(({ instructions })=>instructions) : [first])
            .forEach(({ op })=>taken.add(op));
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

/** Each form as the one thing a loop does beside a read off its stack, the ways of memory and the
 * locks among them: how many turns one test of the read answers for follows from which registers
 * each instruction writes, those it does not name too, which the JavaScript's knowledge is held to
 * the processor for (`register-writes.test.js`). */
function *everyFormLooped(){
    for (const { prefix = [], bytes, row } of TABLE_FORMS)
    {
        for (const under of [[], [0x48], [0x4d], [0x66], [0xf0], [0xf0, 0x48], [0xf3], [0xf2]])
        {
            for (const modrm of [0x01, 0xc1, 0xda])
            {
                const one = [...under.filter(byte=>!isRex(byte)), ...prefix, ...under.filter(isRex),
                    ...bytes, modrm | Math.max(row, 0) << 3, 1, 0, 0, 0];
                const decoded = decode(at=>one[at] ?? 0, 0, { bits: 64 });
                if (!('op' in decoded) || decoded.length > one.length)
                {
                    continue;
                }
                // L: the instruction; mov rbx, [rsp+8]; jnz L; ret
                const turn = [...one.slice(0, decoded.length), 0x48, 0x8b, 0x5c, 0x24, 0x08];
                yield [...turn, 0x75, 256 - turn.length - 2, 0xc3];
            }
        }
    }
}

test('a loop of each form beside a read: the same', t=>{
    const { same, taken } = compared(everyFormLooped(), { jobs: [{ entryTop: 0 }], all: true,
        checkReads: true });
    t.diagnostic(`${same} the same, of ${taken.size} operations`);
    // What writes a register it does not name.
    const implicit = ['cmpxchg16b', 'cmpxchg8b', 'cmpxchg', 'xadd', 'mul', 'imul', 'div', 'idiv',
        'cpuid', 'rdtsc', 'xlat', 'lods', 'stos', 'movs', 'scas', 'cmps', 'loop', 'leave', 'cdq',
        'cwde', 'push', 'pop', 'bts', 'lahf', 'pcmpistri'];
    // Two are the interpreter's.
    assert.deepEqual(implicit.filter(op=>!taken.has(op)), ['cpuid', 'xlat']);
});
/** Of the vectors' and MMX's, those with no form between registers, and those left in long mode. */
const REACH_MEMORY = new Set(['movntps', 'movntpd', 'movntdq', 'movntq', 'lddqu', 'ldmxcsr',
    'stmxcsr', 'maskmovq', 'maskmovdqu', 'movntdqa', 'movlpd', 'movhpd']);

test('each form of the decoder\'s tables between long mode\'s registers: the same', t=>{
    const { same, left, taken } = compared(everyForm());
    t.diagnostic(`${same} the same; ${[...left].map(([why, ops])=>`${why}: ${ops.size}`).join()}`);
    assert.deepEqual([...left.keys()], []);
    // Of the integers none is left where it reaches no memory.
    for (const op of ['mov', 'movzx', 'movsx', 'movsxd', 'add', 'adc', 'sub', 'sbb', 'cmp',
        'and', 'or', 'xor', 'test', 'inc', 'dec', 'neg', 'not', 'shl', 'shr', 'sar', 'rol', 'ror',
        'rcl', 'rcr', 'shld', 'shrd', 'imul', 'mul', 'div', 'idiv', 'xchg', 'xadd', 'cmpxchg',
        'popcnt', 'cwde', 'cdq', 'bsf', 'bsr', 'bswap', 'bt', 'bts', 'btr', 'btc', 'lahf', 'sahf',
        'clc', 'stc', 'cmc', 'cld', 'std', 'rdtsc', 'loop', 'cmove', 'sete', 'push',
        'pop', 'pushf', 'popf', 'leave'])
    {
        assert.ok(taken.has(op), `${op} was never taken`);
    }
    // Nor of the vectors and MMX.
    assert.deepEqual([...VECTOR_OPS, ...MMX_OPS].filter(op=>!taken.has(op)
        && !REACH_MEMORY.has(op)), []);
});

/** What works on the low lanes, held apart from their vectors, and what they are compared by. */
const LOW = /^(mov[sa]|mov[dq]|add|sub|mul|div|sqrt|max|min|cvt|u?comis)/;
const VECTORS = TABLE_FORMS.filter(({ op })=>VECTOR_OPS.includes(op));
const LANES = VECTORS.filter(({ op })=>LOW.test(op));
const PACKED = TABLE_FORMS.filter(({ op })=>MMX_OPS.includes(op));

/** The second byte of those that take an immediate. */
const IMMEDIATE = new Set([0x3a, 0x70, 0x71, 0x72, 0x73, 0xc2, 0xc4, 0xc5, 0xc6]);

/** One after another between registers, at random: SSE's, MMX's, the x87's, and branches over the
 * next that read a compare's flags, or an integer's. @param {number} seed */
function vectorProgram(seed){
    const next = random(seed);
    const below = (/** @type {number} */ n)=>Math.floor(next() * n);
    const [x87, mmx] = [seed % 3 === 0 ? 0.4 : 0, seed % 4 === 0 ? 0.4 : 0];
    const code = [];
    for (let left = 2 + below(24); left > 0; left--)
    {
        const kind = next();
        if (kind < x87)
        {
            code.push(0xd8 + below(8), 0xc0 + below(64));
            continue;
        }
        const from = kind < x87 + mmx ? PACKED : below(3) > 0 ? LANES : VECTORS;
        const { prefix = [], bytes, row } = from[below(from.length)];
        const rex = below(3) > 0 ? [0x40 | below(16)] : [];
        code.push(...prefix, ...rex, ...bytes, 0xc0 | (row < 0 ? below(8) : row) << 3 | below(8));
        if (IMMEDIATE.has(bytes[1]))
        {
            code.push(below(256));
        }
        if (below(4) === 0)
        {
            code.push(...[[0x0f, 0x2e, 0xc1], [0x66, 0x41, 0x0f, 0x2f, 0xd0], [0x48, 0x39, 0xc8],
                [0xdb, 0xf1]][below(4)], ...below(2) === 0 ? [0x90] : [], 0x70 | below(16), 1,
            0x90);
        }
    }
    return code;
}

test('seeded programs of vectors, MMX and the x87 between registers: taken, and the same', t=>{
    const { same, left, taken } = compared(Array.from({ length: 3000 },
        (_, seed)=>vectorProgram(seed + 1)), { jobs: JOBS, all: true });
    t.diagnostic(`${same} the same, of ${taken.size} operations; ${[...left.keys()].join()}`);
    // A few bytes that an immediate was not told of are read as an access.
    assert.deepEqual([...left.keys()].filter(why=>why !== 'long mode: accesses'), []);
    assert.ok(same > 2800, `${same} the same`);
    assert.ok(taken.size > 200, `${taken.size} operations met`);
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

/** [rbx], [rsp + 8], [r9 + r8 * 4 + 0x1234], an address, rip's, and gs:[rbx]: the prefix, REX's
 * bits, the modrm without its middle field, and the rest. */
const PLACES = [{ modrm: 0x03 }, { modrm: 0x44, rest: [0x24, 8] },
    { rex: 0x43, modrm: 0x84, rest: [0x81, 0x34, 0x12, 0, 0] },
    { modrm: 0x04, rest: [0x25, 0, 0x20, 0x40, 0] }, { modrm: 0x05, rest: [0x10, 0, 0, 0] },
    { prefix: [0x65], modrm: 0x03 }];
/** Nothing after that reads a flag, then what does: `pushfq` and `adc`. */
const READERS = [[0x31, 0xd2], [0x9c], [0x83, 0xd2, 0]];

/** An instruction on each place, under each size. @param {number[]} opcode @param {number} middle
 * @param {number[]} after @param {number[]} [first]  the prefix that names it */
function *placed(opcode, middle, after, first = []){
    for (const { prefix = [], rex = 0, modrm, rest = [] } of PLACES)
    {
        for (const size of [0, 0x48, 0x44, 0x66])
        {
            const own = size === 0x66 ? 0 : size;
            yield [...size === 0x66 ? [0x66] : [], ...prefix, ...first,
                ...rex | own ? [rex | own] : [], ...opcode, modrm | middle << 3, ...rest, ...after];
        }
    }
}

test('each form of the tables on a place in memory: the same', t=>{
    function *programs(){
        for (const { prefix = [], bytes, row } of TABLE_FORMS)
        {
            for (const middle of row < 0 ? [0, 2] : [row])
            {
                // Twice, as what the first tested the second may be let through by.
                for (const one of placed(bytes, middle, [1, 0, 0, 0], prefix))
                {
                    yield one;
                    yield [...one.slice(0, -3), ...one];
                }
            }
        }
        for (let escape = 0xd8; escape < 0xe0; escape++)
        {
            for (let middle = 0; middle < 8; middle++)
            {
                yield *placed([escape], middle, []);
            }
        }
    }
    const { same, left } = compared(programs(), { jobs: JOBS });
    t.diagnostic(`${same} the same; ${[...left].map(([why, ops])=>`${why}: ${ops.size}`).join()}`);
    assert.deepEqual([...left.keys()], []);
});

test('sixteen bytes on their boundary, tested once while what they are reached by is known', ()=>{
    // movaps xmm0, [rbx + n]; then rbx moved so far, or written; then another by it.
    const moves = [[], [0x48, 0x83, 0xc3, 0x20], [0x48, 0x83, 0xc3, 8], [0x48, 0xff, 0xc3],
        [0x48, 0x89, 0xc3], [0x48, 0x8d, 0x5b, 0x10], [0x53, 0x5b]];
    const { left } = compared(moves.flatMap(move=>[0, 8, 0x10].flatMap(from=>[0, 8, 0x30].map(to=>
        [0x0f, 0x28, 0x43, from, ...move, 0x66, 0x0f, 0xfe, 0x4b, to]))));
    assert.deepEqual([...left.keys()], []);
});

test('each locked instruction, by width, place and flags read: the same', ()=>{
    /** By its opcode, the modrm's middle field and what follows.
     * @type {[number[], number, number[]][]} */
    const forms = [...[0, 1, 2, 3, 4, 5, 6].flatMap(op=>/** @type {any} */ ([[[op * 8 + 1], 1, []],
        [[op * 8], 6, []], [[0x83], op, [5]], [[0x80], op, [0x85]]])),
    ...[0, 1].flatMap(op=>/** @type {any} */ ([[[0xff], op, []], [[0xfe], op, []]])),
    ...[2, 3].flatMap(op=>/** @type {any} */ ([[[0xf7], op, []], [[0xf6], op, []]])),
    ...[[0x87], [0x0f, 0xc1], [0x0f, 0xb1]].flatMap(op=>[1, 6].flatMap(middle=>
        /** @type {any} */ ([[op, middle, []],
            [[...op.slice(0, -1), op[op.length - 1] - 1], middle, []]]))),
    ...[5, 6, 7].flatMap(op=>/** @type {any} */ ([[[0x0f, 0x83 + op * 8], 1, []],
        [[0x0f, 0xba], op, [0x2d]]])),
    [[0x0f, 0xc7], 1, []]];
    function *programs(){
        for (const [opcode, middle, after] of forms)
        {
            for (const one of placed(opcode, middle, after))
            {
                for (const reader of READERS)
                {
                    yield [0xf0, ...one, ...reader];
                }
            }
        }
    }
    for (const atomic of [true, false])
    {
        const { left } = compared(programs(), { atomic });
        assert.deepEqual([...left.keys()], []);
    }
});

test('each routine of a 64-bit runtime a call is made as, called and through an import: the same',
    ()=>{
        const FUNCTION = 0x90000, SLOT = 0x91000;
        const dword = (/** @type {number} */ value)=>[0, 8, 16, 24].map(by=>value >>> by & 255);
        const kinds = new Map(RUNTIME_HELPERS.filter(({ bits })=>bits === 64)
            .map(helper=>[helper.does, helper]));
        assert.ok(kinds.size > 6);
        for (const [does, helper] of kinds)
        {
            for (const word of helper.word === undefined ? [0] : [0x404010, 0x404ffc, 0x7ffffff0])
            {
                const body = [0x90, 0x90, ...dword(word), ...Buffer.from(String(does)), 0xc3];
                const known = { name: helper.name, does, bits: helper.bits, length: body.length,
                    hash: fingerprint(at=>body[at], 0, body.length),
                    ...helper.word === undefined ? {} : { word: 2 } };
                const held = new Map([...body.map((byte, k)=>/** @type {const} */ (
                    [FUNCTION + k, byte])), ...[...dword(FUNCTION), 0, 0, 0, 0].map((byte, k)=>
                    /** @type {const} */ ([SLOT + k, byte]))]);
                const ways = [[0xe8, ...dword(FUNCTION - CODE_AT - 5)],
                    [0xff, 0x15, ...dword(SLOT - CODE_AT - 6)]];
                const { left, taken } = compared(ways.map(way=>[...way, 0x48, 0x01, 0xc8, 0xc3]),
                    { held, helpers: [known], jobs: JOBS });
                assert.deepEqual([...left.keys()], [], does);
                assert.ok(taken.has('crt') || [...left.values()].some(ops=>ops.has('crt')),
                    `${does}: not formed`);
            }
        }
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
                    const turn = [0x0f, 0xb6, at, 0x06, ...past, 0x88, at, 0x07, ...past, ...kept,
                        ...step, 0x48, 0x39, last];
                    yield *Array.from({ length: 6 }, ()=>back(turn));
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

test('a loop that stores where no program reaches is left by both', ()=>{
    // mov [rdi], eax; mov [0xffffffff80000000], eax; add rdi, 4; cmp rdi, rdx; jne back.
    const code = [0x89, 0x07, 0x89, 0x04, 0x25, 0, 0, 0, 0x80, 0x48, 0x83, 0xc7, 4, 0x48, 0x39,
        0xd7, 0x75, 0xee];
    const { same, left } = compared([code]);
    assert.deepEqual([same, [...left.keys()]], [0, ['shape']]);
    const region = formRegion(address=>code[address - CODE_AT] ?? 0xf4, CODE_AT, { mode: MODE_64 });
    const { rows } = emitBatch([{ region, entryTop: 0, copies: true }], LAYOUTS[0].layout,
        HOSTS[0].features, OPTIONS);
    assert.match(rows.text.join(), /unchecked turn charges/);
});

test('the ports, the host\'s among them, at every size: the same', ()=>{
    // mov edx, port; mov eax, 31; the instruction; one after it, which the host's call goes on to.
    const ports = [0xb077, 0x80].flatMap(port=>[[0xe4, 5], [0xe5, 5], [0xe6, 5], [0xe7, 5], [0xec],
        [0xed], [0xee], [0xef], [0x6c], [0x6d], [0x6e], [0x6f]].flatMap(code=>[[], [0x48], [0x66],
        [0x41]].map(under=>[0xba, port & 0xff, port >> 8, 0, 0, 0xb8, 31, 0, 0, 0, ...under,
        ...code, 0x48, 0x89, 0xc1])));
    // By turns under every option set, layout and host.
    const { same, left } = compared(Array.from({ length: 12 }, ()=>ports).flat());
    assert.deepEqual([...left.keys()], []);
    assert.ok(same > 1000, `${same} regions`);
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
