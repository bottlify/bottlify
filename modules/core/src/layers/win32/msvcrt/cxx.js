/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
import { wholeAddress } from '../common/pointers.js';
import { longName } from './classes.js';

/**
 * Runtime type information, as the compiler laid it out: the object's vtable is
 * preceded by a pointer to a "complete object locator", which names the type
 * and how far into the complete object the subobject sits. `dynamic_cast`,
 * which walks the rest of the graph in an engine's inner loops, runs in the
 * guest (`inguest-rtti.js`).
 *
 * Nothing here is guessed: the layouts below are what the compiler writes, and
 * the field offsets are as fixed as an instruction encoding.
 */

/**
 * Offsets in the complete object locator, 32-bit fields at either width: its
 * signature, the subobject's offset in the complete object, the type
 * descriptor, the class's hierarchy, and - x64's alone - its own offset in the
 * image (`pSelf`), there where the signature is 1.
 */
const LOCATOR = { SIGNATURE: 0, OFFSET: 4, TYPE: 12, HIERARCHY: 16, SELF: 20 };
const SELF_TOLD = 1;
/** The hierarchy's: how many bases, and the array of them. */
const HIERARCHY = { COUNT: 8, BASES: 12 };
/** A base's: its type, and where it sits. */
const BASE = { TYPE: 0, MDISP: 8, PDISP: 12, VDISP: 16 };
/** How far two types' names are compared, as `inguest-rtti.js` has it. */
const NAME_LIMIT = 512;
const NO_RTTI = 'Access violation - no RTTI data!';

/**
 * @typedef {Object} CxxHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(message: string) => void} [abort]  How the runtime stops a
 *           program that has already lost: a pure virtual call has no
 *           continuation that means anything.
 */

/**
 * `_EH_prolog`'s body, as the runtime's: with S the caller's ESP before its
 * call, it leaves -1 at S-8 (no try level yet) and EAX, the handler, at S-12,
 * links a registration record at S-16 into fs:[0], puts the caller's EBP where
 * the return address was and points EBP at it, then returns with ESP at S-16.
 *
 *   push -1; push eax; mov eax, fs:[0]; push eax; mov eax, [esp+12];
 *   mov fs:[0], esp; mov [esp+12], ebp; lea ebp, [esp+12]; push eax; ret
 */
export const EH_PROLOG_CODE = Uint8Array.of(
    0x6a, 0xff, 0x50, 0x64, 0xa1, 0, 0, 0, 0, 0x50, 0x8b, 0x44, 0x24, 0x0c,
    0x64, 0x89, 0x25, 0, 0, 0, 0, 0x89, 0x6c, 0x24, 0x0c, 0x8d, 0x6c, 0x24, 0x0c,
    0x50, 0xc3);

/**
 * `_chkesp`'s body: `ret`. A function built with the stack-frame check (/GZ)
 * calls it after each call through a pointer, with the flags of comparing
 * ESP to the value it saved; the release runtime reports nothing and returns
 * with every register and flag as it found them, EAX -- the result of the
 * call just checked -- among them.
 */
export const CHKESP_CODE = Uint8Array.of(0xc3);

/**
 * @typedef {Object} TypeReaderHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(name: string, message: string) => number} raise
 *           Throws one of the runtime's exceptions into the program.
 * @property {(address: number) => number} [imageBaseOf]  The base of the image it lies in, or 0.
 * @property {(address: number) => boolean} [isMapped]
 */

/**
 * What an object's type information says, read here: `typeid`, a cast to `void *`, and the casts
 * the guest hands over (`inguest-rtti.js`) - one of a reference that fails, and one in an image
 * whose locators do not say where it begins.
 *
 * @param {TypeReaderHost} host
 */
