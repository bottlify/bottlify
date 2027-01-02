/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A guest pointer's width: 4 bytes in a 32-bit process, 8 in a 64-bit one,
 * and with it every pointer-sized field a handler lays out -- `char **`
 * arrays, a FILE's `_ptr`, a `SIZE_T`, a `DWORD_PTR` mask.
 *
 * A pointer is a number either way, whole up to 2^53: an 8-byte write puts its
 * upper dword in (zero for an address below 4 GiB), an 8-byte read takes it
 * back. This is the codec for a block put together in a buffer before it is
 * written; a single pointer written into guest memory in place goes through
 * the memory layer's `writePointer`, whose rule is the same.
 */

import { lowDword, wholeAddress } from '../../../system/address.js';
import { highOf } from '../../../system/layout.js';

/**
 * @typedef {Object} PointerWidth
 * @property {4 | 8} size
 * @property {(view: DataView, offset: number, value: number) => void} set
 * @property {(view: DataView, offset: number) => number} get
 * @property {(value: number) => Uint8Array} bytes  one pointer, as memory holds it
 * @property {(values: number[]) => Uint8Array} array  the pointers and a null after them
 * @property {(value: number | bigint) => (number | bigint)[]} quadword
 *     A 64-bit integer passed by value -- a LARGE_INTEGER, a REFERENCE_TIME -- as
 *     the arguments of a call the host makes into the guest: two dwords, low
 *     first, in a 32-bit process; one slot, a bigint the bridge writes whole,
 *     in a 64-bit one. Given as two dwords there, it moved every argument after
 *     it one slot on: an IStream::Seek took its origin for the position's out-
 *     pointer and wrote through address 2.
 * @property {(low: number, high: number) => (number | bigint)[]} pair
 *     Two dwords passed by value as one structure - a POINTL, a SIZE - as `quadword` passes them.
 */

/** @type {Map<number, PointerWidth>} */
const widths = new Map();

/**
 * @param {number} [size]  4 or 8; 4 by default, which is every 32-bit host's
 * @returns {PointerWidth}
 */
export function pointerWidth(size = 4){
    const known = widths.get(size);
    if (known)
    {
        return known;
    }
    if (size !== 4 && size !== 8)
    {
        throw new RangeError(`a pointer is 4 or 8 bytes, not ${size}`);
    }
    /** @type {(view: DataView, offset: number, value: number) => void} */
    const set = size === 8
        ? (view, offset, value)=>{
            view.setUint32(offset, value < 0 ? value >>> 0 : value % 2 ** 32, true);
            view.setUint32(offset + 4, highOf(value, 'ptr'), true);
        }
        : (view, offset, value)=>view.setUint32(offset, value >>> 0, true);
    /** @type {(view: DataView, offset: number) => number} */
    const get = size === 8
        ? (view, offset)=>view.getUint32(offset, true) + view.getUint32(offset + 4, true) * 2 ** 32
        : (view, offset)=>view.getUint32(offset, true);
    /** @type {PointerWidth} */
    const width = {
        size,
        set,
        get,
        bytes: value=>{
            const bytes = new Uint8Array(size);
            set(new DataView(bytes.buffer), 0, value);
            return bytes;
        },
        array: values=>{
            const bytes = new Uint8Array((values.length + 1) * size);
            const view = new DataView(bytes.buffer);
            values.forEach((value, index)=>set(view, index * size, value));
            return bytes;
        },
        quadword: value=>{
            const whole = BigInt.asUintN(64,
                typeof value === 'bigint' ? value : BigInt(Math.trunc(value)));
            return size === 8 ? [whole]
                : [Number(whole & 0xffffffffn), Number(whole >> 32n)];
        },
        pair: (low, high)=>{
            if (size === 4)
            {
                return [low, high]; // cold: a drag's step, or a call passed on
            }
            return [BigInt(high >>> 0) << 32n | BigInt(low >>> 0)]; // cold: the same
        },
    };
    widths.set(size, width);
    return width;
}

