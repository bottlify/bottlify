/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Runtime functions that are code in the guest's own msvcrt rather than
 * handlers on the host: an export whose `code` is these bytes is placed in
 * the module's code section, on pages apart from its variables, is called as
 * any function is, and the translator runs it with the program's own code. A
 * function that calls back into the program -- qsort's comparator -- then
 * makes an ordinary `call`, where a handler had to run the guest from the host
 * once a comparison.
 *
 * Such a function is written once, in JavaScript, marked `@guestCode`
 * (`inguest.js`); the build compiles it to i386 (`scripts/guest-code/`) into
 * a module beside it (`inguest.x86.js`), and `guestEntry` makes the export of
 * the JavaScript and the function's declaration (`inguest.calls.js`): the x86
 * as its code, the JavaScript as its handler -- the reference the x86 is tested
 * against, and the answer wherever a handler is asked for directly.
 *
 * A 64-bit process runs no i386. Where the build also compiled the source to
 * x86-64 (`inguest.x64.js`, under the x64 convention), the export carries
 * that as `long`, bound as `code` is, and a 64-bit process places it; where
 * it did not -- doubles, the x87's words, a pointer the source writes as four
 * bytes -- the export is its handler's trap there.
 */

import { compiledAt } from '../../../system/guest-code.js';
import { isNaNWords, leaveResult, leaveSigned, nanOf, singleNaN, widened } from './float.js';
import { wholeAddress } from '../common/pointers.js';
import { VARIADIC } from './cdecl.js';
import { createGuest } from '../common/guest.js';
import { writeMade } from '../../../system/port.js';
import { argBytesOf } from '../../../system/signature.js';

/** How much of a long copy is read before it is written. */
const MOVE_CHUNK = 0x10000;

/** The helpers that take a float apart, which read no guest memory. */
const FLOAT_BITS = ['floatBits', 'floatOfBits', 'doubleLow', 'doubleHigh', 'low64', 'high64',
    'int64'];
const bitsView = new DataView(new ArrayBuffer(8));
const FLOAT_BIT_HELPERS = {
    /** @param {number} value */
    floatBits: value=>{
        bitsView.setFloat32(0, value, true);
        return bitsView.getUint32(0, true);
    },
    /** @param {number} bits */
    floatOfBits: bits=>{
        bitsView.setUint32(0, bits >>> 0, true);
        return bitsView.getFloat32(0, true);
    },
    /** @param {number} value */
    doubleLow: value=>{
        bitsView.setFloat64(0, value, true);
        return bitsView.getUint32(0, true);
    },
    /** @param {number} value */
    doubleHigh: value=>{
        bitsView.setFloat64(0, value, true);
        return bitsView.getUint32(4, true);
    },
    /** An i64 parameter's low dword (a bigint, as the handler reads it). @param {i64} value */
    low64: value=>Number(BigInt.asUintN(32, BigInt(value))),
    /** Its high dword. @param {i64} value */
    high64: value=>Number(BigInt.asUintN(32, BigInt(value) >> 32n)),
    /** An i64 result of two dwords. @param {number} low @param {number} high */
    int64: (low, high)=>BigInt.asIntN(64, BigInt(high >>> 0) << 32n | BigInt(low >>> 0)),
};

/**
 * The bits a function asks of a NaN it was given, by the argument's words: as a number it has
 * none left in JavaScriptCore. Of two NaNs given, the first's.
 *
 * @param {number[]} args @param {readonly string[]} params
 */
function nanBits(args, params){
    let slot = 0;
    for (const type of params)
    {
        const [low, high] = [args[slot] >>> 0, args[slot + 1] >>> 0];
        if (type === 'f64' ? nanOf([low, high]) : type === 'f32' && singleNaN(low))
        {
            const of = (/** @type {'doubleLow' | 'doubleHigh' | 'floatBits'} */ name,
                /** @type {number} */ bits)=>(/** @type {number} */ value)=>
                (Number.isNaN(value) ? bits : FLOAT_BIT_HELPERS[name](value));
            return type === 'f32' ? { floatBits: of('floatBits', low) }
                : { doubleLow: of('doubleLow', low), doubleHigh: of('doubleHigh', high) };
        }
        slot += type === 'f64' || type === 'i64' ? 2 : type === 'x87' ? 0 : 1;
    }
    return {};
}

/** @typedef {number} i32  A signed 32-bit stack slot, or EAX. */
/** @typedef {number} u32  An unsigned 32-bit stack slot, or EAX (zero-extended into RAX at 64 bits). */
/** @typedef {number} ptr  A pointer: a u32 in the i386, the whole of RAX at 64 bits. */
/** @typedef {number} f64  A double: two stack slots, or ST0 as a result. */
/** @typedef {number} f32  A float: one stack slot, or ST0 as a result. */
/**
 * @typedef {number} f32bits  A float taken as its dword: a stack slot in the
 *     i386, the XMM register of its place read bit for bit at 64 bits.
 */
/** @typedef {number} x87  A double the caller left on the x87 stack, which the callee pops. */
/**
 * @typedef {bigint | number} i64  A 64-bit integer: two stack slots or one
 *     register at 64 bits as a parameter (a bigint here), EDX:EAX or RAX as a
 *     result (a bigint, or a number truncated as `fisttp` truncates).
 */

/** @typedef {import('../../../system/guest-code.js').CompiledGuestCode} CompiledGuestCode */
/** @typedef {import('../../../system/guest-code.js').GuestFunction} GuestFunction */

/**
 * What the binding hands a `code` export: the means to register the trap its code jumps to, and
 * to have a direct jump's displacement filled in where the code lands.
 *
 * @typedef {Object} CodeBuilder
 * @property {(trap: { convention: string, argBytes?: number, sig?: string, handler: Function,
 *     lastError?: boolean, floats?: Record<number, 'f32' | 'f64'>, quadwords?: number[] },
 *     label?: string) => number} register
 *     Answers the trap's address; `label` is what the journal calls it, the export unless given.
 * @property {(at: number, target: number) => void} jump  A jump's four bytes at `at`.
 * @property {string} [runtime]  The C runtime it is for, when not msvcrt.dll.
 */

