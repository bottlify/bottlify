/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C++ library's scaled numbers, exponentials and hyperbolic functions
 * against what Microsoft's MSVCP120 answered for the same bits.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createCxxMathFunctions } from './cxx-math.js';

/**
 * The function, x's bits, then the power (`scale`), the factor's bits and the power
 * (`Exp`), or the factor's (`Sinh`, `Cosh`); then the class answered, where one is, and
 * the result's bits. The arguments of a float's function are doubles, cut to one, but
 * for `_FDscale`'s.
 */
const ANSWERS = `
    _Dscale 8000000000000000 1 0 8000000000000000
    _Dscale 1 -1 0 0
    _Dscale 1 52 -1 10000000000000
    _Dscale 1 2000 -1 79d0000000000000
    _Dscale fffffffffffff -1 -1 8000000000000
    _Dscale fffffffffffff -52 -1 1
    _Dscale 3ff0000000000000 -1074 -1 1
    _Dscale 3ff0000000000000 -1075 0 0
    _Dscale 3ff0000000000000 2000 1 7ff0000000000000
    _Dscale bff8000000000000 -2000 0 8000000000000000
    _Dscale 7ff0000000000001 1 2 7ff0000000000001
    _Dscale 3ff5555555555555 -1023 -1 aaaaaaaaaaaaa
    _Dscale 3ff5555555555555 -1075 -1 1
    _FDscale 1 -1 0 0
    _FDscale 7fffff -1 -1 400000
    _FDscale 3faaaaab 52 -1 59aaaaab
    _FDscale 3faaaaab 1023 1 7f800000
    _Exp 3ff0000000000000 1a56e1fc2f8f359 -50 -1 1d206a6a
    _Exp 4056800000000000 3ff0000000000000 1 -1 481cb108ffbec164
    _Exp 4086300000000000 3ff0000000000000 -2000 -1 2f3e21a464507f9
    _Exp 4086300000000000 c000000000000000 0 1 fff0000000000000
    _Exp 40c0000000000000 0 0 0 0
    _Exp 40c0000000000000 c000000000000000 0 1 7ff0000000000000
    _Exp 40c0000000000000 7ff0000000000000 0 1 7ff0000000000000
    _Exp c0c0000000000000 0 0 0 0
    _Exp c0c0000000000000 c000000000000000 0 0 0
    _Exp c0c0000000000000 7ff0000000000000 0 0 0
    _Exp 7ff0000000000000 0 0 0 0
    _Exp 7ff0000000000000 c000000000000000 0 1 7ff0000000000000
    _Exp 7ff0000000000000 7ff0000000000000 0 1 7ff0000000000000
    _Exp 7ff8000000000000 0 0 0 0
    _Exp 7ff8000000000000 c000000000000000 0 2 7ff8000000000000
    _Exp 7ff8000000000000 7ff0000000000000 0 2 7ff8000000000000
    _LExp 40c0000000000000 0 0 0 0
    _LExp 40c0000000000000 c000000000000000 0 1 fff0000000000000
    _LExp 40c0000000000000 7ff0000000000000 0 1 7ff0000000000000
    _LExp c0c0000000000000 0 0 0 0
    _LExp c0c0000000000000 c000000000000000 0 0 8000000000000000
    _LExp c0c0000000000000 7ff0000000000000 0 1 7ff0000000000000
    _LExp 7ff0000000000000 0 0 0 0
    _LExp 7ff0000000000000 c000000000000000 0 1 7ff0000000000000
    _LExp 7ff0000000000000 7ff0000000000000 0 1 7ff0000000000000
    _LExp 7ff8000000000000 0 0 0 0
    _LExp 7ff8000000000000 c000000000000000 0 2 7ff8000000000000
    _LExp 7ff8000000000000 7ff0000000000000 0 2 7ff8000000000000
    _FExp 4056800000000000 3ff0000000000000 0 1 7f800000
    _FExp 4056800000000000 3ff0000000000000 -50 -1 67658847
    _FExp 4056800000000000 c000000000000000 0 1 ff800000
    _FExp 4056800000000000 c000000000000000 -50 -1 e7e58847
    _FExp 40c0000000000000 3ff0000000000000 0 1 7f800000
    _FExp 40c0000000000000 3ff0000000000000 -50 1 7f800000
    _FExp 40c0000000000000 c000000000000000 0 1 7f800000
    _FExp 40c0000000000000 c000000000000000 -50 1 7f800000
    _Sinh 3ff0000000000000 0 0
    _Sinh 3ff0000000000000 3ff0000000000000 3ff2cd9fc44eb982
    _Sinh 3ff0000000000000 c000000000000000 c002cd9fc44eb982
    _Sinh 3ff0000000000000 1a56e1fc2f8f359 1a92f4caf943f63
    _Sinh c087000000000000 0 8000000000000000
    _Sinh c087000000000000 3ff0000000000000 fff0000000000000
    _Sinh c087000000000000 c000000000000000 7ff0000000000000
    _Sinh c087000000000000 1a56e1fc2f8f359 c3f2f68c9b0d205a
    _Sinh c0c0000000000000 0 8000000000000000
    _Sinh c0c0000000000000 3ff0000000000000 fff0000000000000
    _Sinh c0c0000000000000 c000000000000000 fff0000000000000
    _Sinh c0c0000000000000 1a56e1fc2f8f359 fff0000000000000
    _Sinh fff0000000000000 0 8000000000000000
    _Sinh fff0000000000000 3ff0000000000000 fff0000000000000
    _Sinh fff0000000000000 c000000000000000 fff0000000000000
    _Sinh fff0000000000000 1a56e1fc2f8f359 fff0000000000000
    _Sinh 4086340000000000 0 0
    _Sinh 4086340000000000 3ff0000000000000 7ff0000000000000
    _Sinh 4086340000000000 c000000000000000 fff0000000000000
    _Sinh 4086340000000000 1a56e1fc2f8f359 41a5f42b8cf5d9f7
    _Cosh 3ff0000000000000 0 0
    _Cosh 3ff0000000000000 3ff0000000000000 3ff8b07551d9f550
    _Cosh 3ff0000000000000 c000000000000000 c008b07551d9f550
    _Cosh 3ff0000000000000 1a56e1fc2f8f359 1b088c4125fe811
    _Cosh c087000000000000 0 0
    _Cosh c087000000000000 3ff0000000000000 7ff0000000000000
    _Cosh c087000000000000 c000000000000000 fff0000000000000
    _Cosh c087000000000000 1a56e1fc2f8f359 43f2f68c9b0d205a
    _Cosh c0c0000000000000 0 0
    _Cosh c0c0000000000000 3ff0000000000000 7ff0000000000000
    _Cosh c0c0000000000000 c000000000000000 7ff0000000000000
    _Cosh c0c0000000000000 1a56e1fc2f8f359 7ff0000000000000
    _Cosh fff0000000000000 0 fff0000000000000
    _Cosh fff0000000000000 3ff0000000000000 fff0000000000000
    _Cosh fff0000000000000 c000000000000000 fff0000000000000
    _Cosh fff0000000000000 1a56e1fc2f8f359 fff0000000000000
    _Cosh 4086340000000000 0 0
    _Cosh 4086340000000000 3ff0000000000000 7ff0000000000000
    _Cosh 4086340000000000 c000000000000000 fff0000000000000
    _Cosh 4086340000000000 1a56e1fc2f8f359 41a5f42b8cf5d9f7
    _LSinh c087000000000000 0 8000000000000000
    _LSinh c087000000000000 3ff0000000000000 fff0000000000000
    _LSinh c087000000000000 c000000000000000 7ff0000000000000
    _LSinh c087000000000000 1a56e1fc2f8f359 c3f2f68c9b0d205b
    _LSinh c0c0000000000000 0 8000000000000000
    _LSinh c0c0000000000000 3ff0000000000000 fff0000000000000
    _LSinh c0c0000000000000 c000000000000000 7ff0000000000000
    _LSinh c0c0000000000000 1a56e1fc2f8f359 fff0000000000000
    _FSinh c087000000000000 0 80000000
    _FSinh c087000000000000 3ff0000000000000 ff800000
    _FSinh c087000000000000 c000000000000000 ff800000
    _FSinh c0c0000000000000 0 80000000
    _FSinh c0c0000000000000 3ff0000000000000 ff800000
    _FSinh c0c0000000000000 c000000000000000 ff800000
    _FCosh c087000000000000 0 0
    _FCosh c087000000000000 3ff0000000000000 7f800000
    _FCosh c087000000000000 c000000000000000 7f800000
    _FCosh c0c0000000000000 0 0
    _FCosh c0c0000000000000 3ff0000000000000 7f800000
    _FCosh c0c0000000000000 c000000000000000 7f800000
`.trim().split('\n').map(line=>line.trim().split(' '));