/**
 * A pointer argument whole: its low dword, which every handler is given, and
 * the high one a 64-bit call carries beside it (the bridge's `args.high`). A
 * space's image and its data lie past 4 GiB (cork's `spaceLayout`); in a
 * 32-bit process, or a 64-bit one in 4 GiB, the high half is zero and this is
 * the low dword unsigned, and not a sum with zero: V8 has that as a double, made anew each
 * time it is read from where a program's handler keeps it.
 *
 * @param {number[] & { high?: number[] }} args @param {number} index
 */
export const pointerArg = (args, index)=>{
    const high = args.high?.[index];
    const low = lowDword(args[index]);
    return high ? high * 2 ** 32 + low : low;
};

/** The highest address a program may hold on 32-bit Windows, or one not large-address aware. */
const LOW_USER_TOP = 0x7ffeffff;

/**
 * The highest address a process's program may hold, as GetSystemInfo's
 * lpMaximumApplicationAddress and SystemBasicInformation's
 * MaximumUserModeAddress say it: the last byte below the 64 KiB Windows keeps
 * off the top of the user space, its top here being where the process's arena
 * ends - 0xFFFEFFFF for a 4 GiB process, as a large-address-aware program gets
 * on 64-bit Windows - and never below the 32-bit 0x7FFEFFFF.
 *
 * @param {number} top  where the process's memory ends
 */
export const highestUserAddress = top=>Math.max(LOW_USER_TOP, top - 0x10001);

export { lowDword, wholeAddress };

/** Whether a pointer-sized integer handed whole is more than a dword says. @param {any} value */
const pastDword = value=>typeof value === 'bigint' || Math.abs(value) >= 2 ** 32;

/**
 * A count the bridge hands whole (a UINT_PTR of bytes), unsigned: one past a dword is the largest
 * there is, which nothing here has, never its low half.
 *
 * @param {number | bigint} value
 */
export const countOf = value=>(pastDword(value) ? 0xffffffff : lowDword(value));

/**
 * A size the bridge hands whole (`wholeSizes`), as a number: unsigned, one past 2^53 near enough.
 *
 * @param {number | bigint} value
 */
export const sizeOf = value=>wholeAddress(Number(value));

/**
 * A pointer-sized integer of the program's own at `at`, unsigned and whole.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 */
export const numberAt = (guest, at)=>(guest.pointerSize === 8 ? guest.u64(at) : guest.u32(at));

/** A pointer-sized integer's two dwords, the low one first. @param {number | bigint} value */
export const halvesOf = value=>[lowDword(value),
    Number(BigInt.asUintN(64, BigInt(value)) >> 32n)];

/**
 * A LONG_PTR a program gave, as an export answers it to that program: a dword is widened by its
 * sign on the way out, so a number its dword does not say goes as a bigint.
 *
 * @param {number | bigint} value
 */
export const wholeNumber = value=>(value === (lowDword(value) | 0) ? value : BigInt(value));

/**
 * A message's WPARAM and LPARAM as a 64-bit caller passed them, where a dword
 * does not say it: user32 keeps both as dwords, a WPARAM widened as the UINT
 * and an LPARAM as the LONG, so a pointer past 2 GiB in an LPARAM (its high
 * half zero, not its sign's ones) and any value past 4 GiB are carried beside
 * the message, whole, to the procedure that takes it.
 *
 * `r` is the answer the procedure gave, set where the dword it resolved with
 * is not the whole of it, for the sender to answer whole (`wholeAnswer`).
 *
 * A translated message may substitute an address. Its answer still belongs
 * to the original sender, whose parameters must stay unchanged.
 * @typedef {{ w?: bigint, l?: bigint, r?: bigint, reply?: WideParams }} WideParams
 */

/**
 * @param {number | bigint} wLow @param {number} wHigh
 * @param {number | bigint} lLow @param {number} lHigh
 * @returns {WideParams | undefined}  undefined where the dwords say it all
 */