/**
 * The host's handler of a function the guest's code hands a call to.
 * @typedef {Object} HostFallback
 * @property {number} [argBytes]
 * @property {string} [sig]
 * @property {(args: number[]) => number} [handler]  none where the code hands nothing over
 * @property {number} [noRoom]  The answer where there is no memory for the call.
 * @property {(builder: CodeBuilder | undefined, bits: 32 | 64) => Record<string, number>} [tables]
 *     What each table named holds where the code is placed.
 */

/**
 * The guest as a `@guestCode` function sees it: its memory by address, and
 * a cdecl function pointer to call. Addresses wrap at 2^32 and a store keeps
 * the low bits of its value, as the x86 does.
 *
 * @typedef {Object} Guest
 * @property {(address: number) => number} u8
 * @property {(address: number) => number} i8
 * @property {(address: number) => number} u16
 * @property {(address: number) => number} i16
 * @property {(address: number) => number} u32
 * @property {(address: number) => number} i32
 * @property {(address: number) => number} f32
 * @property {(address: number) => number} f64
 * @property {(value: number) => number} floatBits  the dword of `Math.fround(value)`
 * @property {(bits: number) => number} floatOfBits  the float a dword is
 * @property {(value: number) => number} doubleLow  a double's low dword
 * @property {(value: number) => number} doubleHigh  a double's high dword
 * @property {(value: i64) => number} low64  an i64 parameter's low dword
 * @property {(value: i64) => number} high64  its high dword
 * @property {(low: number, high: number) => bigint} int64  an i64 result of two dwords
 * @property {(address: number, value: number) => void} setU8
 * @property {(address: number, value: number) => void} setU16
 * @property {(address: number, value: number) => void} setU32
 * @property {(address: number, value: number) => void} setF32
 *     Rounded to the nearest float, as `fstp dword` stores it.
 * @property {(address: number, value: number) => void} setF64
 * @property {(destination: number, source: number, count: number) => void} copyUp
 *     Byte by byte from the first, as `rep movsb` copies: a destination just
 *     past the source repeats the source's first bytes.
 * @property {(destination: number, source: number, count: number) => void} copyDown
 *     Byte by byte from the last, as `std; rep movsb` copies.
 * @property {(destination: number, value: number, count: number) => void} fill
 * @property {(address: number) => number} ptr  The pointer at an address: a dword in a
 *     32-bit process, a quadword in a 64-bit one.
 * @property {(address: number, value: number) => void} setPtr  A pointer stored, by the
 *     process's width.
 * @property {() => number} teb  The calling thread's block (TEB): what FS:[0x18]
 *     holds in a 32-bit process, GS:[0x30] in a 64-bit one.
 * @property {() => number} tscLow  The time-stamp counter's low dword, as `rdtsc` reads it.
 * @property {() => number} tscMid  Its bits 20 to 51.
 * @property {(address: number, expected: number, value: number) => number} compareExchange
 *     The dword at the address replaced by the value where it held `expected`,
 *     answering what it held, as `lock cmpxchg` does: the 32-bit kernel's
 *     words that several executors change at once.
 * @property {(address: number, low: number, high: number, nextLow: number,
 *     nextHigh: number) => number} exchangePair
 *     The two dwords at an address of whole eights replaced at once where they held the first
 *     two: 1, else 0, as `lock cmpxchg8b` does.
 * @property {(fn: number, ...args: number[]) => number} call
 * @property {(fn: number, ...args: number[]) => number} callStd
 *     The same of a stdcall function, which pops its arguments itself.
 * @property {() => number} host
 *     The call answered by the host's handler, with the arguments it came
 *     with: only as `return host()`.
 * @property {number} pointerBytes  A pointer's size, 4 or 8: the process's.
 * @property {() => number} controlWord  The x87 control word (`fnstcw`).
 * @property {(word: number) => void} setControlWord  `fldcw`.
 * @property {() => number} statusWord  The x87 status word, the stack's top
 *     left out (`fnstsw`).
 * @property {() => void} clearExceptions  `fnclex`.
 * @property {() => number} mxcsr  SSE's control and status register (`stmxcsr`).
 * @property {(word: number) => void} setMxcsr  `ldmxcsr`.
 */

/** The helpers that are the x87's control and status words, not the guest's memory. */
const X87_WORDS = ['controlWord', 'setControlWord', 'statusWord', 'clearExceptions', 'mxcsr',
    'setMxcsr'];

/**
 * The x87's words as a handler reaches them: through the FPU seam, which
 * the engine's does not offer -- the export there is its code -- and a
 * test's stand-in does.
 *
 * @param {import('./float.js').FloatHost} [fpu]
 */
function x87Words(fpu){
    /** @param {string} name @returns {never} */
    const missing = name=>{
        throw new Error(`guest code: ${name} wants the FPU seam's control and status words`);
    };
    return {
        controlWord: ()=>(fpu?.controlWord ? fpu.controlWord() : missing('controlWord')),
        /** @param {number} word */
        setControlWord: word=>(fpu?.setControlWord ? fpu.setControlWord(word & 0xffff)
            : missing('setControlWord')),
        statusWord: ()=>(fpu?.statusWord ? fpu.statusWord() & 0xc7ff : missing('statusWord')),
        clearExceptions: ()=>(fpu?.clearExceptions ? fpu.clearExceptions()
            : missing('clearExceptions')),
        mxcsr: ()=>(fpu?.mxcsr ? fpu.mxcsr() >>> 0 : missing('mxcsr')),
        /** @param {number} word */
        setMxcsr: word=>(fpu?.setMxcsr ? fpu.setMxcsr(word >>> 0) : missing('setMxcsr')),
    };
}

