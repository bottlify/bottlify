/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ArgumentKind, argumentPlan, longStackWords, readLongArguments, typedArguments,
} from './arguments.js';
import { halvesOf } from './long-machine.fixture.js';

/*
 * The gate of the move to one decode by kind: the decode the dispatcher had
 * (`readLongCall` with `longSlotsOf`, `wholeAddresses` and `largestSizes`,
 * kept here as it was) and the one it has (`readLongArguments`) read the same
 * seeded registers, XMM lanes and stack for many declarations. What the old one
 * left each handler to do at each use of an argument - an address and a DWORD
 * made unsigned, a WORD cut to its sixteen bits (`patched`) - the new one has
 * done, and every other dword and high half must be the same. So must a 32-bit
 * call's, whose decode was the stack's dwords by their sign. A mutant of the
 * new decode must fail it.
 */

const REGS = ['rcx', 'r11', 'r8', 'r9'];

/**
 * @param {number} count @param {number[] | null} quadwords
 * @param {Record<number, 'f32' | 'f64'> | null} floats
 * @param {Record<number, number> | null} structs
 */
const oldSlotsOf = (count, quadwords, floats, structs)=>{
    const slots = [];
    for (let word = 0; word < count;)
    {
        const kind = floats?.[word];
        const struct = structs?.[word];
        const words = struct ?? (quadwords?.includes(word) || kind === 'f64' ? 2 : 1);
        slots.push({ word, words, xmm: kind !== undefined, ref: struct !== undefined });
        word += words;
    }
    return slots;
};

/**
 * The dispatcher's decode before W1, as it was.
 *
 * @param {any} d @param {any} cpu @param {any} memory @param {number} rsp
 * @param {any[]} args @param {number[]} high
 */
function oldDecode(d, cpu, memory, rsp, args, high){
    const count = d.count;
    const slots = d.quadwords || d.floats || d.structs
        ? oldSlotsOf(count, d.quadwords, d.floats, d.structs) : null;
    if (slots === null)
    {
        for (let i = 0; i < count; i++)
        {
            if (i < 4)
            {
                const whole = cpu.readReg64(REGS[i]);
                args[i] = Number(BigInt.asIntN(32, whole));
                high[i] = Number(BigInt.asUintN(32, whole >> 32n));
            }
            else
            {
                const at = rsp + 8 + 0x20 + (i - 4) * 8;
                args[i] = memory.readU32(at) | 0;
                high[i] = memory.readU32(at + 4) >>> 0;
            }
        }
    }
    else
    {
        for (let slot = 0; slot < slots.length; slot++)
        {
            const { word, words, xmm, ref } = slots[slot];
            if (ref)
            {
                const at = slot < 4
                    ? Number(BigInt.asUintN(32, cpu.readReg64(REGS[slot])))
                    : memory.readU32(rsp + 8 + 0x20 + (slot - 4) * 8) >>> 0;
                for (let k = 0; k < words && word + k < count; k++)
                {
                    args[word + k] = at === 0 ? 0 : memory.readU32(at + k * 4) | 0;
                }
                continue;
            }
            if (slot >= 4)
            {
                const at = rsp + 8 + 0x20 + (slot - 4) * 8;
                args[word] = memory.readU32(at) | 0;
                high[word] = memory.readU32(at + 4) >>> 0;
                if (words === 2 && word + 1 < count)
                {
                    args[word + 1] = memory.readU32(at + 4) | 0;
                }
            }
            else if (xmm)
            {
                const lanes = cpu.readXmm(slot);
                args[word] = lanes[0] | 0;
                if (words === 2 && word + 1 < count)
                {
                    args[word + 1] = lanes[1] | 0;
                }
            }
            else
            {
                const whole = cpu.readReg64(REGS[slot]);
                args[word] = Number(BigInt.asIntN(32, whole));
                high[word] = Number(BigInt.asUintN(32, whole >> 32n));
                if (words === 2 && word + 1 < count)
                {
                    args[word + 1] = Number(BigInt.asIntN(32, whole >> 32n));
                }
            }
        }
    }
    for (const at of d.addresses ?? [])
    {
        const upper = high[at];
        if (upper !== 0 && upper < 2 ** 21)
        {
            args[at] = upper * 2 ** 32 + (args[at] >>> 0);
        }
    }
    for (const at of d.sizes ?? [])
    {
        if (high[at] !== 0)
        {
            args[at] = -1;
        }
    }
    for (const [at, kind] of Object.entries(d.numbers ?? {}))
    {
        const bits = BigInt(high[Number(at)]) << 32n | BigInt(args[Number(at)] >>> 0);
        const whole = kind === 'iptr' ? BigInt.asIntN(64, bits) : bits;
        args[Number(at)] = BigInt(Number(whole)) === whole && Math.abs(Number(whole)) < 2 ** 53
            ? Number(whole) : whole;
    }
}