const view = new DataView(new ArrayBuffer(8));
const double = (/** @type {string} */ bits)=>{
    view.setBigUint64(0, BigInt(`0x${bits}`));
    return view.getFloat64(0);
};
const wordsOf = (/** @type {number} */ x, /** @type {boolean} */ single)=>{
    if (single)
    {
        view.setFloat32(0, x);
        return [view.getUint32(0)];
    }
    view.setFloat64(0, x);
    return [view.getUint32(4), view.getUint32(0)];
};
/** Exactly, but for an exponential's last two units. */
const near = (/** @type {bigint} */ left, /** @type {string} */ right)=>{
    const apart = left - BigInt(`0x${right}`);
    return apart >= -2n && apart <= 2n;
};

test('the library\'s numbers are Microsoft\'s to the last units, and it keeps a NaN\'s bits', ()=>{
    const bytes = new Uint8Array(0x40);
    const guest = guestOver(bytes);
    let result = 0;
    const table = createCxxMathFunctions({}, { guest, fpu: /** @type {any} */ ({
        setResult: (/** @type {number} */ x)=>{ result = x; } }) });
    const AT = 0x10;
    for (const [name, x, ...rest] of ANSWERS)
    {
        const single = name.startsWith('_F');
        const bits = /** @type {string} */ (rest.at(-1));
        const line = [name, x, ...rest].join(' ');
        if (/Sinh|Cosh/.test(name))
        {
            table[name].handler([...wordsOf(double(x), single),
                ...wordsOf(double(rest[0]), single)]);
            const words = wordsOf(result, single).reverse();
            const got = single ? BigInt(words[0]) : BigInt(words[0]) << 32n | BigInt(words[1]);
            assert.ok(near(got, bits), `${line}: ${got.toString(16)}`);
            continue;
        }
        const scale = name.endsWith('Dscale');
        // A double by its words, never a number: JavaScriptCore keeps no NaN's bits in one.
        const start = scale && single ? [Number(`0x${x}`)] : single ? wordsOf(double(x), true)
            : [Number(BigInt.asUintN(32, BigInt(`0x${x}`))), Number(BigInt(`0x${x}`) >> 32n)];
        start.forEach((word, i)=>guest.set32(AT + 4 * i, word));
        const answer = table[name].handler(scale ? [AT, Number(rest[0])]
            : [AT, ...wordsOf(double(rest[0]), single), Number(rest[1])]);
        assert.equal(answer, Number(rest.at(-2)), line);
        const got = single ? BigInt(guest.u32(AT)) : guest.u64(AT);
        assert.ok(scale ? got === BigInt(`0x${bits}`) : near(got, bits),
            `${line}: ${got.toString(16)}`);
    }
});