/**
 * @typedef {Object} GuestHost
 * @property {import('../../../system/port.js').Port} [guest]  The process's view
 *     (`host.guest`), read and written in place at its pointer width: what
 *     win32's libraries hand. Without it, `readMemory` and `writeMemory`.
 * @property {(address: number, length: number) => Uint8Array} [readMemory]
 *     What a library outside win32's view hands (glu's, a test's): the view is
 *     made over it and `writeMemory`.
 * @property {(address: number, bytes: Uint8Array) => void} [writeMemory]  The bytes copied
 *     before it returns: the view writes every scalar from one buffer.
 * @property {(address: number, value: number, length: number) => void} [fillMemory]
 *     A range set to one byte in place, with no buffer of the length made.
 * @property {(fn: number, args: number[]) => number} [call]
 *     A guest function run to its return, synchronously: a test's stand-in.
 *     The engine has none -- running the guest from the host is a wait --
 *     so a function that calls one has no handler, only its x86.
 * @property {() => number} [teb]  The block of the thread whose call is answered.
 * @property {() => number} [tscLow]  The counter a program's `rdtsc` reads, its low dword.
 * @property {() => number} [tscMid]  The same counter's bits 20 to 51.
 * @property {number} [pointerSize]  8 in a 64-bit process, with the two raw
 *     accessors: what `ptr` and `setPtr` move. A view carries its own.
 */

/**
 * The helpers that are the guest's memory, its calls and `host`: all of
 * Guest but the x87's words.
 *
 * @typedef {Omit<Guest, 'controlWord' | 'setControlWord' | 'statusWord' | 'clearExceptions'
 *     | 'mxcsr' | 'setMxcsr' | 'pointerBytes'>} GuestMemory
 */

/**
 * win32's view made over a raw reader and writer, as far as guest code reads
 * and writes through it: its scalars, bytes and fills. No string is read
 * through it: a `@guestCode` function reads its strings a byte at a time.
 *
 * @param {GuestHost} host
 * @returns {import('../common/guest.js').Guest}
 */
function rawView(host){
    const readMemory = /** @type {(address: number, length: number) => Uint8Array} */ (
        host.readMemory);
    const writeMemory = /** @type {(address: number, bytes: Uint8Array) => void} */ (
        host.writeMemory);
    // A scalar written goes through one buffer, its bytes copied out by the
    // write: a handler answering a call that stores a character at a time
    // made two objects a store.
    const scratch = new Uint8Array(4);
    const scratchView = new DataView(scratch.buffer);
    /** @param {number} address @param {number} length */
    const view = (address, length)=>{
        const bytes = readMemory(address, length);
        return new DataView(bytes.buffer, bytes.byteOffset, length);
    };
    /** @returns {never} */
    const noStrings = ()=>{
        throw new Error('guest code: no string is read through raw accessors');
    };
    return createGuest({
        // A copy: this reader is all the host gives, it has no read in place.
        readU8: address=>readMemory(address, 1)[0],
        readU16: address=>view(address, 2).getUint16(0, true),
        readU32: address=>view(address, 4).getUint32(0, true),
        writeU8: (address, value)=>{
            scratch[0] = value;
            writeMemory(address, scratch.subarray(0, 1));
        },
        writeU16: (address, value)=>{
            scratchView.setUint16(0, value, true);
            writeMemory(address, scratch.subarray(0, 2));
        },
        writeU32: (address, value)=>{
            scratchView.setUint32(0, value >>> 0, true);
            writeMemory(address, scratch);
        },
        readBytes: readMemory,
        window: readMemory,
        writeBytes: writeMemory,
        // A chunk at a time where no fill is handed: the count is the
        // program's, and no buffer of it is made on the host.
        fillBytes: host.fillMemory ?? ((address, value, length)=>writeMade(writeMemory, address,
            length, chunk=>void chunk.fill(value & 0xff))),
        scanCString: noStrings,
        scanWideString: noStrings,
    }, host.pointerSize === 8 ? 8 : 4);
}

/**
 * The guest's memory as the helpers read and write it: through the
 * process's view where one is handed, every address wrapped as the code
 * computed it -- a dword in a 32-bit process, as the i386 wraps it; whole in
 * a 64-bit one, past 4 GiB (`ptr`).
 *
 * @param {GuestHost} host
 * @returns {GuestMemory}
 */
