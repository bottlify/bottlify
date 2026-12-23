/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An x86-64 call's arguments decoded by their declared kind, one parameter at
 * a time, into what every handler takes: the dwords of the 32-bit signature
 * (`args`) and each slot's high dword beside its first (`args.high`).
 *
 * A function's declaration says what its arguments are beyond a dword
 * (`quadwords`, `floats`, `structs`, `addresses`, `sizes`; the last from the
 * signature comments, system/signature.js); `argumentPlan` turns it into one
 * kind per x64 slot once, at registration, and `readLongArguments` reads each
 * slot as its kind reads: the one place a 64-bit argument is decoded, which
 * the dispatcher, and every test that calls a handler as a 64-bit caller does,
 * goes through.
 */

/**
 * The kinds a slot is read as. `WORD` is a dword the declaration says nothing
 * more of: its slot's low dword with its sign, the high one beside it.
 */
export const ArgumentKind = Object.freeze({
    WORD: 0,
    /** An address: whole where its high half names one past 4 GiB. */
    PTR: 1,
    /** An unsigned pointer-sized size: the largest dword where it is past one. */
    SIZE: 2,
    /** Eight bytes in one slot - an integer or a structure that small: two dwords. */
    QUAD: 3,
    F32: 4,
    F64: 5,
    /** A structure wider than eight bytes: the slot points at the caller's copy. */
    STRUCT: 6,
    /** A signed pointer-sized integer, whole. */
    IPTR: 7,
    /** An unsigned one. */
    UPTR: 8,
});

/**
 * A function's slots, in order: each one's kind, the first of its dwords in
 * the 32-bit signature, and how many those are.
 *
 * @typedef {{ kinds: Uint8Array, word: Uint16Array, words: Uint8Array,
 *     count: number }} ArgumentPlan
 */

/**
 * What a function declares of its arguments (`HostFunction`), its dwords the
 * 32-bit signature's count.
 *
 * @typedef {{ quadwords?: number[] | null, floats?: Record<number, 'f32' | 'f64'> | null,
 *     structs?: Record<number, number> | null, addresses?: number[] | null,
 *     sizes?: number[] | null, numbers?: Record<number, 'iptr' | 'uptr'> | null }} Declared
 */

/**
 * The slots of a signature of `count` dwords, by what it declares: a
 * quadword or a double one slot of two dwords, a structure one slot holding a
 * pointer to it, any other dword a slot of its own.
 *
 * @param {number} count @param {Declared} declared
 * @returns {ArgumentPlan}
 */
export function argumentPlan(count, declared){
    const { quadwords, floats, structs, addresses, sizes, numbers } = declared;
    /** @type {number[][]} */
    const slots = [];
    for (let word = 0; word < count;)
    {
        const float = floats?.[word];
        const struct = structs?.[word];
        const [kind, words] = struct !== undefined ? [ArgumentKind.STRUCT, struct]
            : float === 'f64' ? [ArgumentKind.F64, 2]
                : float === 'f32' ? [ArgumentKind.F32, 1]
                    : quadwords?.includes(word) ? [ArgumentKind.QUAD, 2]
                        : addresses?.includes(word) ? [ArgumentKind.PTR, 1]
                            : sizes?.includes(word) ? [ArgumentKind.SIZE, 1]
                                : numbers?.[word] === 'iptr' ? [ArgumentKind.IPTR, 1]
                                    : numbers?.[word] === 'uptr' ? [ArgumentKind.UPTR, 1]
                                        : [ArgumentKind.WORD, 1];
        slots.push([kind, word, words]);
        word += words;
    }
    return {
        kinds: Uint8Array.from(slots, slot=>slot[0]),
        word: Uint16Array.from(slots, slot=>slot[1]),
        words: Uint8Array.from(slots, slot=>slot[2]),
        count,
    };
}

/** The high halves an address can have: user space ends below 2^53 (and Windows' below 2^47). */
export const ADDRESS_HIGH = 2 ** 21;

/**
 * Where an x86-64 call's first four arguments are when the trap reads them:
 * RCX, RDX -- which the stub keeps in R11 before it spends DX -- R8 and R9.
 */
const REGISTERS = Object.freeze(['rcx', 'r11', 'r8', 'r9']);

