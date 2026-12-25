/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { besselJ, createMathFunctions } from './math.js';
import { createUcrtMathFunctions } from './ucrt-math.js';
import { longFloatResults } from './float.js';
import { COMPILED } from './inguest.x86.js';
import { COMPILED as MATH_CODE } from './inguest-math.x86.js';
import { GUEST_EXCEPTION } from '../common/raise.js';
import { EDOM, ERANGE } from './globals.js';
import { fakeMemory, fakeFpu, doubleSlots } from './harness.test.js';
import { guestOver } from '../common/guest.fixture.js';
import { guestWindow } from './guest-window.fixture.js';
import { argBytesOf, shapeOf } from '../../../system/signature.js';

const build = ()=>{
    const memory = fakeMemory();
    const fpu = fakeFpu();
    /** @type {number[]} */
    const errors = [];
    return {
        memory,
        fpu,
        errors,
        table: /** @type {Record<string, any>} */ (createMathFunctions({
            guest: memory.guest, fpu,
            errno: code=>void errors.push(code),
        })),
    };
};

test('a double argument arrives as two slots, low half first', ()=>{
    const { fpu, table } = build();
    table.sqrt.handler(doubleSlots(2));
    assert.equal(fpu.result, Math.SQRT2);
    assert.equal(argBytesOf(table.sqrt), 8, 'one double is eight bytes of arguments');
});

test('a 64-bit msvcrt has modff, a 32-bit one leaves it to the header', ()=>{
    assert.equal(build().table.modff, undefined);
    const bytes = new Uint8Array(0x100);
    const guest = guestOver(bytes, 8);
    const fpu = fakeFpu();
    const { modff } = /** @type {Record<string, any>} */ (createMathFunctions({ guest, fpu }));
    const word = (/** @type {number} */ x)=>new Uint32Array(Float32Array.of(x).buffer)[0];
    for (const [x, whole, fraction] of [[1.6, 1, Math.fround(Math.fround(1.6) - 1)],
        [-2.25, -2, -0.25], [4, 4, 0], [-Infinity, -Infinity, -0], [Infinity, Infinity, 0]])
    {
        modff.handler([word(x), 0x40]);
        assert.deepEqual([guest.f32(0x40), fpu.result], [whole, fraction], String(x));
    }
});

test('the result goes to the FPU rather than to EAX', ()=>{
    const { fpu, table } = build();
    assert.equal(table.sin.handler(doubleSlots(0)), 0, 'EAX means nothing here');
    assert.equal(fpu.result, 0);
    table.cos.handler(doubleSlots(0));
    assert.equal(fpu.result, 1);
});

test('a two-argument function reads four slots in order', ()=>{
    const { fpu, table } = build();
    table.pow.handler([...doubleSlots(2), ...doubleSlots(10)]);
    assert.equal(fpu.result, 1024);
    assert.equal(argBytesOf(table.pow), 16);
});

test('fmod keeps the sign of the dividend', ()=>{
    const { fpu, table } = build();
    table.fmod.handler([...doubleSlots(-7), ...doubleSlots(3)]);
    assert.equal(fpu.result, -1);
});

test('the _CI form takes its argument off the FPU stack and consumes it', ()=>{
    const { fpu, table } = build();
    fpu.load([4]);
    table._CIsqrt.handler([]);
    assert.equal(fpu.result, 2);
    assert.equal(fpu.stack.length, 1, 'the argument was replaced, not stacked on');
    assert.equal(argBytesOf(table._CIsqrt), 0, 'nothing is on the caller\'s stack');
});

test('the _CI form of a binary function reads ST(1) as the left operand', ()=>{
    const { fpu, table } = build();
    // pow(2, 10): 2 was pushed first, so it is ST(1).
    fpu.load([10, 2]);
    table._CIpow.handler([]);
    assert.equal(fpu.result, 1024, 'reversed operands would answer 100');
    assert.equal(fpu.stack.length, 1);
});