export function guestMemory(host){
    const guest = host.guest ?? rawView(host);
    const at = guest.pointerSize === 8 ? wholeAddress
        : (/** @type {number} */ address)=>address >>> 0;
    /**
     * Keep the order of the original loop across faults and a 32-bit wrap.
     * Each piece can be moved by the port, even when it crosses a frame.
     * @param {number} destination @param {number} source @param {number} length
     * @param {boolean} down
     */
    const moveChunks = (destination, source, length, down)=>{
        const wraps = guest.pointerSize === 4;
        for (let done = 0; done < length;)
        {
            const start = down ? length - done - 1 : done;
            let size = Math.min(MOVE_CHUNK, length - done);
            if (wraps)
            {
                const from = (source + start) >>> 0;
                const to = (destination + start) >>> 0;
                size = Math.min(size, down ? Math.min(from, to) + 1
                    : 0x100000000 - Math.max(from, to));
            }
            const offset = down ? length - done - size : done;
            guest.copy(at(destination + offset), at(source + offset), size);
            done += size;
        }
    };
    /** @param {number} address */
    const u8 = address=>guest.u8(at(address));
    /** @param {number} address @param {number} value */
    const setU8 = (address, value)=>guest.set8(at(address), value);
    return {
        u8,
        i8: address=>guest.i8(at(address)),
        u16: address=>guest.u16(at(address)),
        i16: address=>guest.i16(at(address)),
        u32: address=>guest.u32(at(address)),
        i32: address=>guest.i32(at(address)),
        f32: address=>guest.f32(at(address)),
        f64: address=>guest.f64(at(address)),
        ...FLOAT_BIT_HELPERS,
        setU8,
        setU16: (address, value)=>guest.set16(at(address), value),
        setU32: (address, value)=>guest.set32(at(address), value),
        setF32: (address, value)=>guest.setF32(at(address), value),
        setF64: (address, value)=>guest.setF64(at(address), value),
        ptr: address=>guest.ptr(at(address)),
        setPtr: (address, value)=>guest.setPtr(at(address), value),
        teb: ()=>{
            if (!host.teb)
            {
                throw new Error('guest code: no thread\'s block is given here');
            }
            return at(host.teb());
        },
        tscLow: ()=>{
            if (!host.tscLow)
            {
                throw new Error('guest code: no time-stamp counter is given here');
            }
            return host.tscLow() >>> 0;
        },
        tscMid: ()=>{
            if (!host.tscMid)
            {
                throw new Error('guest code: no time-stamp counter is given here');
            }
            return host.tscMid() >>> 0;
        },
        copyUp: (destination, source, count)=>{
            const length = count >>> 0;
            // Apart, or the destination below: a copy of the whole reads the
            // same bytes the ascending one does.
            if ((destination - source >>> 0) >= length)
            {
                moveChunks(destination, source, length, false);
                return;
            }
            for (let i = 0; i < length; i++)
            {
                setU8(destination + i, u8(source + i));
            }
        },
        copyDown: (destination, source, count)=>{
            const length = count >>> 0;
            if ((source - destination >>> 0) >= length)
            {
                moveChunks(destination, source, length, true);
                return;
            }
            for (let i = length - 1; i >= 0; i--)
            {
                setU8(destination + i, u8(source + i));
            }
        },
        fill: (destination, value, count)=>guest.fill(at(destination), value & 0xff, count >>> 0),
        // One thread's reference: the host answers it with nothing else running.
        compareExchange: (address, expected, value)=>{
            const held = guest.u32(at(address));
            if (held === expected >>> 0)
            {
                guest.set32(at(address), value >>> 0);
            }
            return held;
        },
        exchangePair: (address, low, high, nextLow, nextHigh)=>{
            if (guest.u32(at(address)) !== low >>> 0 || guest.u32(at(address + 4)) !== high >>> 0)
            {
                return 0;
            }
            guest.set32(at(address), nextLow >>> 0);
            guest.set32(at(address + 4), nextHigh >>> 0);
            return 1;
        },
        call: (fn, ...args)=>{
            if (!host.call)
            {
                throw new Error('guest code: no guest function can be run from here');
            }
            return host.call(fn, args.map(wholeAddress)) | 0;
        },
        // Who pops the arguments is the x86's business; the answer is the same.
        callStd: (fn, ...args)=>{
            if (!host.call)
            {
                throw new Error('guest code: no guest function can be run from here');
            }
            return host.call(fn, args.map(wholeAddress)) | 0;
        },
        host: ()=>{
            throw new Error('guest code: host() is answered only in a handler with a fallback');
        },
    };
}

/**
 * @typedef {Object} EntryHost
 * @property {import('../../../system/port.js').Port} [guest]  The process's view,
 *     wanted by a function that takes the guest's helpers: win32's libraries
 *     hand it, and its width is the process's.
 * @property {(address: number, length: number) => Uint8Array} [readMemory]
 *     With writeMemory, the same wanted from a library outside win32's view.
 * @property {(address: number, bytes: Uint8Array) => void} [writeMemory]
 * @property {(address: number, value: number, length: number) => void} [fillMemory]
 * @property {import('./float.js').FloatHost} [fpu]
 *     Where a double's result goes and an x87 argument comes from.
 * @property {(values: Record<string, number>) => void} [setRegisters]
 *     Where an i64 result's high half goes.
 * @property {() => number} [teb]  As GuestHost has it.
 * @property {() => number} [tscLow]  The same.
 * @property {() => number} [tscMid]  The same.
 * @property {(fn: number, args: number[]) => number} [call]
 *     A guest function run to its return, synchronously; without it a
 *     function that calls one has no handler.
 * @property {boolean} [signs]  The function changes only a sign, a NaN's too (`leaveSigned`).
 * @property {number} [pointerSize]  8 in a 64-bit process, the `pointerBytes`
 *     its handler runs the source with; absent, the view's, or 4.
 */

/**
 * A function's code at a width, the tables it reads filled from `addresses`.
 *
 * @param {import('../../../system/guest-code.js').GuestFunction} fn @param {4 | 8} pointer
 * @param {Record<string, number>} addresses
 */
export const codeWith = (fn, pointer, addresses)=>{
    const compiled = fn.at(pointer === 8 ? 64 : 32);
    return compiledAt(compiled, 0, 0, Object.fromEntries(
        Object.keys(compiled?.tables ?? {}).map(table=>[table, addresses[table]])));
};

/**
 * An export that is the compiled x86, with no handler: what a
 * function that calls a guest function is, since the engine cannot run the
 * guest from a handler and wait for it.
 *
 * A function that hands some calls to the host (`return host()`) is given
 * the handler it hands them to: its code, bound, jumps to a trap into it.
 *
 * Where the build made x86-64 code from the same source (`wide`), the
 * export has it as `long`, bound the same way, for a 64-bit process to place
 * instead of `code`: its hand-over jumps to the trap with the arguments where
 * the x64 convention passes them, which the bridge's 64-bit trap reads.
 *
 * Either is read as it is bound, when the process's width is loaded. The
 * export is of its handler's signature, where that has one.
 *
 * @param {GuestFunction} compiled
 * @param {HostFallback} [fallback]
 * @returns {{ convention: string, argBytes?: number, sig?: string,
 *     floats?: Record<number, 'f32' | 'f64'>, addresses?: number[], returns?: string,
 *     code: (builder?: CodeBuilder) => Uint8Array,
 *     long?: (builder?: CodeBuilder) => Uint8Array }}
 */