/**
 * A handler's own patches of the old decode's arguments, by their kinds: `wholeAddress` of an
 * address, `>>> 0` of a DWORD, a handle, a size, `& 0xffff` of a WORD.
 *
 * @param {any} d @param {any[]} args
 */
function patched(d, args){
    const by = { u32: (/** @type {number} */ v)=>v >>> 0, handle: (/** @type {number} */ v)=>v >>> 0,
        u16: (/** @type {number} */ v)=>v & 0xffff, i16: (/** @type {number} */ v)=>v << 16 >> 16,
        u8: (/** @type {number} */ v)=>v & 0xff, i8: (/** @type {number} */ v)=>v << 24 >> 24 };
    for (const [at, kind] of Object.entries(d.dwords ?? {}))
    {
        args[Number(at)] = by[/** @type {keyof typeof by} */ (kind)](args[Number(at)]);
    }
    for (const at of d.addresses ?? [])
    {
        args[at] = args[at] >= 2 ** 32 ? args[at] : args[at] >>> 0;
    }
    for (const at of [...d.sizes ?? [], ...Object.keys(d.numbers ?? {})
        .filter(key=>d.numbers[key] === 'uptr')])
    {
        args[at] = typeof args[at] === 'number' && args[at] < 0 ? args[at] >>> 0 : args[at];
    }
}

/** @param {number} seed */
const random = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/**
 * A dword drawn where the decode's edges are: zero, small, an address's, a sign's, any.
 *
 * @param {() => number} next
 */
const dword = next=>[0, 1, 0x7fffffff, 0x80000000, 0xffffffff, (next() * 2 ** 21) >>> 0,
    (next() * 2 ** 32) >>> 0][Math.floor(next() * 7)];

/**
 * A declaration as `shape` admits one, over `count` dwords.
 *
 * @param {() => number} next
 */
function declarationOf(next){
    const count = 1 + Math.floor(next() * 14);
    /** @type {any} */
    const d = { count, quadwords: [], floats: {}, structs: {}, addresses: [], sizes: [],
        numbers: {}, dwords: {} };
    for (let word = 0; word < count;)
    {
        const pick = Math.floor(next() * 11);
        const left = count - word;
        // Each pick's dwords, or one plain dword where it does not fit.
        const size = pick === 4 && left >= 3 ? Math.min(left, 3 + Math.floor(next() * 3))
            : (pick === 1 || pick === 3) && left >= 2 ? 2 : pick === 2 || pick >= 5 ? 1 : 0;
        if (size === 0)
        {
            word += 1;
            continue;
        }
        if (pick === 1)
        {
            d.quadwords.push(word);
        }
        else if (pick === 2 || pick === 3)
        {
            d.floats[word] = pick === 2 ? 'f32' : 'f64';
        }
        else if (pick === 4)
        {
            d.structs[word] = size;
        }
        else if (pick >= 9)
        {
            d.dwords[word] = ['u32', 'handle', 'u16', 'i16', 'u8', 'i8'][Math.floor(next() * 6)];
        }
        else if (pick >= 7)
        {
            d.numbers[word] = pick === 7 ? 'iptr' : 'uptr';
        }
        else
        {
            d[pick === 5 ? 'addresses' : 'sizes'].push(word);
        }
        word += size;
    }
    for (const key of ['quadwords', 'addresses', 'sizes', 'floats', 'structs', 'numbers',
        'dwords'])
    {
        if (Object.keys(d[key]).length === 0)
        {
            d[key] = null;
        }
    }
    return d;
}

/**
 * A machine of seeded registers, XMM lanes and memory, a structure's copy
 * below 4 GiB as the kernel lays stacks out.
 *
 * @param {() => number} next @param {any} d
 */