test('_ftol and its two other names are one body of guest code, into EDX:EAX', ()=>{
    // What it answers is held in inguest.test.js and crt-inguest.itest.js.
    const { table } = build();
    assert.deepEqual(table._ftol.code(), COMPILED._ftol.code);
    assert.equal(table._ftol2, table._ftol);
    assert.equal(table._ftol2_sse, table._ftol);
    assert.equal('handler' in table._ftol, false, 'no EDX to answer in: the x86 alone');
});

test('_ftol\'s handler, where EDX can be set, pops ST0 and answers both halves', ()=>{
    const fpu = fakeFpu();
    /** @type {Record<string, number>} */
    const registers = {};
    const memory = fakeMemory();
    const table = /** @type {Record<string, any>} */ (createMathFunctions({
        guest: memory.guest, fpu,
        setRegisters: values=>Object.assign(registers, values),
    }));
    fpu.load([-(2 ** 40) - 0.5]);
    assert.equal(table._ftol.handler([]) >>> 0, 0);
    assert.equal(registers.edx >>> 0, 0xffffff00);
    assert.equal(fpu.stack.length, 0, 'the argument popped');
});

test('ldexp scales by a power of two given as a plain integer slot', ()=>{
    const { fpu, table } = build();
    table.ldexp.handler([...doubleSlots(1.5), 4]);
    assert.equal(fpu.result, 24);
});

test('frexp splits into a mantissa in [0.5, 1) and an exponent', ()=>{
    const { memory, fpu, table } = build();
    const exponent = memory.allocate(4);
    table.frexp.handler([...doubleSlots(24), exponent]);
    assert.equal(fpu.result, 0.75);
    assert.equal(memory.i32(exponent), 5);
});

test('at 64 bits past 4 GiB: frexp and modf reach their pointers whole', ()=>{
    // The window's first byte: its address's low dword is zero.
    const base = 0x100000000;
    const bytes = new Uint8Array(0x100);
    const view = new DataView(bytes.buffer);
    const fpu = fakeFpu();
    const table = /** @type {Record<string, any>} */ (createMathFunctions({
        guest: guestWindow(bytes, { base, pointerSize: 8 }), fpu,
    }));
    table.frexp.handler([...doubleSlots(24), base]);
    assert.equal(fpu.result, 0.75);
    assert.equal(view.getInt32(0, true), 5, 'the exponent where it points');
    table.modf.handler([...doubleSlots(-2.5), base + 8]);
    assert.equal(fpu.result, -0.5);
    assert.equal(view.getFloat64(8, true), -2, 'the integral part where it points');
    assert.deepEqual(shapeOf(table._cabs).structs, { 0: 4 }, 'a copy the bridge follows');
    assert.equal(table._cabs.long, undefined, 'no code of _hypot\'s, which takes two doubles');
});

test('frexp answers zero for both halves at zero', ()=>{
    const { memory, fpu, table } = build();
    const exponent = memory.allocate(4);
    memory.setU32(exponent, 0xffffffff);
    table.frexp.handler([...doubleSlots(0), exponent]);
    assert.equal(fpu.result, 0);
    assert.equal(memory.i32(exponent), 0);
});

test('modf gives both halves the sign of the original', ()=>{
    const { memory, fpu, table } = build();
    const whole = memory.allocate(8);
    table.modf.handler([...doubleSlots(-1.5), whole]);
    assert.equal(fpu.result, -0.5);
    assert.equal(new DataView(memory.bytes.buffer).getFloat64(whole, true), -1);
});