export function guestExport(compiled, fallback){
    const { convention } = compiled;
    const argBytes = compiled.params.reduce((sum, type)=>
        sum + (type === 'f64' || type === 'i64' ? 8 : type === 'x87' ? 0 : 4), 0);
    if (compiled.uses.includes('host') && !fallback?.handler)
    {
        throw new Error('guest code: a function that hands calls to the host wants its handler');
    }
    // Where a 64-bit caller passes the floating-point arguments, for a trap
    // that answers the call: where no x86-64 code was built, and the one the
    // code hands a call over to.
    /** @type {Record<number, 'f32' | 'f64'>} */
    const floats = {};
    /** @type {number[]} An i64's first slot: one argument whole to a 64-bit caller. */
    const quadwords = [];
    /** @type {number[]} A pointer's slot: the address whole to a handler of a 64-bit caller. */
    const addresses = [];
    let word = 0;
    for (const type of compiled.params)
    {
        if (type === 'f64' || type === 'f32')
        {
            floats[word] = type;
        }
        if (type === 'f32bits')
        {
            // A float the handler takes as its dword, out of the same register.
            floats[word] = 'f32';
        }
        if (type === 'i64')
        {
            quadwords.push(word);
        }
        if (type === 'ptr')
        {
            addresses.push(word);
        }
        word += type === 'f64' || type === 'i64' ? 2 : type === 'x87' ? 0 : 1;
    }
    // RAX as the x86-64 code leaves it for the declared type, which the trap
    // has to answer the same: a pointer and an unsigned dword by zeros, a
    // signed one (no `returns`) by its sign. One source, the function's own.
    const returns = compiled.returns === 'ptr' ? 'pointer'
        : compiled.returns === 'u32' ? 'u32' : undefined;
    // A C prototype says all of it, the handler's before the code's own (_ltow runs _itow's);
    // what has none - a method, a routine of the engine's - is declared by the types it was
    // compiled for.
    const sig = fallback?.sig ?? compiled.sig;
    const declared = { ...sig !== undefined ? { sig }
        : { argBytes, ...Object.keys(floats).length > 0 ? { floats } : {},
            ...quadwords.length > 0 ? { quadwords } : {},
            ...addresses.length > 0 ? { addresses } : {} }, ...returns ? { returns } : {} };
    /**
     * A width's code with its jump to the trap filled in, where it has one.
     *
     * @param {32 | 64} bits @param {CodeBuilder} [builder]
     */
    const bound = (bits, builder)=>{
        const record = /** @type {CompiledGuestCode} */ (compiled.at(bits));
        const { host } = record;
        const tables = fallback?.tables?.(builder, bits);
        if (host === undefined || !fallback?.handler)
        {
            return tables ? compiledAt(record, 0, 0, tables) : record.code;
        }
        if (!builder)
        {
            throw new Error('guest code: a function that hands calls to the host is bound with '
                + 'a builder to register its trap');
        }
        // A thiscall function has put `this` on the stack by the time it
        // hands over: the trap finds a stdcall frame. (At 64 bits the
        // convention is one, and `this` is in RCX either way.)
        const trap = builder.register({
            convention: convention === 'thiscall' ? 'stdcall' : convention,
            ...declared, handler: fallback.handler,
            ...fallback.noRoom === undefined ? {} : { noRoom: fallback.noRoom } });
        if (record.code[host - 1] !== MOV_EAX)
        {
            builder.jump(host, trap);
            return tables ? compiledAt({ ...record, host: undefined }, 0, 0, tables)
                : record.code;
        }
        // The address itself, which no placement moves: the trap's stub is the bridge's.
        return compiledAt(record, 0, trap, tables);
    };
    return {
        convention, ...declared,
        code: (/** @type {CodeBuilder | undefined} */ builder)=>bound(32, builder),
        ...compiled.wide ? { long: (/** @type {CodeBuilder | undefined} */ builder)=>
            bound(64, builder) } : {},
    };
}

/**
 * An export that is the compiled x86 and whose handler is the
 * same function in JavaScript, its arguments read off the stack as the x86
 * reads them and its result answered where the x86 leaves it.
 *
 * @param {Function} source  The `@guestCode` function.
 * @param {GuestFunction} compiled
 * @param {EntryHost} host
 * @param {HostFallback} [fallback]  What `return host()` answers with, in the
 *     handler and through the trap the code jumps to.
 * @returns {{ convention: string, argBytes?: number, sig?: string,
 *     floats?: Record<number, 'f32' | 'f64'>, addresses?: number[], returns?: string,
 *     code: (builder?: CodeBuilder) => Uint8Array,
 *     long?: (builder?: CodeBuilder) => Uint8Array, handler: (args: number[]) => number }}
 */