/**
 * An address as a slot holds it: whole where its high half names one past
 * 4 GiB, its low dword where the high half is zero, a sign's ones or an
 * integer's leftover - what every handler has always had.
 *
 * @param {number} low @param {number} high
 */
const addressOf = (low, high)=>(high !== 0 && high < ADDRESS_HIGH
    ? high * 2 ** 32 + (low >>> 0) : low | 0);

/**
 * A pointer the bridge follows itself, unsigned: whole past 4 GiB as
 * `addressOf` takes one.
 *
 * @param {number} low  unsigned @param {number} high
 */
const pointerOf = (low, high)=>(high !== 0 && high < ADDRESS_HIGH ? high * 2 ** 32 + low : low);

/**
 * A pointer-sized integer as a slot holds it: a number, or a bigint where a number would drop
 * its low bits (as system/layout.js reads such a field).
 *
 * @param {number} low @param {number} high @param {boolean} signed
 */
const numberOf = (low, high, signed)=>{
    const value = (signed ? high | 0 : high >>> 0) * 2 ** 32 + (low >>> 0);
    return Number.isSafeInteger(value) ? value
        : BigInt(signed ? high | 0 : high >>> 0) << 32n | BigInt(low >>> 0);
};

/**
 * Reads an x86-64 call's arguments as the x64 convention passes them - the
 * first four slots in RCX, RDX (kept in R11), R8 and R9, a float among them in
 * its XMM register, the rest on the stack past the return address and the 32
 * bytes of home space - each slot by its kind (`argumentPlan`), into `args`
 * and its high dwords into `high`. An XMM register and a structure's copy
 * leave `high` as it was: they have no general register's high half.
 *
 * @param {ArgumentPlan} plan
 * @param {{ readReg64(name: string): bigint, readXmm(index: number): ArrayLike<number> }} cpu
 * @param {{ readU32(address: number): number }} memory
 * @param {number} rsp  the trap's RSP, its return address there
 * @param {(number | bigint)[]} args @param {number[]} high
 */
export function readLongArguments(plan, cpu, memory, rsp, args, high){
    const { kinds, word: first, words: sizes, count } = plan;
    for (let slot = 0; slot < kinds.length; slot++)
    {
        const kind = kinds[slot];
        const word = first[slot];
        const words = sizes[slot];
        const stack = rsp + 8 + 0x20 + (slot - 4) * 8;
        if (kind === ArgumentKind.STRUCT)
        {
            // The caller's copy, wherever its address is: a stack lies below
            // 4 GiB, and a copy the caller keeps past it is read there.
            const value = slot < 4 ? cpu.readReg64(REGISTERS[slot]) : null;
            const at = value !== null
                ? pointerOf(Number(BigInt.asUintN(32, value)),
                    Number(BigInt.asUintN(32, value >> 32n)))
                : pointerOf(memory.readU32(stack) >>> 0, memory.readU32(stack + 4) >>> 0);
            for (let k = 0; k < words && word + k < count; k++)
            {
                args[word + k] = at === 0 ? 0 : memory.readU32(at + k * 4) | 0;
            }
            continue;
        }
        let low;
        let upper;
        if (slot < 4 && (kind === ArgumentKind.F32 || kind === ArgumentKind.F64))
        {
            const lanes = cpu.readXmm(slot);
            args[word] = lanes[0] | 0;
            if (words === 2 && word + 1 < count)
            {
                args[word + 1] = lanes[1] | 0;
            }
            continue;
        }
        if (slot < 4)
        {
            const value = cpu.readReg64(REGISTERS[slot]);
            low = Number(BigInt.asIntN(32, value));
            upper = Number(BigInt.asUintN(32, value >> 32n));
        }
        else
        {
            low = memory.readU32(stack) | 0;
            upper = memory.readU32(stack + 4) >>> 0;
        }
        high[word] = upper;
        args[word] = kind === ArgumentKind.PTR ? addressOf(low, upper)
            // A size past a dword is the largest one: a handler clamps, never wraps.
            : kind === ArgumentKind.SIZE && upper !== 0 ? -1
                : kind === ArgumentKind.IPTR || kind === ArgumentKind.UPTR
                    ? numberOf(low, upper, kind === ArgumentKind.IPTR) : low;
        if (words === 2 && word + 1 < count)
        {
            args[word + 1] = upper | 0;
        }
    }
}