export function createTypeReader(host){
    const { guest } = host;
    const { u32, i32 } = guest;
    const pointer = guest.pointerSize;
    const isMapped = host.isMapped ?? (()=>true);

    /** An object's locator, 0 where it has none: the pointer below its vtable.
     * @param {number} object */
    const locatorOf = object=>{
        const vtable = isMapped(object) ? guest.ptr(object) : 0;
        const locator = vtable !== 0 && isMapped(vtable - pointer)
            ? guest.ptr(vtable - pointer) : 0;
        return locator !== 0 && isMapped(locator) ? locator : 0;
    };

    /**
     * What a locator's words are counted from: nothing for the i386's, which are addresses; for
     * x64's the image's base, which lies as far below the locator as its own offset says, or is
     * the loader's to tell.
     *
     * @param {number} locator
     */
    const imageOf = locator=>(pointer === 4 ? 0
        : u32(locator + LOCATOR.SIGNATURE) === SELF_TOLD ? locator - u32(locator + LOCATOR.SELF)
            : host.imageBaseOf?.(locator) ?? 0);

    /** One type: one address, or one decorated name in two images. @param {number} a
     * @param {number} b */
    const sameType = (a, b)=>{
        const name = 2 * pointer;
        if (a === b)
        {
            return true;
        }
        for (let at = 0; at < NAME_LIMIT; at++)
        {
            const unit = guest.u8(a + name + at);
            if (unit !== guest.u8(b + name + at))
            {
                return false;
            }
            if (unit === 0)
            {
                break;
            }
        }
        return true;
    };

    /** `__RTDynamicCast`, which the guest runs itself but for what it hands over. */
    const cast = (/** @type {number[]} */ [object, delta, , to, isReference])=>{
        if (wholeAddress(object) === 0)
        {
            return 0;
        }
        const subobject = wholeAddress(object) - (delta | 0);
        const locator = locatorOf(subobject);
        if (locator === 0)
        {
            return host.raise('__non_rtti_object', NO_RTTI);
        }
        const image = imageOf(locator);
        const hierarchy = image + u32(locator + LOCATOR.HIERARCHY);
        const bases = image + u32(hierarchy + HIERARCHY.BASES);
        const count = u32(hierarchy + HIERARCHY.COUNT);
        const whole = subobject - i32(locator + LOCATOR.OFFSET);
        for (let index = 0; index < count; index++)
        {
            const base = image + u32(bases + index * 4);
            if (sameType(image + u32(base + BASE.TYPE), wholeAddress(to)))
            {
                const at = whole + i32(base + BASE.MDISP);
                const pdisp = i32(base + BASE.PDISP);
                // A virtual base is found through the object's own table of them.
                return pdisp < 0 ? at : at + pdisp
                    + i32(guest.ptr(whole + pdisp) + i32(base + BASE.VDISP));
            }
        }
        return isReference !== 0 ? host.raise('bad_cast', 'Bad dynamic_cast!') : 0;
    };

    return {
        cast: { handler: cast },
        /** The complete object, the only way two pointers into one are compared for identity.
         * @param {number} object */
        complete: object=>{
            if (wholeAddress(object) === 0)
            {
                return 0;
            }
            const locator = locatorOf(object);
            return locator === 0 ? host.raise('__non_rtti_object', NO_RTTI)
                : object - i32(locator + LOCATOR.OFFSET);
        },
        /** @param {number} object */
        typeOf: object=>{
            if (wholeAddress(object) === 0)
            {
                return host.raise('bad_typeid', 'Attempted a typeid of NULL pointer!');
            }
            const locator = locatorOf(object);
            return locator === 0 ? host.raise('__non_rtti_object', NO_RTTI)
                : imageOf(locator) + u32(locator + LOCATOR.TYPE);
        },
    };
}

/**
 * @param {CxxHost} host
 */
export function createCxxFunctions(host){
    const { guest } = host;
    // A type descriptor's decorated name begins after its vtable pointer and
    // a spare one.
    const typeName = 2 * guest.pointerSize;

    /** @type {Record<string, any>} */
    const table = {
        /**
         * _EH_prolog: the frame setup a function with C++ unwinding calls
         * instead of writing it out, with its handler in EAX. It builds the
         * frame on the caller's own stack and in its EBP, so it runs in the
         * guest (`EH_PROLOG_CODE`): a host handler returns to a stack it
         * left as it found it, and the caller then unwinds through a frame
         * that is not there. It is code of its own, in the module's
         * read-only .text beside the compiled functions, not a variable.
         */
        _EH_prolog: { code: ()=>EH_PROLOG_CODE },

        /**
         * Code in the guest (`CHKESP_CODE`), since a host handler's answer would land
         * in EAX over the checked call's.
         */
        _chkesp: { sig: 'void _chkesp(void)', code: ()=>CHKESP_CODE },

        /**
         * A call through a vtable slot that was never overridden, which happens
         * when a constructor or destructor calls a virtual function on a
         * half-built object. There is no return that means anything: the caller
         * would carry on as though the call had succeeded.
         */
        _purecall: {
            sig: 'void _purecall(void)',
            convention: 'cdecl',
            handler: ()=>{
                host.abort?.('pure virtual function call');
                return 0;
            },
        },

        /**
         * const char *type_info::raw_name() const
         *
         * The decorated name, which lives inside the descriptor itself: a
         * program compares two types by this string, and `typeid(x) == typeid(y)`
         * is a `strcmp` of it. Undecorating is `name()`'s job, not this one's.
         */
        '?raw_name@type_info@@QBEPBDXZ': {
            convention: 'thiscall',
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([self])=>wholeAddress(self) + typeName,
        },
    };
    // raw_name again under the name a 64-bit program imports.
    if (guest.pointerSize === 8)
    {
        table[longName('?raw_name@type_info@@QBEPBDXZ')] = table['?raw_name@type_info@@QBEPBDXZ'];
    }
    return table;
}