test('every function is code in the guest, hypot the same as _hypot', ()=>{
    const { table } = build();
    const TRAP = 0x7ffe1230;
    /** The compiled code, the trap's address where it hands over. @param {string} name */
    const bound = name=>{
        const { code, host } = /** @type {import('./guest-code.js').CompiledGuestCode} */ (
            MATH_CODE[/** @type {keyof typeof MATH_CODE} */ (name)]);
        const bytes = code.slice();
        if (host !== undefined)
        {
            // Maths is x87 code, and x87 code jumps to its trap through a register.
            assert.deepEqual([...bytes.subarray(host - 1, host + 6)],
                [0xb8, 0, 0, 0, 0, 0xff, 0xe0], `${name}: mov eax, the trap; jmp eax`);
            new DataView(bytes.buffer).setUint32(host, TRAP, true);
        }
        return bytes;
    };
    const builder = { register: ()=>TRAP, jump: ()=>assert.fail('a direct jump') };
    for (const name of ['sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'exp', 'log',
        'log10', 'pow', 'fmod', 'sinh', 'cosh', 'tanh', '_hypot', 'ldexp', 'frexp', 'modf',
        '_CIsqrt', '_CIsin', '_CIpow', '_CIatan2', '_CIfmod', '_CIfloor', '_CIceil', '_CIfabs'])
    {
        assert.equal(typeof table[name].code, 'function', name);
        assert.deepEqual(table[name].code(builder), bound(name), name);
    }
    assert.deepEqual(table.hypot.code(builder), bound('_hypot'));
    assert.deepEqual(table._cabs.code(builder), bound('_hypot'), '_cabs is _hypot\'s code');
});

test('_cabs reads its structure\'s two doubles where _hypot reads its two arguments', ()=>{
    const { fpu, table, errors } = build();
    table._cabs.handler([...doubleSlots(3), ...doubleSlots(4)]);
    assert.equal(fpu.result, 5);
    assert.equal(argBytesOf(table._cabs), 16, 'a struct _complex by value: two doubles');
    assert.equal(table._cabs.convention, 'cdecl');
    table._cabs.handler([...doubleSlots(1.5e308), ...doubleSlots(1.5e308)]);
    assert.deepEqual(errors, [ERANGE], 'an overflow is ERANGE, as _hypot\'s is');
});

test('errno as msvcrt sets it: EDOM for a NaN of arguments that were none, ERANGE for an '
    + 'infinity of finite ones, nothing for an underflow', ()=>{
    /** @type {[string, number[], number | null][]} */
    const cases = [
        ['sqrt', [-1], EDOM], ['sqrt', [-Infinity], EDOM], ['sqrt', [NaN], null],
        ['log', [0], ERANGE], ['log', [-1], EDOM], ['log10', [-0], ERANGE],
        ['sin', [Infinity], EDOM], ['cos', [-Infinity], EDOM], ['tan', [NaN], null],
        ['asin', [2], EDOM], ['acos', [-Infinity], EDOM],
        ['exp', [1000], ERANGE], ['exp', [-1000], null], ['exp', [Infinity], null],
        ['pow', [0, -1], ERANGE], ['pow', [-1, 1.5], EDOM], ['pow', [2, 1e100], ERANGE],
        ['pow', [2, -1e100], null], ['pow', [Infinity, 2], null], ['pow', [1e200, 2], ERANGE],
        ['cosh', [1000], ERANGE], ['sinh', [-Infinity], null],
        ['_hypot', [1.5e308, 1.5e308], ERANGE],
        ['ldexp', [1, 5000], ERANGE], ['ldexp', [1, -5000], null], ['ldexp', [Infinity, 1], null],
        ['atan', [NaN], EDOM], ['tanh', [NaN], EDOM], ['exp', [NaN], EDOM],
    ];
    for (const [name, args, code] of cases)
    {
        const { table, errors } = build();
        const slots = name === 'ldexp' ? [...doubleSlots(args[0]), args[1]]
            : args.flatMap(doubleSlots);
        table[name].handler(slots);
        assert.deepEqual(errors, code === null ? [] : [code], `${name}(${args})`);
    }
});