export function guestEntry(source, compiled, host, fallback){
    const { params, returns, uses } = compiled;
    if ((uses.includes('call') || uses.includes('callStd')) && !host.call)
    {
        throw new Error('guest code: a function that calls the guest has no handler here '
            + '(guestExport)');
    }
    const memory = host.guest ?? (host.readMemory && host.writeMemory);
    const memoryUsed = uses.some(use=>use !== 'host' && use !== 'pointerBytes'
        && !X87_WORDS.includes(use) && !FLOAT_BITS.includes(use));
    if (memoryUsed && !memory)
    {
        throw new Error('guest code: a function that reads the guest wants its memory');
    }
    const pointerBytes = (host.pointerSize ?? host.guest?.pointerSize) === 8 ? 8 : 4;
    const words = uses.some(use=>X87_WORDS.includes(use)) ? x87Words(host.fpu) : {};
    const bits = {
        ...uses.some(use=>FLOAT_BITS.includes(use)) ? FLOAT_BIT_HELPERS : {},
        ...uses.includes('pointerBytes') ? { pointerBytes } : {},
    };
    /** @type {Guest | null} */
    const guest = uses.length === 0 ? null : memory
        ? /** @type {Guest} */ ({ ...guestMemory({ ...host, pointerSize: pointerBytes }),
            ...words, ...bits })
        : /** @type {Guest} */ (/** @type {unknown} */ ({ ...words, ...bits,
            host: ()=>{
                throw new Error('guest code: host() is answered only in a handler with a '
                    + 'fallback');
            } }));
    const handsOver = uses.includes('host');
    const onStack = params.filter(type=>type === 'x87').length;
    /** @param {number[]} args */
    const handler = args=>{
        /** @type {(number | bigint)[]} */
        const values = [];
        /** The first NaN given, by its words. @type {import('./float.js').Words | null} */
        let nan = null;
        /** Each NaN given, by its place in `values`. @type {Map<number, import('./float.js').Words>} */
        const nans = new Map();
        const seen = (/** @type {import('./float.js').Words} */ given)=>{
            if (isNaNWords(given))
            {
                nans.set(values.length - 1, given);
                nan ??= nanOf(given);
            }
        };
        let slot = 0;
        let x87 = onStack;
        for (const type of params)
        {
            if (type === 'x87')
            {
                const stack = /** @type {import('./float.js').FloatHost} */ (host.fpu);
                values.push(stack.get(--x87));
                seen(stack.getWords?.(x87) ?? [0, 0]);
            }
            else if (type === 'f64')
            {
                SCRATCH.setUint32(0, args[slot] >>> 0, true);
                SCRATCH.setUint32(4, args[slot + 1] >>> 0, true);
                values.push(SCRATCH.getFloat64(0, true));
                seen([args[slot] >>> 0, args[slot + 1] >>> 0]);
                slot += 2;
            }
            else if (type === 'f32')
            {
                SCRATCH.setUint32(0, args[slot] >>> 0, true);
                values.push(SCRATCH.getFloat32(0, true));
                if (singleNaN(args[slot]))
                {
                    seen(widened(args[slot]));
                }
                slot++;
            }
            else
            {
                values.push(wholeNumber(type, args, slot));
                slot += type === 'i64' ? 2 : 1;
            }
        }
        if (host.signs)
        {
            nans.forEach(([, high], index)=>{
                values[index] = (high & 0x80000000) === 0 ? 1 : -1;
            });
        }
        // A call handed over is the handler's whole, the x87 arguments and
        // the result among it: they are popped only for one answered here.
        let handed = false;
        /** @type {Guest | null} */
        const own = nan && guest ? { ...guest, ...nanBits(args, params) } : guest;
        const over = fallback?.handler;
        const helpers = handsOver && own && over
            ? { ...own, host: ()=>{
                handed = true;
                return over(args);
            } } : own;
        const result = helpers === null ? source(...values) : source(helpers, ...values);
        return handed ? result : answered(result, nan, nans);
    };
    /**
     * A result where the x86 leaves it.
     *
     * @param {any} result @param {import('./float.js').Words | null} nan
     * @param {Map<number, import('./float.js').Words> | null} nans
     */
    const answered = (result, nan, nans)=>{
        for (let i = 0; i < onStack; i++)
        {
            /** @type {import('./float.js').FloatHost} */ (host.fpu).pop();
        }
        switch (returns)
        {
            case 'f64':
            case 'f32':
                if (host.signs && nans?.has(0))
                {
                    leaveSigned(/** @type {import('./float.js').FloatHost} */ (host.fpu),
                        /** @type {import('./float.js').Words} */ (nans.get(0)), result < 0,
                        returns === 'f32');
                    return 0;
                }
                leaveResult(/** @type {import('./float.js').FloatHost} */ (host.fpu), result, nan,
                    returns === 'f32');
                return 0;
            case 'i64':
            {
                const wide = toInt64(result);
                /** @type {(values: Record<string, number>) => void} */ (host.setRegisters)(
                    { edx: Number(BigInt.asUintN(32, wide >> 32n)) });
                return Number(BigInt.asUintN(32, wide));
            }
            case 'void':
                return 0;
            case 'ptr':
                // Past a dword only in a 64-bit process, whose RAX takes a bigint
                // whole (the bridge's `longAnswer`); a number to every other reader.
                return result >= 2 ** 32
                    ? /** @type {number} */ (/** @type {unknown} */ (BigInt(result))) : result;
            default:
                return result;
        }
    };
    if (params.some(type=>type === 'x87' || type === 'f64' || type === 'f32'))
    {
        return { ...guestExport(compiled, fallback), handler };
    }
    // With no float among them there is no NaN to carry: nothing is made a call. The list is
    // read out as the call is made, and may be the next call's by the time it returns.
    /** @type {(number | bigint)[]} */
    const values = [];
    /** The call that `host()` hands over, and whether it did. */
    let given = /** @type {number[]} */ ([]);
    let handed = false;
    const over = fallback?.handler;
    const helpers = handsOver && guest && over ? { ...guest, host: ()=>{
        const answer = over(given);
        handed = true;
        return answer;
    } } : guest;
    /** @param {number[]} args */
    const whole = args=>{
        for (let i = 0, slot = 0; i < params.length; i++)
        {
            values[i] = wholeNumber(params[i], args, slot);
            slot += params[i] === 'i64' ? 2 : 1;
        }
        given = args;
        handed = false;
        const result = helpers === null ? source(...values) : source(helpers, ...values);
        return handed ? result : answered(result, null, null);
    };
    return { ...guestExport(compiled, fallback), handler: whole };
}

/**
 * An argument that is no float, from its place in the 32-bit signature.
 *
 * @param {string} type @param {number[]} args @param {number} slot
 */
function wholeNumber(type, args, slot){
    if (type === 'i64')
    {
        return BigInt.asIntN(64, BigInt(args[slot + 1] >>> 0) << 32n | BigInt(args[slot] >>> 0));
    }
    // An address is whole from a 64-bit caller (the spec's `addresses`).
    return type === 'i32' ? args[slot] | 0
        : type === 'ptr' && args[slot] >= 2 ** 32 ? args[slot] : args[slot] >>> 0;
}

/** A builder for code that comes `length` bytes after where it builds: its jumps lie so much on.
 * @param {CodeBuilder | undefined} builder @param {number} length
 * @returns {CodeBuilder | undefined} */