function machineOf(next, d){
    const plan = argumentPlan(d.count, d);
    const regs = REGS.map(()=>BigInt(dword(next)) << 32n | BigInt(dword(next)));
    const xmm = REGS.map(()=>Int32Array.of(dword(next), dword(next), 0, 0));
    const salt = (next() * 2 ** 32) >>> 0;
    const rsp = 0x10000;
    const stack = new Map();
    for (let slot = 0; slot < plan.kinds.length; slot++)
    {
        const at = rsp + 8 + 0x20 + (slot - 4) * 8;
        const ref = d.structs?.[plan.word[slot]] !== undefined;
        stack.set(at, dword(next));
        stack.set(at + 4, ref ? 0 : dword(next));
        if (ref && slot < 4)
        {
            regs[slot] &= 0xffffffffn;
        }
    }
    const readReg64 = (/** @type {string} */ name)=>regs[REGS.indexOf(name)];
    const cpu = { readReg64, readRegHalf: halvesOf(readReg64),
        readXmm: (/** @type {number} */ i)=>xmm[i] };
    const memory = { readU32: (/** @type {number} */ at)=>stack.get(at)
        ?? (Math.imul(at % 2 ** 32 ^ salt, 0x9e3779b1) ^ Math.floor(at / 2 ** 32)) >>> 0 };
    return { plan, cpu, memory, rsp };
}

/**
 * The first case where the two decodes differ, or null.
 *
 * @param {typeof readLongArguments} decode @param {typeof argumentPlan} plan
 * @param {number} seed @param {number} cases
 */
function firstDifference(decode, plan, seed, cases){
    const next = random(seed);
    for (let n = 0; n < cases; n++)
    {
        const d = declarationOf(next);
        const m = machineOf(next, d);
        const was = { args: new Array(d.count).fill(0), high: new Array(d.count).fill(0) };
        const is = { args: new Array(d.count).fill(0), high: new Array(d.count).fill(0) };
        oldDecode(d, m.cpu, m.memory, m.rsp, was.args, was.high);
        patched(d, was.args);
        // Its stack read at once, as a crossing does, and a dword at a time in every other case.
        const made = plan(d.count, d);
        const words = Array.from({ length: longStackWords(made.kinds.length) },
            (_, word)=>m.memory.readU32(m.rsp + word * 4) | 0);
        decode(made, m.cpu, m.memory, m.rsp, is.args, is.high, n % 2 === 0 ? words : null);
        for (let i = 0; i < d.count; i++)
        {
            if (!Object.is(was.args[i], is.args[i]) || was.high[i] !== is.high[i])
            {
                return `case ${n} dword ${i} of ${JSON.stringify(d)}: was ${was.args[i]}/${
                    was.high[i]}, is ${is.args[i]}/${is.high[i]}`;
            }
        }
    }
    return null;
}

test('the decode by kind hands every handler the dwords and high halves the old decode did', ()=>{
    for (const seed of [1, 2, 3, 0x5eed, 0xdecade])
    {
        assert.equal(firstDifference(readLongArguments, argumentPlan, seed, 4000), null);
    }
});

test('a 32-bit call\'s arguments are its stack\'s dwords by the same kinds', ()=>{
    const next = random(0x32);
    for (let n = 0; n < 4000; n++)
    {
        const d = declarationOf(next);
        const was = Array.from({ length: d.count }, ()=>dword(next) | 0);
        const is = [...was];
        patched(d, was);
        typedArguments(argumentPlan(d.count, d), is);
        assert.deepEqual(is, was, `case ${n} of ${JSON.stringify(d)}`);
    }
});

/**
 * The decode with one change made to its source.
 *
 * @param {string} from @param {string} to
 */
async function mutant(from, to){
    const source = readFileSync(new URL('./arguments.js', import.meta.url), 'utf8')
        .replace(/\r\n/g, '\n');
    assert.ok(source.includes(from), `the mutant's text is in the source: ${from}`);
    const url = `data:text/javascript,${encodeURIComponent(source.replace(from, to))}`;
    return /** @type {typeof import('./arguments.js')} */ (await import(url));
}

test('the gate fails a decode that reads an unsigned high dword as signed', async()=>{
    for (const read of ['memory.readU32(onStack + 4)', 'stack[at + 1]'])
    {
        const m = await mutant(`upper = ${read} >>> 0;`, `upper = ${read} | 0;`);
        assert.notEqual(firstDifference(m.readLongArguments, m.argumentPlan, 1, 4000), null);
    }
    const r = await mutant('upper = cpu.readRegHalf(REGISTERS[slot], true) >>> 0;',
        'upper = cpu.readRegHalf(REGISTERS[slot], true);');
    assert.notEqual(firstDifference(r.readLongArguments, r.argumentPlan, 1, 4000), null);
});

test('the gate fails a decode that truncates an address to its low dword', async()=>{
    const m = await mutant('return addressOf(low, high);', 'return low >>> 0;');
    assert.notEqual(firstDifference(m.readLongArguments, m.argumentPlan, 1, 4000), null);
});