export const wideParams = (wLow, wHigh, lLow, lHigh)=>{
    const w = (wHigh >>> 0) !== 0;
    const l = (lHigh >>> 0) !== ((lowDword(lLow) | 0) < 0 ? 0xffffffff : 0);
    if (!w && !l)
    {
        return undefined;
    }
    /** @param {number | bigint} low @param {number} high */
    const whole = (low, high)=>BigInt(high >>> 0) << 32n | BigInt(lowDword(low));
    return { ...w ? { w: whole(wLow, wHigh) } : {}, ...l ? { l: whole(lLow, lHigh) } : {} };
};

/**
 * An LPARAM the engine holds whole, as a message carries one: its dword, and the whole beside it
 * where the dword's sign does not say it.
 *
 * @param {number | bigint} value
 * @returns {{ lParam: number, wide?: WideParams }}
 */
export const lParamOf = value=>{
    const lParam = lowDword(value) | 0;
    return value === lParam ? { lParam }
        : { lParam, wide: { l: BigInt.asUintN(64, BigInt(value)) } };
};

/**
 * The same of a 64-bit call's arguments (`args.high`, the bridge's); undefined
 * for a 32-bit call, whose dwords are the values.
 *
 * @param {number[] & { high?: number[] }} args @param {number} w @param {number} l
 * @param {boolean} [answered]  the caller answers what the procedure does (a
 *     send): a 64-bit one is given a holder for the answer even where its
 *     parameters need none
 */
export const wideOf = (args, w, l, answered = false)=>(args.high
    ? wideParams(args[w], args.high[w], args[l], args.high[l]) ?? (answered ? {} : undefined)
    : undefined);

/**
 * A message's WPARAM and LPARAM out of a call's arguments: their dwords, and beside them what a
 * 64-bit caller passed that the dwords do not say.
 *
 * @param {number[] & { high?: number[] }} args @param {number} w @param {number} l
 * @returns {{ wParam: number, lParam: number, wide?: WideParams }}
 */
export const messageOf = (args, w, l)=>{
    const wide = wideOf(args, w, l);
    return { wParam: lowDword(args[w]), lParam: lowDword(args[l]), ...wide ? { wide } : {} };
};

/**
 * The arguments of a call one export hands on to another's handler: `values`, those at `from`'s
 * places taken from this call's own, each with its high half as the bridge would hand it.
 *
 * @param {(number | bigint)[]} values @param {number[] & { high?: number[] }} args
 * @param {Record<number, number>} from  a place in `values`, and the place in `args` it is from
 * @returns {number[] & { high?: number[] }}
 */
export const passedOn = (values, args, from)=>{
    const passed = /** @type {number[] & { high?: number[] }} */ (
        values.map((value, at)=>(at in from ? args[from[at]] : value)));
    if (args.high)
    {
        const { high } = args;
        passed.high = values.map((value, at)=>(at in from ? high[from[at]]
            : Number(BigInt.asUintN(64, BigInt(value)) >> 32n)));
    }
    return passed;
};

/**
 * A send's answer for a 64-bit sender: the procedure's whole where it left one
 * that is still the answer's dword, the dword otherwise (the bridge widens it).
 *
 * @param {number | null} result @param {WideParams | undefined} wide
 * @returns {number | bigint | null}
 */
export const wholeAnswer = (result, wide)=>(result !== null && wide?.r !== undefined
    && Number(wide.r & 0xffffffffn) === (result >>> 0) ? wide.r : result);

/**
 * Address supplied by a library in place of LPARAM. A signed LONG would
 * turn addresses from 2 to 4 GiB into negative values on the x64 bridge.
 * @param {number} width @param {number} address @param {WideParams} [original]
 * @returns {WideParams | undefined}
 */
export function addressParams(width, address, original){
    if (width !== 8 || (original?.l === undefined && address < 0x80000000))
    {
        return original;
    }
    return { w: original?.w, l: BigInt(address), reply: original?.reply ?? original };
}