/**
 * Makes each declared address argument whole where its high half names an
 * address past 4 GiB: for a caller that lays out `args` and `high` itself, as
 * a test that calls a handler as a 64-bit caller does.
 *
 * @param {number[] | null} addresses @param {any[]} args @param {number[]} high
 */
export const wholeAddresses = (addresses, args, high)=>{
    for (const at of addresses ?? [])
    {
        const upper = high[at];
        if (upper !== 0 && upper < ADDRESS_HIGH)
        {
            args[at] = upper * 2 ** 32 + (args[at] >>> 0);
        }
    }
};

/**
 * The same of each declared pointer-sized integer: the number the slot holds, by its sign.
 *
 * @param {Record<number, 'iptr' | 'uptr'> | null | undefined} numbers
 * @param {any[]} args @param {number[]} high
 */
export const wholeNumbers = (numbers, args, high)=>{
    for (const [at, kind] of Object.entries(numbers ?? {}))
    {
        args[+at] = numberOf(args[+at], high[+at], kind === 'iptr');
    }
};

/** Result kinds whose dword answer RAX takes zero-extended: an address, an unsigned integer. */
const ZERO_EXTENDED = new Set(['pointer', 'ptr', 'u8', 'u16', 'u32']);
/**
 * Result kinds whose dword answer RAX takes by its sign: a signed integer, a
 * handle the host makes up (INVALID_HANDLE_VALUE is -1 whole), a signed
 * pointer-sized integer (LRESULT), and a size - its errors are `(size_t)-1`
 * and `(size_t)-2`, which only a sign-extension makes the quadword a 64-bit
 * caller compares against. `void` answers nothing a caller reads.
 */
const SIGN_EXTENDED = new Set(['i8', 'i16', 'i32', 'handle', 'iptr', 'size', 'void']);

/**
 * Whether RAX takes a function's dword answer zero-extended in a 64-bit
 * process, by the kind of its result (`returns`, a kind of
 * system/signature.js; `'pointer'` the address kind as the specs write it,
 * none a signed dword). A function with guest code declares the type its
 * source does, so that a caller cannot tell which of the two answered. A kind
 * no dword answer places - a float, a quadword, a structure, a misspelling -
 * throws: its answer would be widened by a sign it does not have.
 *
 * @param {{ name?: string, returns?: string }} fn
 */
export function zeroExtendsOf(fn){
    const kind = fn.returns;
    if (kind === undefined || SIGN_EXTENDED.has(kind))
    {
        return false;
    }
    if (ZERO_EXTENDED.has(kind))
    {
        return true;
    }
    throw new Error(`bridge: ${fn.name} returns '${kind}', a kind RAX does not take from a`
        + ' dword answer');
}

/**
 * RAX as a 64-bit call's answer leaves it, as the function's result kind has
 * it (`zeroExtendsOf`): a bigint whole; a quadword answered the 32-bit way,
 * its high half for EDX (`high`), the two halves whole; a zero-extended kind
 * by its low dword, or whole where the handler answered an address past
 * 4 GiB; any other sign-extended, a LONG_PTR past a dword whole.
 *
 * @param {number | bigint} result @param {number | null} high @param {boolean} zeroExtends
 * @returns {bigint}
 */
export function longAnswer(result, high, zeroExtends){
    if (typeof result === 'bigint')
    {
        return BigInt.asUintN(64, result);
    }
    if (high !== null)
    {
        return BigInt(high) << 32n | BigInt(result >>> 0);
    }
    return zeroExtends ? BigInt(unsignedAddress(result))
        : BigInt.asUintN(64, BigInt(signedAnswer(result)));
}

/**
 * An answer of any other kind as RAX takes it: a dword by its sign, a pointer-sized integer past
 * one as the handler answered it.
 *
 * @param {number} result
 */
export const signedAnswer = result=>(Math.abs(result) >= 2 ** 32 && Number.isSafeInteger(result)
    ? result : result | 0);

/**
 * An answer of a zero-extended kind as a number RAX takes: a dword by its low
 * 32 bits, whatever sign it was computed with, and an address past 4 GiB a
 * handler answered whole as it is.
 *
 * @param {number} result
 */
export const unsignedAddress = result=>(result >= 2 ** 32 && result < 2 ** 53 ? result
    : result >>> 0);
