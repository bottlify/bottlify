/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The maths library, in the two shapes a compiler emits calls to it.
 *
 * `sin` and friends are ordinary cdecl functions: the double arrives as two
 * stack slots and leaves in ST(0). The `_CI` variants beside them are the same
 * mathematics reached by a different calling convention -- the argument is
 * already on the FPU stack, nothing is on the caller's stack at all, and the
 * result replaces the argument. A compiler picks between them by optimisation
 * setting, not by source code, so a program links whichever half its build
 * chose and the other name never appears.
 *
 * Each is code in the guest's own library (`inguest-math.js`), the x87's
 * instructions under the program's control word, as the runtime computes; a
 * case it leaves to the host -- one msvcrt answers with errno, or a power
 * that is not exact -- comes to the handler here, which answers it with
 * JavaScript's value and sets errno as msvcrt does: EDOM for a NaN out of
 * arguments that were none (a square root or a logarithm of a negative, an
 * arcsine past one, a sine of an infinity), ERANGE for an infinity out of
 * finite ones (a logarithm of zero, an overflow); an underflow sets nothing.
 * `atan`, `tanh` and `exp` answer a NaN with that NaN and EDOM as well
 * (Wine's msvcrt test_math_errors).
 *
 * Both shapes need the FPU seam, so this whole table is conditional on it.
 */

import { guestException } from '../common/raise.js';
import {
    doubleArg, leaveResult, nanOf, readSingle, returningDouble, returningSingle,
} from './float.js';
import { EDOM, ERANGE } from './globals.js';
import { guestEntry, guestExport } from './guest-code.js';
import * as inGuest from './inguest.js';
import * as inGuestMath from './inguest-math.js';
import * as inGuestFloat from './inguest-float.js';
import { COMPILED } from './inguest.calls.js';
import { COMPILED as MATH_CODE } from './inguest-math.calls.js';
import { COMPILED as FLOAT_CODE } from './inguest-float.calls.js';
import { wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

/**
 * div_t div(int numerator, int denominator), and ldiv, its long twin: the
 * quotient in EAX and the remainder in EDX, where a compiler takes an
 * eight-byte structure, from the one `idiv` -- which faults, as the
 * runtime's own does, dividing by zero or INT_MIN by -1.
 *
 *   mov eax, [esp+4]; cdq; idiv dword [esp+8]; ret
 */
/** The exceptions `idiv` raises, as Windows reports them. */
const STATUS_INTEGER_DIVIDE_BY_ZERO = 0xc0000094;
const STATUS_INTEGER_OVERFLOW = 0xc0000095;

const DIVIDE_CODE = Uint8Array.of(0x8b, 0x44, 0x24, 0x04, 0x99, 0xf7, 0x7c, 0x24, 0x08, 0xc3);

/**
 * div and ldiv for a 64-bit process, whose div_t of two ints comes back
 * whole in RAX, the quotient low and the remainder high:
 *
 *     mov eax, ecx
 *     mov ecx, edx
 *     cdq
 *     idiv ecx
 *     shl rdx, 32
 *     mov eax, eax
 *     or rax, rdx
 *     ret
 */
const DIVIDE_LONG = Uint8Array.of(0x89, 0xc8, 0x89, 0xd1, 0x99, 0xf7, 0xf9, 0x48, 0xc1, 0xe2, 0x20,
    0x89, 0xc0, 0x48, 0x09, 0xd0, 0xc3);

/**
 * The double next to x toward y, from its bits: what `_nextafter`'s code
 * hands over, a step past the largest double.
 *
 * @param {number} x @param {number} y
 */
function nextAfter(x, y){
    if (Number.isNaN(x) || Number.isNaN(y))
    {
        return x + y;
    }
    if (x === y)
    {
        return y;
    }
    if (x === 0)
    {
        return y > 0 ? Number.MIN_VALUE : -Number.MIN_VALUE;
    }
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, x);
    const bits = view.getBigUint64(0);
    view.setBigUint64(0, y > x === x > 0 ? bits + 1n : bits - 1n);
    return view.getFloat64(0);
}

/**
 * modff, which a 32-bit msvcrt.dll has not: the fraction, the whole part stored. An infinity,
 * whose fraction is a zero of its sign, and a NaN are the handler's.
 *
 * @param {{ fpu: import('./float.js').FloatHost, guest: import('../common/guest.js').Guest }} host
 */
export const modffEntry = host=>guestEntry(inGuestMath.modff, MATH_CODE.modff, host,
    { noRoom: 0, ...returningSingle(host.fpu, 'float modff(float x, float *whole)', ([bits, out])=>{
        const x = readSingle([bits], 0);
        const whole = Number.isFinite(x) ? Math.trunc(x) : x;
        host.guest.setF32(wholeAddress(out), whole);
        return Number.isNaN(x) ? x : Number.isFinite(x) ? x - whole : Math.sign(x) * 0;
    }) });

/**
 * @typedef {Object} MathHost
 * @property {import('../common/guest.js').Guest} guest  What the handlers and the
 *     routines in the guest read and write, at the process's width: a 64-bit
 *     runtime has the float forms and passes a structure of sixteen bytes by
 *     its address.
 * @property {import('./float.js').FloatHost} fpu
 * @property {(values: Record<string, number>) => void} [setRegisters]
 *     Where `_ftol`'s handler puts EDX; without it `_ftol` is its x86 alone.
 * @property {(code: number) => void} [errno]  The calling thread's errno.
 */

/** MXCSR's exception flags. */
const SSE = Object.freeze({ INVALID: 0x1, ZERO_DIVIDE: 0x4, OVERFLOW: 0x8, INEXACT: 0x20 });

/**
 * The one-argument functions, by name, shared between both calling shapes:
 * what the handler answers for the cases the code hands it.
 *
 * @type {Record<string, (value: number) => number>}
 */
const UNARY = {
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    asin: Math.asin,
    acos: Math.acos,
    atan: Math.atan,
    sinh: Math.sinh,
    cosh: Math.cosh,
    tanh: Math.tanh,
    exp: Math.exp,
    log: Math.log,
    log10: Math.log10,
    sqrt: Math.sqrt,
    fabs: Math.abs,
    floor: Math.floor,
    ceil: Math.ceil,
};

/**
 * The ones whose NaN argument is a domain error, answered with the NaN
 * itself -- its payload kept, as the x87 hands an operand NaN through.
 */
const NAN_IS_DOMAIN = new Set(['atan', 'tanh', 'exp']);

/**
 * The float forms a 64-bit msvcrt exports beside the double ones, which the
 * 32-bit one has not: their arguments and result are floats, rounded so.
 */
const SINGLE_FORMS = ['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh',
    'exp', 'log', 'log10', 'sqrt', 'floor', 'ceil', 'pow', 'atan2', 'fmod'];

/** @type {Record<string, (left: number, right: number) => number>} */
const BINARY = {
    pow: Math.pow,
    atan2: Math.atan2,
    // C's fmod keeps the sign of the dividend, and so does the % operator here.
    fmod: (left, right)=>left % right,
    _hypot: Math.hypot,
    hypot: Math.hypot,
};

/** The code each name is, where two names share one: `hypot` is `_hypot`, `_scalb` `ldexp`. */
const CODE_OF = /** @type {Record<string, string>} */ ({ hypot: '_hypot', _CIhypot: '_CI_hypot',
    _scalb: 'ldexp', _cabs: '_hypot' });

/**
 * J_n(x), the Bessel function of the first kind: the power series where it
 * converges without losing more than a few digits to cancellation, Hankel's
 * asymptotic expansion past that for the first two orders, and the upward
 * recurrence from those two -- stable while the order is below the argument
 * -- for the rest.
 *
 * @param {number} order @param {number} x
 * @returns {number}
 */
export function besselJ(order, x){
    if (!Number.isFinite(x))
    {
        return Number.isNaN(x) ? x : 0;
    }
    const n = Math.abs(order);
    const sign = (order < 0 && n % 2 === 1 ? -1 : 1) * (x < 0 && n % 2 === 1 ? -1 : 1);
    const a = Math.abs(x);
    if (a <= 12 || n > a)
    {
        const half = a / 2;
        let term = 1;
        for (let k = 1; k <= n; k++)
        {
            term *= half / k;
        }
        let sum = term;
        for (let k = 1; k < 200 && Math.abs(term) > Math.abs(sum) * 1e-17; k++)
        {
            term *= -(half * half) / (k * (k + n));
            sum += term;
        }
        return sign * sum;
    }
    if (n > 1)
    {
        /** @type {number} */
        let before = besselJ(0, a);
        /** @type {number} */
        let now = besselJ(1, a);
        for (let k = 1; k < n; k++)
        {
            [before, now] = [now, 2 * k / a * now - before];
        }
        return sign * now;
    }
    const mu = 4 * n * n;
    const z = 8 * a;
    let p = 1;
    let q = 0;
    let term = 1;
    for (let k = 1; k < 40; k++)
    {
        const next = term * (mu - (2 * k - 1) ** 2) / (k * z);
        if (Math.abs(next) > Math.abs(term))
        {
            break;
        }
        term = next;
        if (k % 2 === 1)
        {
            q += (k % 4 === 1 ? 1 : -1) * term;
        }
        else
        {
            p += (k % 4 === 2 ? -1 : 1) * term;
        }
    }
    const chi = a - (n / 2 + 0.25) * Math.PI;
    return sign * Math.sqrt(2 / (Math.PI * a)) * (p * Math.cos(chi) - q * Math.sin(chi));
}

/**
 * @param {MathHost} host
 */
export function createMathFunctions(host){
    const fpu = host.fpu;
    /** The NaN on the FPU's stack, by its words. @param {number} index */
    const stackNaN = index=>nanOf(fpu.getWords?.(index) ?? [0, 0]);

    /**
     * Raises in MXCSR what a 64-bit runtime's own arithmetic would have; the x87 a
     * 32-bit one computes on is left as it is.
     *
     * @param {number} flags
     */
    const raise = flags=>{
        if (host.guest.pointerSize === 8 && fpu.mxcsr && fpu.setMxcsr)
        {
            fpu.setMxcsr(fpu.mxcsr() | flags);
        }
    };

    /**
     * JavaScript's answer, and errno and the exception flags as msvcrt has them for
     * the arguments.
     *
     * @param {number[]} args @param {number} result
     */
    const answer = (args, result)=>{
        if (Number.isNaN(result) && !args.some(Number.isNaN))
        {
            host.errno?.(EDOM);
            raise(SSE.INVALID);
        }
        else if (!Number.isFinite(result) && args.every(Number.isFinite))
        {
            host.errno?.(ERANGE);
            // An infinity of a zero is a pole's, log's and a negative power's.
            raise(args.includes(0) ? SSE.ZERO_DIVIDE : SSE.OVERFLOW | SSE.INEXACT);
        }
        return result;
    };

    /**
     * The handlers the code hands its rare cases to, by export name.
     *
     * @type {Record<string, { convention: string, argBytes?: number, sig?: string,
     *     addresses?: number[], handler: (args: number[]) => number }>}
     */
    const handlers = {};

    /** @param {string} name @param {(value: number) => number} compute */
    const unary = (name, compute)=>(/** @type {number} */ value)=>{
        if (Number.isNaN(value))
        {
            if (NAN_IS_DOMAIN.has(name))
            {
                host.errno?.(EDOM);
            }
            return value;
        }
        return answer([value], compute(value));
    };

    for (const [name, compute] of Object.entries(UNARY))
    {
        const respond = unary(name, compute);
        handlers[name] = returningDouble(fpu, `double ${name}(double x)`,
            args=>respond(doubleArg(args, 0)));

        // The FPU-stack form: one argument, consumed, replaced by the result.
        handlers[`_CI${name}`] = {
            convention: 'cdecl',
            argBytes: 0,
            handler: ()=>{
                const value = fpu.get(0);
                const nan = stackNaN(0);
                fpu.pop();
                leaveResult(fpu, respond(value), nan);
                return 0;
            },
        };
    }

    for (const [name, compute] of Object.entries(BINARY))
    {
        handlers[name] = returningDouble(fpu, `double ${name}(double x, double y)`, args=>{
            const left = doubleArg(args, 0);
            const right = doubleArg(args, 2);
            return answer([left, right], compute(left, right));
        });

        // ST(1) is the left operand and ST(0) the right, because the left was
        // pushed first. Getting these the wrong way round is undetectable for
        // atan2 near the diagonal and wrong everywhere else.
        handlers[`_CI${name}`] = {
            convention: 'cdecl',
            argBytes: 0,
            handler: ()=>{
                const right = fpu.get(0);
                const left = fpu.get(1);
                const nan = stackNaN(1) ?? stackNaN(0);
                fpu.pop();
                fpu.pop();
                leaveResult(fpu, answer([left, right], compute(left, right)), nan);
                return 0;
            },
        };
    }

    // Only an overflow comes here.
    handlers.ldexp = returningDouble(fpu, 'double ldexp(double x, int exp)', args=>{
        const value = doubleArg(args, 0);
        return answer([value], value * Math.pow(2, args[2] | 0));
    });
    handlers._scalb = signed('double _scalb(double x, long exp)', handlers.ldexp);

    /**
     * The magnitude, _hypot of the two parts. The structure is passed by value, its
     * two doubles on the stack where _hypot's two arguments are, so the one code
     * serves both. At 64 bits the bridge follows the structure's address, and
     * no code of _hypot's does.
     */
    const { guest } = host;
    const wide = guest.pointerSize === 8;
    handlers._cabs = { ...handlers._hypot, sig: 'double _cabs(struct _complex z)' };

    // Only a zero comes here, -infinity and ERANGE.
    handlers._logb = returningDouble(fpu, 'double _logb(double x)', args=>{
        const value = doubleArg(args, 0);
        return answer([value], value === 0 ? -Infinity : value);
    });

    // Only a step to an infinity, ERANGE.
    handlers._nextafter = returningDouble(fpu, 'double _nextafter(double x, double y)', args=>{
        const x = doubleArg(args, 0);
        const y = doubleArg(args, 2);
        return answer([x, y], nextAfter(x, y));
    });

    handlers._j0 = returningDouble(fpu, 'double _j0(double x)',
        args=>besselJ(0, doubleArg(args, 0)));
    handlers._j1 = returningDouble(fpu, 'double _j1(double x)',
        args=>besselJ(1, doubleArg(args, 0)));
    handlers._jn = returningDouble(fpu, 'double _jn(int n, double x)',
        args=>besselJ(args[0] | 0, doubleArg(args, 1)));

    // sqrtf and the rest: a 64-bit runtime's, computed as the double form
    // is and rounded to a float, errno as it sets it.
    /** @type {Record<string, ReturnType<typeof returningSingle>>} */
    const singles = {};
    if (wide)
    {
        for (const name of SINGLE_FORMS)
        {
            if (Object.hasOwn(UNARY, name))
            {
                const respond = unary(name, UNARY[/** @type {keyof typeof UNARY} */ (name)]);
                singles[`${name}f`] = returningSingle(fpu, `float ${name}f(float x)`,
                    args=>respond(readSingle(args, 0)));
            }
            else
            {
                const compute = BINARY[name];
                singles[`${name}f`] = returningSingle(
                    fpu, `float ${name}f(float x, float y)`, args=>{
                        const left = readSingle(args, 0);
                        const right = readSingle(args, 1);
                        return answer([left, right], compute(left, right));
                    });
            }
        }
    }
    // logf and expf in the guest (`inguest.js`): the host answers what sets errno or is
    // not normal, as the handler above does.
    if (singles.logf)
    {
        singles.logf = /** @type {any} */ (guestEntry(inGuest.logf, COMPILED.logf, host, singles.logf));
    }
    if (singles.expf)
    {
        singles.expf = /** @type {any} */ (guestEntry(inGuest.expf, COMPILED.expf, host, singles.expf));
    }
    // The float forms of one instruction, or of a few, in the guest too.
    for (const name of /** @type {const} */ (['sinf', 'cosf', 'tanf', 'asinf', 'acosf',
        'atanf', 'atan2f', 'sqrtf', 'floorf', 'ceilf', 'fmodf']))
    {
        if (singles[name])
        {
            singles[name] = /** @type {any} */ (guestEntry(inGuest[name], COMPILED[name], host, singles[name]));
        }
    }
    for (const name of /** @type {const} */ (['sinhf', 'coshf', 'tanhf', 'log10f', 'powf']))
    {
        if (singles[name])
        {
            singles[name] = /** @type {any} */ (guestEntry(inGuestMath[name], MATH_CODE[name], host, singles[name]));
        }
    }

    const floatHost = {
        guest,
        fpu,
        ...host.setRegisters ? { setRegisters: host.setRegisters } : {},
    };

    /** @type {Record<string, ReturnType<typeof guestEntry>>} */
    const inTheGuest = {};
    for (const name of Object.keys(handlers))
    {
        if (name === '_cabs' && wide)
        {
            continue;
        }
        const code = CODE_OF[name] ?? name;
        // Through unknown: the float module exports its tables beside its functions.
        const source = /** @type {Record<string, Function>} */ (inGuestMath)[code]
            ?? /** @type {Record<string, Function>} */ (/** @type {unknown} */ (
                inGuestFloat))[code];
        const compiled = /** @type {Record<string, any>} */ (MATH_CODE)[code]
            ?? /** @type {Record<string, any>} */ (FLOAT_CODE)[code];
        if (source && compiled)
        {
            inTheGuest[name] = guestEntry(source, compiled,
                { ...floatHost, signs: name === '_CIfabs' }, handlers[name]);
        }
    }

    /**
     * Code in the guest's own module (`inguest.js`), so a cast costs a few
     * instructions, not a crossing, and the high half is there.
     */
    const ftol = host.setRegisters
        ? guestEntry(inGuest._ftol, COMPILED._ftol, host) : guestExport(COMPILED._ftol);

    /**
     * lldiv and imaxdiv: sixteen bytes are answered through a pointer the caller passes first,
     * at either width. Zero and an overflow trap as `idiv` does.
     */
    const divideLong = {
        convention: 'cdecl',
        /** @param {number[]} args */
        handler: ([result, low, high, by, byHigh])=>{
            const [n, d] = [[low, high], [by, byHigh]].map(([half, upper])=>
                BigInt.asIntN(64, BigInt(upper >>> 0) << 32n | BigInt(half >>> 0)));
            if (d === 0n)
            {
                throw guestException(STATUS_INTEGER_DIVIDE_BY_ZERO);
            }
            const quotient = n / d;
            if (BigInt.asIntN(64, quotient) !== quotient)
            {
                throw guestException(STATUS_INTEGER_OVERFLOW);
            }
            const at = wholeAddress(result);
            guest.set64(at, quotient);
            guest.set64(at + 8, n - quotient * d);
            return at;
        },
    };

    const { setRegisters } = host;
    /** div and ldiv: the code, and a handler where the host can set EDX. */
    const divide = {
        convention: 'cdecl',
        code: ()=>DIVIDE_CODE,
        long: ()=>DIVIDE_LONG,
        ...setRegisters ? {
            /** @param {number[]} args */
            handler: ([numerator, denominator])=>{
                const n = numerator | 0;
                const d = denominator | 0;
                // What `idiv` raises: a divide fault for zero, and the same
                // fault for INT_MIN by -1, which Windows reports as overflow.
                if (d === 0)
                {
                    throw guestException(STATUS_INTEGER_DIVIDE_BY_ZERO);
                }
                if (n === -0x80000000 && d === -1)
                {
                    throw guestException(STATUS_INTEGER_OVERFLOW);
                }
                const quotient = Math.trunc(n / d);
                setRegisters({ edx: (n - quotient * d) >>> 0 });
                return wholeAddress(quotient);
            },
        } : {},
    };

    return {
        ...handlers,
        ...inTheGuest,
        ...singles,
        frexp: signed(
            'double frexp(double x, int *expptr)',
            guestEntry(inGuestMath.frexp, MATH_CODE.frexp, floatHost)),
        modf: signed(
            'double modf(double x, double *intptr)',
            guestEntry(inGuestMath.modf, MATH_CODE.modf, floatHost)),

        ...wide ? { modff: modffEntry(floatHost) } : {},

        /** In the guest */
        floor: signed('double floor(double x)', guestEntry(inGuest.floor, COMPILED.floor, host)),

        /** In the guest */
        ceil: signed('double ceil(double x)', guestEntry(inGuest.ceil, COMPILED.ceil, host)),

        /** In the guest */
        fabs: signed('double fabs(double x)', guestEntry(inGuest.fabs, COMPILED.fabs,
            { ...host, signs: true })),

        _ftol: ftol,
        _ftol2: ftol,
        _ftol2_sse: ftol,

        div: signed('div_t div(int numerator, int denominator)', divide),
        ldiv: signed('ldiv_t ldiv(long numerator, long denominator)', divide),
        lldiv: signed('lldiv_t *lldiv(lldiv_t *result, __int64 numerator, __int64 denominator)',
            divideLong),
        imaxdiv: signed(
            'imaxdiv_t *imaxdiv(imaxdiv_t *result, intmax_t numerator, intmax_t denominator)',
            divideLong),

        /**
         * In the guest, which reads y's
         * sign bit from its bits (`doubleHigh`); a 64-bit caller passes it in XMM1.
         */
        _copysign: { sig: 'double _copysign(double x, double y)',
            ...guestEntry(inGuestFloat._copysign, FLOAT_CODE._copysign,
                { ...floatHost, signs: true }) },

        /** In the guest */
        _chgsign: signed(
            'double _chgsign(double x)',
            guestEntry(inGuestFloat._chgsign, FLOAT_CODE._chgsign,
                { ...floatHost, signs: true })),
    };
}