// cold: as a library is placed.
const after = (builder, length)=>(builder ? buildingAfter(builder, length) : undefined);
/** cold: as a library is placed. @param {CodeBuilder} builder @param {number} length */
const buildingAfter = (builder, length)=>({ register: builder.register, // cold: as it says
    jump: (/** @type {number} */ at, /** @type {number} */ target)=>
        builder.jump(at + length, target), runtime: builder.runtime });

/**
 * A cdecl function whose arguments end in `...`, as code in the guest: its
 * `v` form's code, called with the address of the first variadic slot as the
 * `va_list` after the fixed arguments, by a few instructions before it.
 *
 *     lea eax, [esp + 4 + 4 * fixed]      ; the first slot past them
 *     push eax
 *     push dword [esp + 4 + 4 * fixed]    ; `fixed` times: the last one first
 *     call form
 *     add esp, 4 + 4 * fixed
 *     ret
 *   form:                                 ; the v form's code
 *
 * A call the form hands to the host reaches the form's handler with a frame
 * of its own, whose return is to the `add` above. `own` is the function's
 * spec as it was: its signature and its handler, the reference the code is held to.
 *
 * Where the form has x86-64 code (`long`), so has the function: the four
 * argument registers put in the home space the caller left above the return
 * address, where the slots after them already are -- a 64-bit `va_list` is
 * those slots in order -- and the address of the first past the fixed ones
 * the form's next argument, in the register that takes it.
 *
 *     mov [rsp + 8], rcx ... mov [rsp + 32], r9
 *     lea r8 / r9, [rsp + 8 + 8 * fixed]   ; fixed 2 or 3
 *     sub rsp, 40                          ; home space for the form, RSP aligned
 *     call form
 *     add rsp, 40
 *     ret
 *   form:                                  ; the v form's x86-64
 *
 * @param {number} fixed  the arguments before `...`
 * @param {{ code: Uint8Array | ((builder?: CodeBuilder) => Uint8Array),
 *     long?: (builder?: CodeBuilder) => Uint8Array }} form
 * @param {{ argBytes?: number, sig?: string, handler: (args: number[]) => number }} own
 */
export function variadicEntry(fixed, form, own){
    const reach = 4 + 4 * fixed;
    const head = [0x8d, 0x44, 0x24, reach, 0x50];
    for (let i = 0; i < fixed; i++)
    {
        head.push(0xff, 0x74, 0x24, reach);
    }
    // The form follows the `add` and the `ret`: four bytes past the call.
    head.push(0xe8, 4, 0, 0, 0, 0x83, 0xc4, reach, 0xc3);
    /**
     * The head, then the form's code, its jumps to its trap counted from
     * where it lies here.
     *
     * @param {number[]} before
     * @param {Uint8Array | ((builder?: CodeBuilder) => Uint8Array)} body
     * @param {CodeBuilder} [builder]
     */
    const joined = (before, body, builder)=>{
        const shifted = after(builder, before.length);
        const rest = typeof body === 'function' ? body(shifted) : body;
        const bytes = new Uint8Array(before.length + rest.length);
        bytes.set(before);
        bytes.set(rest, before.length);
        return bytes;
    };
    const { long } = form;
    if (long !== undefined && fixed !== 2 && fixed !== 3)
    {
        throw new Error(`guest code: a variadic function of ${fixed} fixed arguments has no `
            + 'x86-64 head');
    }
    // r8 for a va_list after two, r9 after three: the ModRM's reg field.
    const listReg = fixed === 2 ? 0x44 : 0x4c;
    const longHead = [
        0x48, 0x89, 0x4c, 0x24, 0x08,                       // mov [rsp+8], rcx
        0x48, 0x89, 0x54, 0x24, 0x10,                       // mov [rsp+16], rdx
        0x4c, 0x89, 0x44, 0x24, 0x18,                       // mov [rsp+24], r8
        0x4c, 0x89, 0x4c, 0x24, 0x20,                       // mov [rsp+32], r9
        0x4c, 0x8d, listReg, 0x24, 8 + 8 * fixed,           // lea r8/r9, [rsp+8+8*fixed]
        0x48, 0x83, 0xec, 0x28,                             // sub rsp, 40
        0xe8, 5, 0, 0, 0,                                   // call form
        0x48, 0x83, 0xc4, 0x28,                             // add rsp, 40
        0xc3,                                               // ret
    ];
    return { ...own.sig === undefined ? {} : { sig: own.sig }, convention: 'cdecl',
        argBytes: argBytesOf(own), handler: own.handler, [VARIADIC]: /** @type {any} */ (own)[VARIADIC],
        code: (/** @type {CodeBuilder | undefined} */ builder)=>joined(head, form.code, builder),
        ...long ? { long: (/** @type {CodeBuilder | undefined} */ builder)=>
            joined(longHead, long, builder) } : {} };
}

/**
 * A 32-bit runtime's SSE2 entry (`__libm_sse2_sin`), argument and answer in
 * XMM0, as code in the guest: a cdecl function of one double that answers in
 * ST0 -- the x87 form's code -- called by a few instructions before it.
 *
 *     sub esp, 8
 *     movsd [esp], xmm0      ; the argument, where a cdecl callee reads it
 *     call form
 *     fstp qword [esp]       ; the answer off the x87 stack
 *     movsd xmm0, [esp]
 *     add esp, 8
 *     ret
 *   form:                    ; the cdecl function's code
 *
 * Only for a function whose x87 instructions answer the same at every
 * precision the program may have set: `fsin` and `fcos` round as they are,
 * where an `fmul` would round to the 24 bits a Direct3D program sets and the
 * SSE2 entry computes in a double's 53. A call the form hands over reaches
 * its handler with a frame of its own, as `variadicEntry`'s does. `own` is
 * the entry's handler as it was: the trap where no code is placed, and the
 * reference the code is held to. A 64-bit runtime has no such entry.
 *
 * @param {{ code: (builder?: CodeBuilder) => Uint8Array }} form
 * @param {{ convention: string, argBytes?: number, sig?: string, handler: (args: number[]) =>
 *     number }} own
 */