/** @param {WideParams} wide @param {bigint} result */
export function recordAnswer(wide, result){
    (wide.reply ?? wide).r = result;
}

/**
 * A message can carry a full numeric address or its two words from the bridge.
 * A replacement address takes precedence over the original high word.
 * @param {number} value @param {bigint} [saved]
 */
export const carried = (value, saved)=>value >= 2 ** 32 ? BigInt(value)
    : saved !== undefined && Number(saved & 0xffffffffn) === (value >>> 0) ? saved : undefined;

/**
 * What a message carries past its dwords where the engine itself sends an address by its
 * number, one past 4 GiB: with what the caller's own words already say.
 *
 * @param {number} wParam @param {number} lParam @param {WideParams} [said]
 * @returns {WideParams | undefined}
 */
export const addressed = (wParam, lParam, said)=>(wParam < 2 ** 32 && lParam < 2 ** 32 ? said
    : { ...said, ...said ? { reply: said.reply ?? said } : {}, w: carried(wParam, said?.w),
        l: carried(lParam, said?.l) });

/** @param {{ lParam: number, wide?: WideParams }} message */
export const messageAddress = message=>Number(carried(message.lParam, message.wide?.l)
    ?? (message.lParam >>> 0));

/**
 * An argument to a routine of the guest's, as the bridge takes one: an
 * address past 4 GiB a bigint, which goes into its slot whole.
 *
 * @param {number | bigint} value
 */
export const callArgument = value=>(typeof value === 'number' && value >= 2 ** 32
    ? BigInt(value) : value);

/** The same of a WPARAM that is an address. @param {{ wParam: number, wide?: WideParams }} message */
export const messageWord = message=>Number(carried(message.wParam, message.wide?.w)
    ?? (message.wParam >>> 0));

/**
 * @param {{ wParam: number, lParam: number, wide?: WideParams }} message
 * @returns {[number | bigint, number | bigint]}
 */
export const paramsOf = message=>[
    carried(message.wParam, message.wide?.w) ?? (message.wParam >>> 0),
    carried(message.lParam, message.wide?.l) ?? (message.lParam | 0),
];

/**
 * An argument a handler only hands on to a routine of the program's - an
 * enumeration's context, an APC's parameter: the value as a 64-bit caller
 * passed it, a bigint where a dword widened by its type would not be it, and
 * the dword of a 32-bit caller as it is.
 *
 * @param {number[] & { high?: number[] }} args @param {number} index
 * @param {boolean} [signed]  an LPARAM or a LONG_PTR, widened by its sign;
 *     otherwise a pointer or a ULONG_PTR, by zeros
 * @returns {number | bigint}
 */
export const forwarded = (args, index, signed = false)=>{
    const high = args.high?.[index];
    if (high === undefined)
    {
        return args[index];
    }
    const low = lowDword(args[index]);
    const said = signed && (low | 0) < 0 ? 0xffffffff : 0;
    return (high >>> 0) === said ? (signed ? low | 0 : low)
        : BigInt(high >>> 0) << 32n | BigInt(low);
};

/**
 * What another library's export answered its caller here: an address past 4 GiB as it is, all
 * else the dword the bridge would widen. A LONG_PTR comes as a bigint.
 *
 * @param {number | bigint} answer
 */
export const answered = answer=>{
    const whole = typeof answer === 'bigint' ? Number(BigInt.asIntN(64, answer)) : answer;
    return whole >= 2 ** 32 ? whole : whole | 0;
};

/**
 * user32's call on a window's long of a pointer's size: a 64-bit process has it apart from the
 * LONG one, which refuses the procedure, the instance and the parent there.
 *
 * @param {number | undefined} pointerSize @param {'Get' | 'Set'} verb @param {'A' | 'W'} width
 */
export const windowLongCall = (pointerSize, verb, width)=>
    `${verb}WindowLong${pointerSize === 8 ? 'Ptr' : ''}${width}`;