test('a 64-bit runtime\'s maths raises in MXCSR what its arithmetic would have: invalid for a'
    + ' domain, zero divide for a pole, overflow', ()=>{
    // Wine's kernel32 test_thread_fpu_cw: acos(2) and then _statusfp and MXCSR itself.
    const [INVALID, ZERO_DIVIDE, OVERFLOW] = [0x1, 0x4, 0x28];
    for (const [name, args, flags] of /** @type {[string, number[], number][]} */ ([
        ['acos', [2], INVALID], ['sqrt', [-1], INVALID], ['pow', [-1, 1.5], INVALID],
        ['log', [0], ZERO_DIVIDE], ['pow', [0, -1], ZERO_DIVIDE], ['exp', [1000], OVERFLOW],
        ['pow', [1e200, 2], OVERFLOW], ['acos', [0.5], 0], ['sqrt', [NaN], 0]]))
    {
        for (const width of /** @type {const} */ ([4, 8]))
        {
            const memory = fakeMemory();
            let mxcsr = 0x1f90;
            const fpu = Object.assign(fakeFpu(), { mxcsr: ()=>mxcsr,
                setMxcsr: (/** @type {number} */ word)=>{
                    mxcsr = word;
                } });
            const table = /** @type {Record<string, any>} */ (createMathFunctions({ fpu,
                guest: { ...memory.guest, pointerSize: width }, errno: ()=>{} }));
            table[name].handler(args.flatMap(doubleSlots));
            assert.equal(mxcsr, 0x1f90 | (width === 8 ? flags : 0), `${name}(${args}) at ${width}`);
        }
    }
});

test('the maths keeps a NaN\'s bits, and a signalling one goes out quiet', ()=>{
    // Wine's msvcrt test_math_functions, and the x87's rule for an operand that is a NaN: by
    // the words given and left, as a number is no place for them.
    const { fpu, table } = build();
    const QUIET = [0x23456780, 0xfff80001];
    for (const name of ['atan', 'tanh', 'exp', 'cosh', 'sinh', 'sqrt', 'sin', 'log'])
    {
        for (const given of [QUIET, [0x23456780, 0xfff00001]])
        {
            table[name].handler(given);
            assert.deepEqual(fpu.words, QUIET, name);
        }
    }
    table.pow.handler([...QUIET, ...doubleSlots(2)]);
    assert.deepEqual(fpu.words, QUIET, 'pow, its first');
    table.fmod.handler([...doubleSlots(2), ...QUIET]);
    assert.deepEqual(fpu.words, QUIET, 'fmod, its second');
    table.pow.handler([...QUIET, ...doubleSlots(0)]);
    assert.equal(fpu.result, 1, 'a power of zero is 1 of anything');
});

test('what changes only a sign keeps a NaN\'s bits, two NaNs apart, at both widths', ()=>{
    const [low, high] = [0x23456780, 0x7ff80001];
    const other = [0x1111, 0x7ffc0000];
    const minus = (/** @type {number[]} */ [l, h])=>[l, (h | 0x80000000) >>> 0];
    const [x, y] = [[low, high], other];
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const memory = fakeMemory();
        /** @type {number[]} */
        let left = [];
        const keep = (/** @type {number} */ l, /** @type {number} */ h)=>{
            left = [l >>> 0, h >>> 0];
        };
        const fpu = width === 4 ? Object.assign(fakeFpu(), { setWords: keep })
            : { ...fakeFpu(), ...longFloatResults((_index, words)=>keep(words[0], words[1])) };
        const host = { fpu, guest: { ...memory.guest, pointerSize: width }, errno: ()=>{} };
        const table = /** @type {Record<string, any>} */ ({ ...createMathFunctions(host),
            ...createUcrtMathFunctions(/** @type {any} */ (host)) });
        const answer = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>{
            table[name].handler(args);
            return left.slice(0, name === 'copysignf' && width === 8 ? 1 : 2);
        };
        for (const [name, args, wanted] of /** @type {[string, number[], number[]][]} */ ([
            ['fabs', minus(x), x], ['_chgsign', x, minus(x)], ['_chgsign', minus(x), x],
            ...['_copysign', 'copysign'].flatMap(form=>[
                [form, [...x, ...doubleSlots(-1)], minus(x)], [form, [...minus(x), ...y], x],
                [form, [...x, ...minus(y)], minus(x)],
                [form, [...minus(x), ...minus(y)], minus(x)]])]))
        {
            assert.deepEqual(answer(name, ...args), wanted, `${name}(${args}) at ${width}`);
        }
        // A signalling one stays so but for the x87, which makes it quiet as it takes it.
        const signalling = [low, 0xfff00001];
        assert.deepEqual(answer('fabs', ...signalling), [low, width === 4 ? high : 0x7ff00001]);
        // A float's payload is a double's top bits.
        assert.deepEqual(answer('copysignf', 0x7fc12345, 0xffc00001),
            width === 8 ? [0xffc12345] : [0xa0000000, 0xfff82468], `copysignf at ${width}`);
        table._copysign.handler([...doubleSlots(2), ...minus(y)]);
        assert.deepEqual(width === 8 ? left.slice(0, 2) : /** @type {any} */ (fpu).words,
            doubleSlots(-2).map(word=>word >>> 0), 'a number takes a NaN\'s sign');
    }
});