export function xmmEntry(form, own){
    const head = [
        0x83, 0xec, 0x08,                   // sub esp, 8
        0xf2, 0x0f, 0x11, 0x04, 0x24,       // movsd [esp], xmm0
        0xe8, 12, 0, 0, 0,                  // call form: past the twelve bytes below
        0xdd, 0x1c, 0x24,                   // fstp qword [esp]
        0xf2, 0x0f, 0x10, 0x04, 0x24,       // movsd xmm0, [esp]
        0x83, 0xc4, 0x08,                   // add esp, 8
        0xc3,                               // ret
    ];
    return { ...own,
        code: (/** @type {CodeBuilder | undefined} */ builder)=>{
            const shifted = after(builder, head.length);
            const body = form.code(shifted);
            const bytes = new Uint8Array(head.length + body.length);
            bytes.set(head);
            bytes.set(body, head.length);
            return bytes;
        } };
}

/**
 * A function of one double whose code reads it as its two halves, integers
 * (`_fpclass`: a signalling NaN is a NaN its bits say, which a double held on
 * the way would quiet), for a 64-bit caller, who passes the double in XMM0:
 * the halves put where the x86-64 code reads its two arguments, by three
 * instructions before it.
 *
 *     movq rcx, xmm0         ; the low half, read as ECX
 *     mov rdx, rcx
 *     shr rdx, 32            ; the high half
 *   form:                    ; the code of (low, high)
 *
 * Nothing of the stack moves and no register a caller keeps changes: a leaf
 * still, where its form is one.
 *
 * @template {{ long?: (builder?: CodeBuilder) => Uint8Array }} T
 * @param {T} form  The export as `guestEntry` made it, its `long` the code of (low, high).
 * @returns {T}
 */
export function halvesEntry(form){
    const { long } = form;
    if (long === undefined)
    {
        throw new Error('guest code: a function of a double\'s halves has no x86-64 code');
    }
    const head = [
        0x66, 0x48, 0x0f, 0x7e, 0xc1,       // movq rcx, xmm0
        0x48, 0x89, 0xca,                   // mov rdx, rcx
        0x48, 0xc1, 0xea, 0x20,             // shr rdx, 32
    ];
    return { ...form,
        long: (/** @type {CodeBuilder | undefined} */ builder)=>{
            const shifted = after(builder, head.length);
            const body = long(shifted);
            const bytes = new Uint8Array(head.length + body.length);
            bytes.set(head);
            bytes.set(body, head.length);
            return bytes;
        } };
}

/** `mov eax, imm32`: a hand-over that jumps through EAX to the trap's address. */
const MOV_EAX = 0xb8;

/** Where a double's or a float's argument slots are put together. */
const SCRATCH = new DataView(new ArrayBuffer(8));

/**
 * An i64 result as the x86 makes it: an integer as it is, a double truncated
 * toward zero, and NaN or a double out of range the integer indefinite, which
 * `fisttp` stores.
 *
 * @param {number | bigint} value  a bigint (`int64`) as it is
 */
function toInt64(value){
    if (typeof value === 'bigint')
    {
        return BigInt.asIntN(64, value);
    }
    const truncated = Math.trunc(value);
    if (!Number.isFinite(truncated) || truncated >= 2 ** 63 || truncated < -(2 ** 63))
    {
        return -(2n ** 63n);
    }
    return BigInt(truncated);
}

/** @typedef {import('../../../system/guest-code.js').FaultStretch} FaultStretch */
/**
 * Bytes, a label, a jump to one, or where such a stretch begins, going on at a label, or ends.
 *
 * @typedef {number[] | string | { jump: number[], to: string, short?: boolean }
 *     | { faults: FaultStretch['heard'], to: string, args: number }
 *     | { faults: null }} Piece
 */

/**
 * A few instructions and the labels between them, assembled with every jump's
 * displacement filled in. The stretches, if any, are the code's `faults`.
 *
 * @param {Piece[]} pieces
 * @returns {Uint8Array & { faults?: FaultStretch[] }}
 */
export function assemble(pieces){
    /** @type {Map<string, number>} */
    const labels = new Map();
    let at = 0;
    for (const piece of pieces)
    {
        if (typeof piece === 'string')
        {
            labels.set(piece, at);
        }
        else if (Array.isArray(piece))
        {
            at += piece.length;
        }
        else if ('jump' in piece)
        {
            at += piece.jump.length + (piece.short ? 1 : 4);
        }
    }
    const labelled = (/** @type {string} */ to)=>{
        const target = labels.get(to);
        if (target === undefined)
        {
            throw new Error(`assemble: no label ${to}`);
        }
        return target;
    };
    /** @type {number[]} */
    const out = [];
    /** @type {FaultStretch[]} */
    const faults = [];
    for (const piece of pieces)
    {
        if (typeof piece === 'string')
        {
            continue;
        }
        if (Array.isArray(piece))
        {
            out.push(...piece);
            continue;
        }
        if ('faults' in piece)
        {
            const open = faults.at(-1);
            if (open)
            {
                open.to = Math.min(open.to, out.length);
            }
            if (piece.faults !== null)
            {
                faults.push({ from: out.length, to: at, at: labelled(piece.to),
                    args: piece.args, heard: piece.faults });
            }
            continue;
        }
        const target = labelled(piece.to);
        out.push(...piece.jump);
        const rel = target - (out.length + (piece.short ? 1 : 4));
        if (piece.short)
        {
            if (rel < -128 || rel > 127)
            {
                throw new Error(`assemble: ${piece.to} is out of a short jump's reach`);
            }
            out.push(rel & 0xff);
        }
        else
        {
            out.push(rel & 0xff, rel >>> 8 & 0xff, rel >>> 16 & 0xff, rel >>> 24 & 0xff);
        }
    }
    const code = Uint8Array.from(out);
    return faults.length === 0 ? code : Object.assign(code, { faults });
}
