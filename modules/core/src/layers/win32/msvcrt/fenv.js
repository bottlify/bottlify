/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The floating-point environment (`fenv.h`, and `float.h`'s newer calls) over the thread's own
 * control and status words: the x87's and MXCSR in a 32-bit process, MXCSR in a 64-bit one. The
 * flags of both units are one set here, as `_statusfp` reads them. One put back goes to MXCSR:
 * the x87's can be cleared, not set.
 */

import { cdecl } from './cdecl.js';
import { guestException } from '../common/raise.js';
import { wholeAddress } from '../common/pointers.js';
import { EXCEPTIONS, HARDWARE_EXCEPTIONS, RESERVED, loadable, loadableSse, readBack, readBackSse }
    from './inguest-float.js';

/** A call that asks for no memory: one that answers a value, and one whose failure is not zero. */
const plain = (/** @type {string} */ sig, /** @type {(args: number[]) => number} */ handler)=>
    cdecl(sig, handler, 0);
const told = (/** @type {string} */ sig, /** @type {(args: number[]) => number} */ handler)=>
    cdecl(sig, handler, 1);

/** `FE_ALL_EXCEPT`, and the rounding bits, which are `_controlfp`'s. */
const ALL_EXCEPT = 0x1f;
const ROUNDING = 0x300;
const EM_DENORMAL = 0x80000;
const [PC_24, PC_53, IC_AFFINE] = [0x20000, 0x10000, 0x40000];
const DENORMALS = 0x03000000;

/** The words a thread starts under. */
const DEFAULT = { CONTROL: 0x27f, MXCSR: 0x1f80 };

/** What each exception raises when it is unmasked, the first to be raised first. */
const RAISES = [[0x10, 0xc0000090], [0x8, 0xc000008e], [0x4, 0xc0000091], [0x2, 0xc0000093],
    [0x1, 0xc000008f]];

/**
 * `FLT_ROUNDS` by the rounding bits: to nearest, down, up, toward zero.
 */
const FLT_ROUNDS = [1, 3, 2, 0];

/** The exceptions with the denormal one beside the rest, as a `fenv_t` has the six. */
const six = (/** @type {number} */ bits)=>bits & ALL_EXCEPT | (bits & EM_DENORMAL ? 0x20 : 0);
const unpacked = (/** @type {number} */ bits)=>bits & ALL_EXCEPT | (bits & 0x20 ? EM_DENORMAL : 0);

/**
 * How a runtime lays its `fenv_t` words out, of a control or a status word of each unit. Visual
 * C++ 2013's has the exceptions and the rounding, one for both units.
 */
export const PLAIN_ENVIRONMENT = Object.freeze({
    pack: (/** @type {number} */ x87, /** @type {number} */ sse)=>
        (x87 | sse) & (ALL_EXCEPT | ROUNDING),
    unpack: (/** @type {number} */ word)=>[word & (ALL_EXCEPT | ROUNDING),
        word & (ALL_EXCEPT | ROUNDING)],
    /** What of a control word it holds. */
    holds: ALL_EXCEPT | ROUNDING,
});

/**
 * The universal runtime's: what either unit has in the low bits, then the x87's six exceptions
 * and rounding at bits 16 to 23 and SSE's at 24 to 31.
 */
export const UNIVERSAL_ENVIRONMENT = Object.freeze({
    pack(/** @type {number} */ x87, /** @type {number} */ sse){
        const unit = (/** @type {number} */ bits)=>six(bits) | bits & ROUNDING;
        const high = (/** @type {number} */ bits)=>six(bits) | (bits & ROUNDING) >>> 2;
        return (unit(x87) | unit(sse) | high(x87) << 16 | high(sse) << 24
            | (x87 & (PC_24 | PC_53 | IC_AFFINE)) >>> 4 | (sse & DENORMALS) >>> 14) >>> 0;
    },
    unpack(/** @type {number} */ word){
        const unit = (/** @type {number} */ bits)=>unpacked(bits) | (bits & 0xc0) << 2;
        return [unit(word >>> 16) | word << 4 & (PC_24 | PC_53 | IC_AFFINE),
            unit(word >>> 24) | word << 14 & DENORMALS];
    },
    holds: 0xffffffff,
});

/**
 * @param {{ fpu: import('./float.js').FloatHost, guest: import('../common/guest.js').Guest,
 *     environment?: typeof PLAIN_ENVIRONMENT }} host
 * @returns {Record<string, any>}
 */
export function createEnvironmentFunctions({ fpu, guest, environment = UNIVERSAL_ENVIRONMENT }){
    const { controlWord, setControlWord, statusWord, clearExceptions, mxcsr, setMxcsr } = fpu;
    if (!controlWord || !setControlWord || !statusWord || !clearExceptions || !mxcsr || !setMxcsr)
    {
        return {};
    }
    const long = guest.pointerSize === 8;
    const { pack, unpack, holds } = environment;

    /** The units' control words as the runtime reads them, the x87's none at 64 bits. */
    const control = ()=>[long ? 0 : readBack(controlWord()), readBackSse(mxcsr())];
    /** @param {number} x87 @param {number} sse */
    const load = (x87, sse)=>{
        if (!long)
        {
            setControlWord(controlWord() & RESERVED | loadable(x87));
        }
        setMxcsr(mxcsr() & 0x3f | loadableSse(sse));
    };
    const flags = ()=>EXCEPTIONS[(mxcsr() | (long ? 0 : statusWord())) & 0x3f];
    /** @param {number} bits */
    const setFlags = bits=>{
        if (!long)
        {
            clearExceptions();
        }
        setMxcsr(mxcsr() & ~0x3f | HARDWARE_EXCEPTIONS[bits & ALL_EXCEPT
            | (bits & EM_DENORMAL) >>> 14]);
    };
    const rounding = ()=>control()[long ? 1 : 0] & ROUNDING;
    const reset = ()=>{
        if (!long)
        {
            clearExceptions();
            setControlWord(DEFAULT.CONTROL);
        }
        setMxcsr(DEFAULT.MXCSR);
        return 0;
    };

    /** @param {number} at */
    const store = at=>{
        const [x87, sse] = control();
        guest.set32(at, pack(x87, sse));
        guest.set32(at + 4, pack(long ? 0 : flags(), flags()));
        return 0;
    };
    /** Back to what `store` kept; an environment of zeros is the one a thread starts in. */
    const restore = (/** @type {number} */ at)=>{
        const wanted = guest.u32(at);
        const status = guest.u32(at + 4);
        if (wanted === 0 && status === 0)
        {
            return reset();
        }
        const [x87, sse] = control();
        const [x87Wanted, sseWanted] = unpack(wanted);
        load(x87 & ~holds | x87Wanted, sse & ~holds | sseWanted);
        setFlags(unpack(status)[1]);
        return 0;
    };
    /** Sets flags, and raises the first of them that is not masked. @param {number} excepts */
    const raise = excepts=>{
        setFlags(flags() | excepts & ALL_EXCEPT);
        const masks = control()[1];
        const unmasked = RAISES.find(([bit])=>(excepts & bit & ~masks) !== 0);
        if (unmasked)
        {
            throw guestException(unmasked[1]);
        }
        return 0;
    };

    /** @type {Record<string, any>} */
    const table = {
        fegetround: plain('int fegetround(void)', rounding),
        fesetround: told('int fesetround(int round)', ([round])=>{
            if ((round & ~ROUNDING) !== 0)
            {
                return 1;
            }
            const [x87, sse] = control();
            load(x87 & ~ROUNDING | round, sse & ~ROUNDING | round);
            return 0;
        }),
        fetestexcept: plain('int fetestexcept(int excepts)',
            ([excepts])=>flags() & excepts & ALL_EXCEPT),
        feclearexcept: told('int feclearexcept(int excepts)', ([excepts])=>{
            setFlags(flags() & ~(excepts & ALL_EXCEPT));
            return 0;
        }),
        fegetexceptflag: told('int fegetexceptflag(fexcept_t *pstatus, int excepts)',
            ([out, excepts])=>{
                const asked = flags() & excepts & ALL_EXCEPT;
                guest.set32(out, pack(long ? 0 : asked, asked));
                return 0;
            }),
        fesetexceptflag: told('int fesetexceptflag(const fexcept_t *pstatus, int excepts)',
            ([from, excepts])=>{
                const asked = excepts & ALL_EXCEPT;
                if (asked !== 0)
                {
                    setFlags(flags() & ~asked | unpack(guest.u32(from))[1] & asked);
                }
                return 0;
            }),
        fegetenv: told('int fegetenv(fenv_t *penv)', ([out])=>store(out)),
        fesetenv: told('int fesetenv(const fenv_t *penv)', ([from])=>restore(from)),
        /** The environment kept, then no flag set and no exception raised until it is restored. */
        feholdexcept: told('int feholdexcept(fenv_t *penv)', ([out])=>{
            store(out);
            setFlags(0);
            const [x87, sse] = control();
            load(x87 | ALL_EXCEPT, sse | ALL_EXCEPT);
            return 0;
        }),
        feraiseexcept: told('int feraiseexcept(int excepts)', ([excepts])=>raise(excepts)),
        feupdateenv: told('int feupdateenv(const fenv_t *penv)', ([from])=>{
            const raised = flags();
            restore(from);
            return raise(raised);
        }),
        _fpreset: plain('void _fpreset(void)', reset),
        __fpe_flt_rounds: plain('int __fpe_flt_rounds(void)', ()=>FLT_ROUNDS[rounding() >>> 8]),
        // The runtime's maths has no fused forms to turn on.
        _get_FMA3_enable: plain('int _get_FMA3_enable(void)', ()=>0),
        _set_FMA3_enable: plain('int _set_FMA3_enable(int flag)', ()=>0),
    };
    if (long)
    {
        return table;
    }
    /** @param {number[]} words @param {number[]} into */
    const each = (words, into)=>into.forEach((at, unit)=>{
        if (wholeAddress(at) !== 0)
        {
            guest.set32(at, words[unit]);
        }
    });
    return {
        ...table,
        /** Each unit's own control word, changed where its place is given. */
        __control87_2: told('int __control87_2(unsigned int newControl, unsigned int mask, '
            + 'unsigned int *x86_cw, unsigned int *sse2_cw)', ([wanted, mask, x86, sse2])=>{
            const changed = control().map((bits, unit)=>(wholeAddress([x86, sse2][unit]) === 0
                ? bits : bits & ~mask | wanted & mask));
            load(changed[0], changed[1]);
            each(control(), [x86, sse2]);
            return 1;
        }),
        _statusfp2: told('void _statusfp2(unsigned int *px86, unsigned int *pSSE2)',
            ([x86, sse2])=>{
                each([statusWord(), mxcsr()].map(word=>EXCEPTIONS[word & 0x3f]), [x86, sse2]);
                return 0;
            }),
    };
}