test('the gate fails a decode that keeps what a caller left above a WORD', async()=>{
    const m = await mutant('return low & 0xffff;', 'return low >>> 0;');
    assert.notEqual(firstDifference(m.readLongArguments, m.argumentPlan, 1, 4000), null);
});

test('a structure\'s copy past 4 GiB is read there, not 4 GiB below', ()=>{
    const plan = argumentPlan(4, { structs: { 0: 4 } });
    const base = 0x1_0000_2000;
    const cpu = { readRegHalf: halvesOf(()=>BigInt(base)), readXmm: ()=>[0, 0] };
    const memory = { readU32: (/** @type {number} */ at)=>(at >= 2 ** 32 ? at - base + 11 : 0) };
    const args = [0, 0, 0, 0];
    readLongArguments(plan, cpu, memory, 0x10000, args, [0, 0, 0, 0]);
    assert.deepEqual(args, [11, 15, 19, 23]);
});

/** A signature's slots by the plainest reading of what it declares, a list a slot.
 * @param {number} count @param {any} declared */
function plainPlan(count, { quadwords, floats, structs, addresses, sizes, numbers, dwords }){
    const kindOf = /** @type {Record<string, number>} */ ({ u32: ArgumentKind.U32,
        handle: ArgumentKind.U32, u16: ArgumentKind.U16, i16: ArgumentKind.I16,
        u8: ArgumentKind.U8, i8: ArgumentKind.I8 });
    const slots = [];
    for (let word = 0; word < count;)
    {
        const slot = structs?.[word] !== undefined ? [ArgumentKind.STRUCT, structs[word]]
            : floats?.[word] === 'f64' ? [ArgumentKind.F64, 2]
                : floats?.[word] === 'f32' ? [ArgumentKind.F32, 1]
                    : quadwords?.includes(word) ? [ArgumentKind.QUAD, 2]
                        : addresses?.includes(word) ? [ArgumentKind.PTR, 1]
                            : sizes?.includes(word) ? [ArgumentKind.SIZE, 1]
                                : numbers?.[word] ? [numbers[word] === 'iptr'
                                    ? ArgumentKind.IPTR : ArgumentKind.UPTR, 1]
                                    : dwords?.[word] ? [(kindOf)[dwords[word]], 1]
                                        : [ArgumentKind.WORD, 1];
        slots.push([slot[0], word, slot[1]]);
        word += slot[1];
    }
    return slots;
}

test('a plan is what its declaration says, and one for functions declared alike', ()=>{
    let state = 5;
    const pick = (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
    /** @type {Map<string, any>} */
    const made = new Map();
    let shared = 0;
    for (let turn = 0; turn < 20_000; turn++)
    {
        const count = pick(9);
        /** @type {any} */
        const declared = { quadwords: [], floats: {}, structs: {}, addresses: [], sizes: [],
            numbers: {}, dwords: {} };
        for (let word = 0; word < count; word++)
        {
            [()=>{}, ()=>{}, ()=>declared.quadwords.push(word), ()=>{
                declared.floats[word] = ['f32', 'f64'][pick(2)];
            }, ()=>{ declared.structs[word] = 1 + pick(4); }, ()=>declared.addresses.push(word),
            ()=>declared.sizes.push(word), ()=>{
                declared.numbers[word] = ['iptr', 'uptr'][pick(2)];
            }, ()=>{
                declared.dwords[word] = ['u32', 'handle', 'u16', 'i16', 'u8', 'i8'][pick(6)];
            }][pick(9)]();
        }
        const plan = argumentPlan(count, pick(2) === 0 ? declared
            : { ...declared, ...declared.quadwords.length > 0 ? {} : { quadwords: null } });
        const plain = plainPlan(count, declared);
        const text = JSON.stringify([count, plain]);
        assert.deepEqual([...plan.kinds].map((kind, slot)=>
            [kind, plan.word[slot], plan.words[slot]]), plain);
        const asIs = [ArgumentKind.WORD, ArgumentKind.QUAD, ArgumentKind.F32, ArgumentKind.F64,
            ArgumentKind.STRUCT, ArgumentKind.IPTR];
        const typed = plain.flatMap(([kind], slot)=>(asIs.includes(kind) ? [] : [slot]));
        assert.deepEqual(plan.typed === null ? [] : [...plan.typed], typed);
        assert.equal(plan.typed === null, typed.length === 0);
        assert.equal(plan.count, count);
        shared += Number(made.has(text));
        assert.ok(!made.has(text) || made.get(text) === plan, 'one plan');
        made.set(text, plan);
    }
    assert.ok(shared > 1000 && made.size > 1000, `${made.size} plans, ${shared} asked for again`);
});