test('ldexp reaches what a double holds from a power of two a double does not', ()=>{
    const { fpu, table } = build();
    table.ldexp.handler([...doubleSlots(1e300), -1100 >>> 0]);
    assert.equal(fpu.result, 1e300 * 2 ** -1000 * 2 ** -100, 'not 1e300 times 2^-1100, zero');
    table.ldexp.handler([...doubleSlots(2 ** -1070), 2000]);
    assert.equal(fpu.result, 2 ** 930);
});

test('the Bessel functions of the first kind agree with their tables on both sides of 12', ()=>{
    // Abramowitz and Stegun's tables, to the digits a double holds.
    for (const [order, x, expected] of [[0, 1, 0.7651976865579666], [1, 1, 0.44005058574493355],
        [1, 10, 0.04347274616886144], [1, 20, 0.06683312417584993],
        [0, 30, -0.08636798358104], [2, 5, 0.04656511627775222],
        [5, 20, 0.15116976798239498], [1, -3, -0.3390589585259365]])
    {
        assert.ok(Math.abs(besselJ(order, x) - expected) < 1e-12, `J${order}(${x})`);
    }
});

test('div and ldiv answer in EAX and EDX, and raise what idiv raises', ()=>{
    /** @type {Record<string, number>} */
    const registers = {};
    const memory = fakeMemory();
    const table = /** @type {Record<string, any>} */ (createMathFunctions({
        guest: memory.guest, fpu: fakeFpu(),
        setRegisters: values=>Object.assign(registers, values),
    }));
    assert.equal(table.div.handler([-7, 2]) | 0, -3);
    assert.equal(registers.edx | 0, -1, 'the remainder has the dividend\'s sign');
    assert.equal(table.ldiv.handler([7, -2]) | 0, -3);
    assert.equal(registers.edx | 0, 1);
    /** @param {number[]} args @param {number} status */
    const raises = (args, status)=>assert.throws(()=>table.div.handler(args),
        (/** @type {any} */ error)=>error.code === GUEST_EXCEPTION && error.status === status);
    raises([5, 0], 0xc0000094);
    raises([-0x80000000, -1], 0xc0000095);
});

test('lldiv and imaxdiv answer sixteen bytes where the caller says, and trap as idiv does', ()=>{
    // Wine's ucrtbase misc.c, test_lldiv.
    const { memory, table } = build();
    const view = new DataView(memory.bytes.buffer);
    for (const name of ['lldiv', 'imaxdiv'])
    {
        for (const [n, d] of [[0x69cf00120033e78an, 0x30n], [-7n, 2n], [7n, -2n]])
        {
            const halves = [n, d].flatMap(value=>[Number(BigInt.asIntN(32, value)),
                Number(BigInt.asIntN(32, value >> 32n))]);
            assert.equal(table[name].handler([0x40, ...halves]), 0x40);
            assert.deepEqual([view.getBigInt64(0x40, true), view.getBigInt64(0x48, true)],
                [n / d, n % d]);
        }
        assert.throws(()=>table[name].handler([0x40, 1, 0, 0, 0]));
        assert.throws(()=>table[name].handler([0x40, 0, -0x80000000, -1, -1]));
    }
});
