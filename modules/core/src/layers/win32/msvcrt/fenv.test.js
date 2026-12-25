/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEnvironmentFunctions, PLAIN_ENVIRONMENT } from './fenv.js';
import { guestWindow } from './guest-window.fixture.js';

const [INEXACT, OVERFLOW, INVALID, ALL] = [0x1, 0x4, 0x10, 0x1f];
const [DOWN, UP, CHOP] = [0x100, 0x200, 0x300];
const [ENV, OTHER] = [0x100, 0x200];

/** The environment over words of its own. @param {4 | 8} pointerSize @param {any} [environment] */
function setup(pointerSize, environment){
    const words = { x87: 0x27f, status: 0, mxcsr: 0x1f80 };
    const guest = guestWindow(new Uint8Array(0x400), { pointerSize });
    const table = createEnvironmentFunctions({ guest, ...environment ? { environment } : {},
        fpu: /** @type {any} */ ({
            controlWord: ()=>words.x87, statusWord: ()=>words.status, mxcsr: ()=>words.mxcsr,
            setControlWord: (/** @type {number} */ word)=>void (words.x87 = word),
            setMxcsr: (/** @type {number} */ word)=>void (words.mxcsr = word),
            clearExceptions: ()=>void (words.status = 0),
        }) });
    return { words, guest,
        call: (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            table[name].handler(args) };
}

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`rounding is both units' at 32 bits and SSE's alone at 64: ${pointerSize * 8}`, ()=>{
        const { words, call } = setup(pointerSize);
        for (const [round, bits] of [[DOWN, 1], [UP, 2], [CHOP, 3], [0, 0]])
        {
            assert.equal(call('fesetround', round), 0);
            assert.equal(call('fegetround'), round);
            assert.equal(words.mxcsr >>> 13 & 3, bits);
            assert.equal(words.x87, pointerSize === 4 ? 0x27f | bits << 10 : 0x27f);
        }
        assert.equal(call('fesetround', 5), 1, 'no such rounding');
        call('fesetround', CHOP);
        assert.equal(call('__fpe_flt_rounds'), 0);
    });

    test(`one flag is cleared and set apart from the rest: ${pointerSize * 8}`, ()=>{
        const { words, guest, call } = setup(pointerSize);
        words.mxcsr |= 0x28; // SSE's overflow and inexact
        words.status = pointerSize === 4 ? 0x1 : 0; // the x87's invalid
        const seen = INEXACT | OVERFLOW | (pointerSize === 4 ? INVALID : 0);
        assert.equal(call('fetestexcept', ALL), seen);
        call('feclearexcept', OVERFLOW);
        assert.equal(call('fetestexcept', ALL), seen & ~OVERFLOW, 'the x87\'s is kept');
        guest.set32(ENV, -1);
        call('fegetexceptflag', ENV, INEXACT);
        assert.equal(guest.u32(ENV), pointerSize === 4 ? 0x01010001 : 0x01000001);
        call('feclearexcept', ALL);
        call('fesetexceptflag', ENV, ALL);
        assert.equal(call('fetestexcept', ALL), INEXACT);
        assert.equal(call('fesetexceptflag', 0, 0), 0, 'nothing asked, nothing read');
    });

    test(`an environment held is non-stop, and comes back whole: ${pointerSize * 8}`, ()=>{
        const { words, guest, call } = setup(pointerSize);
        call('fegetenv', ENV);
        assert.equal(guest.u32(ENV), pointerSize === 4 ? 0x3f3f103f : 0x3f00003f);
        words.mxcsr = 0x1f80 & ~0x80 | 0x20; // invalid unmasked, inexact raised
        call('fesetround', UP);
        const before = { ...words };
        call('feholdexcept', ENV);
        assert.equal(words.mxcsr & 0x80, 0x80, 'masked');
        assert.equal(call('fetestexcept', ALL), 0);
        call('fesetround', DOWN);
        call('fesetenv', ENV);
        assert.deepEqual(words, before);
        assert.throws(()=>call('feraiseexcept', INVALID), 'an unmasked one is raised');
        assert.equal(call('feraiseexcept', OVERFLOW), 0);
        guest.set32(OTHER, 0);
        guest.set32(OTHER + 4, 0);
        call('fesetenv', OTHER);
        assert.deepEqual(words, { x87: 0x27f, status: 0, mxcsr: 0x1f80 }, 'a thread\'s first');
    });
}

test('Visual C++ 2013\'s fenv_t has the exceptions and the rounding, as _controlfp says them', ()=>{
    const { guest, call } = setup(4, PLAIN_ENVIRONMENT);
    call('fesetround', UP);
    call('fegetenv', ENV);
    assert.equal(guest.u32(ENV), ALL | UP);
    guest.set32(ENV, ALL);
    call('fesetenv', ENV);
    assert.equal(call('fegetround'), 0);
});

test('a 32-bit process reads and changes either unit alone', ()=>{
    const { words, guest, call } = setup(4);
    words.status = 0x1;
    words.mxcsr |= 0x20;
    call('_statusfp2', ENV, OTHER);
    assert.deepEqual([guest.u32(ENV), guest.u32(OTHER)], [INVALID, INEXACT]);
    assert.equal(call('__control87_2', DOWN, CHOP, 0, OTHER), 1);
    assert.deepEqual([words.x87, words.mxcsr >>> 13 & 3], [0x27f, 1]);
    assert.equal(guest.u32(OTHER) & CHOP, DOWN);
});
