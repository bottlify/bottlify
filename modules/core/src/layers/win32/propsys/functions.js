/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * propsys - the property system's PROPVARIANT helpers: a value read as a
 * number, a boolean or a string whatever type it was stored as, and the
 * small constructors (InitPropVariantFrom*, InitVariantFrom*).
 *
 * The contract is Wine's propsys test, which holds what Windows answers: a
 * number that does not fit the type asked for is
 * HRESULT_FROM_WIN32(ERROR_ARITHMETIC_OVERFLOW); VT_EMPTY reads as zero; a
 * string reads as a number when all of it is one (C's base-0 rules: 0x for
 * hex, a leading 0 for octal); a boolean is true only as VARIANT_TRUE, and
 * a string is one as "true"/"false" in any case or "#TRUE#"/"#FALSE#" in
 * capitals; a GUID as a string is its braced uppercase form.
 */

import { compareGuestBytes, verifyGuestRange } from '../../../system/port.js';
import { parseGuid } from '../../../system/guid.js';
import { VARIANT } from '../common/variant.js';
import { safeArrayLayout } from '../common/safearray.js';

const S_OK = 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_FAIL = 0x80004005 | 0;
const DISP_E_TYPEMISMATCH = 0x80020005 | 0;
/** HRESULT_FROM_WIN32(ERROR_ARITHMETIC_OVERFLOW). */
export const ARITHMETIC_OVERFLOW = 0x80070216 | 0;
/** STRSAFE_E_INSUFFICIENT_BUFFER. */
const INSUFFICIENT_BUFFER = 0x8007007a | 0;

const VT = Object.freeze({ EMPTY: 0, NULL: 1, I2: 2, I4: 3, R4: 4, R8: 5, DATE: 7, BSTR: 8,
    BOOL: 11,
    I1: 16, UI1: 17, UI2: 18, UI4: 19, I8: 20, UI8: 21, INT: 22, UINT: 23, LPSTR: 30, LPWSTR: 31,
    CLSID: 72, VECTOR: 0x1000, ARRAY: 0x2000 });
const VARIANT_TRUE = 0xffff;
/** PROPVAR_COMPARE_FLAGS that change an order here. */
const PVCF_TREATEMPTYASGREATERTHAN = 0x1;
const PVCF_USESTRCMP = 0x2;
const PVCF_USESTRCMPC = 0x4;

/** Each integer type's range, for the conversions to it. */
const RANGE = Object.freeze({
    I16: [-(1n << 15n), (1n << 15n) - 1n], U16: [0n, (1n << 16n) - 1n],
    I32: [-(1n << 31n), (1n << 31n) - 1n], U32: [0n, (1n << 32n) - 1n],
    I64: [-(1n << 63n), (1n << 63n) - 1n], U64: [0n, (1n << 64n) - 1n],
});

/** PROPVARIANT: a VARIANT, as propidlbase.h lays it out. */
const PROPVARIANT = VARIANT;

/**
 * A string read as a whole integer, as strtoll with base 0 reads one, or
 * null when any of it is not.
 *
 * @param {string} text
 * @returns {bigint | null}
 */
export function parseInteger(text){
    const match = /^\s*([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)$/.exec(text);
    if (!match)
    {
        return null;
    }
    const digits = match[2];
    const value = /^0[xX]/.test(digits) ? BigInt(digits)
        : digits.length > 1 && digits[0] === '0' ? BigInt(`0o${digits.slice(1)}`) : BigInt(digits);
    return match[1] === '-' ? -value : value;
}

/**
 * A double rounded to an integer the way a VARIANT conversion rounds one:
 * half to even.
 *
 * @param {number} value
 */
function roundEven(value){
    const floor = Math.floor(value);
    const fraction = value - floor;
    if (fraction > 0.5 || (fraction === 0.5 && floor % 2 !== 0))
    {
        return floor + 1;
    }
    return floor;
}

/**
 * @typedef {Object} PropsysHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} heap
 *     The task allocator's heap: CoTaskMemFree and PropVariantClear free what is made in it.
 * @property {(text: string) => number | Promise<number>} [bstr]  a BSTR holding the text, or 0
 * @property {(address: number, length: number) => number} [byteArrayFrom]
 *     A one-dimensional SAFEARRAY of VT_UI1 from 0 holding the bytes, or 0.
 * @property {(fileTime: number) => number | null | Promise<number | null>} [fileTimeToDate]
 *     The DATE a FILETIME is, as FileTimeToSystemTime and SystemTimeToVariantTime make it,
 *     or null for one they refuse.
 */

/**
 * @param {PropsysHost} host
 */
export function createPropsysFunctions(host){
    const { guest } = host;
    const PV = PROPVARIANT.at(guest.pointerSize);
    const { BOUNDS } = safeArrayLayout(guest.pointerSize);
    /**
     * `length` guest bytes at `from` copied into task memory where they lie, or 0.
     *
     * @param {number} from @param {number} length
     */
    const taskFrom = (from, length)=>{
        const at = host.heap.allocate(Math.max(length, 1));
        if (at !== 0)
        {
            guest.copy(at, from, length);
        }
        return at;
    };
    /** A UTF-16 copy of the text in task memory, or 0. @param {string} text */
    const taskText = text=>{
        const at = host.heap.allocate((text.length + 1) * 2);
        if (at !== 0)
        {
            guest.setText(at, text, true);
        }
        return at;
    };
    /**
     * A record of a type, emptied, the value its caller writes then.
     *
     * @param {number} out @param {number} vt
     */
    const empty = (out, vt)=>{
        guest.fill(out, 0, PV.SIZE);
        guest.set16(out, vt);
    };

    /**
     * What a PROPVARIANT holds, as a number or a string to read one from:
     * null for a type that is neither.
     *
     * @param {number} at
     * @returns {{ integer: bigint } | { real: number } | { string: string | null } | null}
     */
    const valueOf = at=>{
        const vt = guest.u16(at);
        const value = at + PV.value;
        switch (vt)
        {
            case VT.EMPTY:
                return { integer: 0n };
            case VT.I1:
                return { integer: BigInt(guest.i8(value)) };
            case VT.UI1:
                return { integer: BigInt(guest.u8(value)) };
            case VT.I2:
            case VT.BOOL:
                return { integer: BigInt(guest.i16(value)) };
            case VT.UI2:
                return { integer: BigInt(guest.u16(value)) };
            case VT.I4:
            case VT.INT:
                return { integer: BigInt(guest.i32(value)) };
            case VT.UI4:
            case VT.UINT:
                return { integer: BigInt(guest.u32(value)) };
            case VT.I8:
                return { integer: guest.i64(value) };
            case VT.UI8:
                return { integer: guest.u64(value) };
            case VT.R4:
                return { real: guest.f32(value) };
            case VT.R8:
                return { real: guest.f64(value) };
            case VT.LPWSTR:
            case VT.BSTR:
                return { string: guest.optionalText(guest.ptr(at + PV.value), true) };
            case VT.LPSTR:
                return { string: guest.optionalText(guest.ptr(at + PV.value), false) };
            default:
                return null;
        }
    };

    /**
     * A PROPVARIANT as an integer within a range.
     *
     * @param {number} at @param {bigint[]} range
     * @returns {{ hr: number, value: bigint }}
     */
    const integerOf = (at, [low, high])=>{
        const held = valueOf(at);
        /** @type {bigint | null} */
        let value = null;
        if (held && 'integer' in held)
        {
            value = held.integer;
        }
        else if (held && 'real' in held)
        {
            value = Number.isFinite(held.real) ? BigInt(roundEven(held.real)) : null;
            if (value === null)
            {
                return { hr: ARITHMETIC_OVERFLOW, value: 0n };
            }
        }
        else if (held && 'string' in held)
        {
            value = held.string === null ? null : parseInteger(held.string);
        }
        if (value === null)
        {
            return { hr: DISP_E_TYPEMISMATCH, value: 0n };
        }
        if (value < low || value > high)
        {
            return { hr: ARITHMETIC_OVERFLOW, value: 0n };
        }
        return { hr: S_OK, value };
    };

    /**
     * PropVariantTo<integer>(REFPROPVARIANT, <integer> *): the value written
     * only when it converts.
     *
     * @param {string} sig @param {bigint[]} range @param {number} bytes
     */
    const toInteger = (sig, range, bytes)=>({
        sig,
        /** @param {number[]} args */
        handler: ([pv, out])=>{
            if (!pv || !out)
            {
                return E_INVALIDARG;
            }
            const { hr, value } = integerOf(pv, range);
            if (hr === S_OK)
            {
                if (bytes === 8)
                {
                    guest.set64(out, BigInt.asUintN(64, value));
                }
                else
                {
                    const word = Number(BigInt.asUintN(32, value));
                    (bytes === 4 ? guest.set32 : guest.set16)(out, word);
                }
            }
            return hr;
        },
    });

    /**
     * PropVariantTo<integer>WithDefault(REFPROPVARIANT, <integer>): the
     * default on any failure.
     *
     * @param {string} sig @param {bigint[]} range
     */
    const withDefault = (sig, range)=>({
        sig,
        /** @param {number[]} args */
        handler: ([pv, fallback])=>{
            if (!pv)
            {
                return fallback;
            }
            const { hr, value } = integerOf(pv, range);
            return hr === S_OK ? Number(BigInt.asUintN(32, value)) : fallback;
        },
    });

    /**
     * A PROPVARIANT as a boolean, or why not.
     *
     * @param {number} at
     * @returns {{ hr: number, value: boolean }}
     */
    const booleanOf = at=>{
        if (guest.u16(at) === VT.BOOL)
        {
            return { hr: S_OK, value: guest.u16(at + PV.value) === VARIANT_TRUE };
        }
        const held = valueOf(at);
        if (held && 'integer' in held)
        {
            return { hr: S_OK, value: held.integer !== 0n };
        }
        if (held && 'real' in held)
        {
            return { hr: S_OK, value: held.real !== 0 };
        }
        if (held && 'string' in held && held.string !== null)
        {
            const s = held.string;
            if (/^true$/i.test(s) || s === '#TRUE#')
            {
                return { hr: S_OK, value: true };
            }
            if (/^false$/i.test(s) || s === '#FALSE#')
            {
                return { hr: S_OK, value: false };
            }
            const number = parseInteger(s);
            if (number !== null)
            {
                return { hr: S_OK, value: number !== 0n };
            }
        }
        return { hr: DISP_E_TYPEMISMATCH, value: false };
    };

    /**
     * A PROPVARIANT as a string, or why not.
     *
     * @param {number} at
     * @returns {{ hr: number, value: string }}
     */
    const stringOf = at=>{
        const held = valueOf(at);
        if (held && 'string' in held)
        {
            return { hr: S_OK, value: held.string ?? '' };
        }
        if (held && 'integer' in held)
        {
            return { hr: S_OK, value: guest.u16(at) === VT.EMPTY ? '' : held.integer.toString() };
        }
        return { hr: DISP_E_TYPEMISMATCH, value: '' };
    };

    /**
     * A record written once what it holds is made; E_OUTOFMEMORY when that
     * could not be.
     *
     * @param {number} out @param {number} vt @param {number | Promise<number>} made
     * @param {number} [count]  a vector's: its count, then what was made as its elements
     */
    const recordOf = (out, vt, made, count)=>{
        /** @param {number} at */
        const write = at=>{
            if (!at)
            {
                return E_OUTOFMEMORY;
            }
            empty(out, vt);
            if (count === undefined)
            {
                guest.setPtr(out + PV.value, at);
            }
            else
            {
                guest.set32(out + PV.cElems, count);
                guest.setPtr(out + PV.pElems, at);
            }
            return S_OK;
        };
        return typeof made === 'number' ? write(made) : made.then(write);
    };

    /** @param {number} at */
    const isEmpty = at=>{
        const vt = guest.u16(at);
        if (vt === VT.EMPTY || vt === VT.NULL)
        {
            return true;
        }
        if (vt === VT.CLSID)
        {
            return guest.ptr(at + PV.value) === 0;
        }
        if ((vt & VT.VECTOR) !== 0)
        {
            return guest.u32(at + PV.cElems) === 0;
        }
        if ((vt & VT.ARRAY) !== 0)
        {
            const array = guest.ptr(at + PV.value);
            if (array === 0)
            {
                return true;
            }
            const dims = guest.u16(array);
            for (let i = 0; i < dims; i++)
            {
                // Each SAFEARRAYBOUND is a count and a lower bound, 8 bytes.
                if (guest.u32(array + BOUNDS + i * 8) === 0)
                {
                    return true;
                }
            }
            return false;
        }
        return false;
    };

    /** @param {number} a @param {number} b */
    const sign = (a, b)=>(a < b ? -1 : a > b ? 1 : 0);
    /** @type {Map<number, bigint[]>} the range of each integer type, by VT */
    const RANGE_OF = new Map([[VT.I1, [-128n, 127n]], [VT.UI1, [0n, 255n]], [VT.I2, RANGE.I16],
        [VT.UI2, RANGE.U16], [VT.BOOL, RANGE.I16], [VT.I4, RANGE.I32], [VT.INT, RANGE.I32],
        [VT.UI4, RANGE.U32], [VT.UINT, RANGE.U32], [VT.I8, RANGE.I64], [VT.UI8, RANGE.U64]]);

    /**
     * PropVariantCompareEx's order: the second value taken as the first's
     * type, and -1 when it cannot be.
     *
     * @param {number} a @param {number} b @param {number} flags
     */
    const compare = (a, b, flags)=>{
        const emptyA = isEmpty(a);
        const emptyB = isEmpty(b);
        const greater = (flags & PVCF_TREATEMPTYASGREATERTHAN) !== 0;
        if (emptyA || emptyB)
        {
            return emptyA && emptyB ? 0 : emptyA === greater ? 1 : -1;
        }
        const vt = guest.u16(a);
        const range = RANGE_OF.get(vt);
        if (range)
        {
            const left = integerOf(a, range);
            const right = integerOf(b, range);
            return right.hr !== S_OK ? -1 : left.value < right.value ? -1
                : left.value > right.value ? 1 : 0;
        }
        if (vt === VT.R4 || vt === VT.R8)
        {
            const left = valueOf(a);
            const right = valueOf(b);
            const real = (/** @type {any} */ held)=>(held && 'real' in held ? held.real
                : held && 'integer' in held ? Number(held.integer) : null);
            const l = real(left);
            const r = real(right);
            return l === null || r === null ? -1 : sign(l, r);
        }
        if (vt === VT.LPWSTR || vt === VT.LPSTR || vt === VT.BSTR)
        {
            const left = stringOf(a).value;
            const right = stringOf(b);
            if (right.hr !== S_OK)
            {
                return -1;
            }
            const exact = (flags & (PVCF_USESTRCMP | PVCF_USESTRCMPC)) !== 0;
            const l = exact ? left : left.toLowerCase();
            const r = exact ? right.value : right.value.toLowerCase();
            return l < r ? -1 : l > r ? 1 : 0;
        }
        if (vt === VT.CLSID)
        {
            const left = guest.ptr(a + PV.value);
            verifyGuestRange(guest, left, 16);
            if (guest.u16(b) === VT.CLSID)
            {
                return compareGuestBytes(guest.foldBytes, left, guest.ptr(b + PV.value), 16);
            }
            const held = valueOf(b);
            const right = held && 'string' in held && held.string !== null
                ? parseGuid(held.string) : null;
            if (!right)
            {
                return -1;
            }
            for (let i = 0; i < right.length; i++)
            {
                const order = sign(guest.u8(left + i), right[i]);
                if (order)
                {
                    return order;
                }
            }
            return 0;
        }
        if (vt === (VT.VECTOR | VT.UI1) && guest.u16(b) === vt)
        {
            const n = guest.u32(a + PV.cElems);
            const m = guest.u32(b + PV.cElems);
            const left = n ? guest.ptr(a + PV.pElems) : 0;
            const right = m ? guest.ptr(b + PV.pElems) : 0;
            if (n)
            {
                verifyGuestRange(guest, left, n);
            }
            if (m)
            {
                verifyGuestRange(guest, right, m);
            }
            return compareGuestBytes(guest.foldBytes, left, right, Math.min(n, m)) || sign(n, m);
        }
        return -1;
    };

    return {
        PropVariantCompareEx: { sig: 'INT PropVariantCompareEx(REFPROPVARIANT, REFPROPVARIANT, '
                                    + 'PROPVAR_COMPARE_UNIT, PROPVAR_COMPARE_FLAGS)',
        handler: (/** @type {number[]} */ [a, b, , flags])=>compare(a, b, flags) },

        PropVariantToInt16: toInteger(
            'HRESULT PropVariantToInt16(REFPROPVARIANT propvarIn, SHORT *piRet)', RANGE.I16, 2),
        PropVariantToUInt16: toInteger(
            'HRESULT PropVariantToUInt16(REFPROPVARIANT propvarIn, USHORT *puiRet)', RANGE.U16, 2),
        PropVariantToInt32: toInteger(
            'HRESULT PropVariantToInt32(REFPROPVARIANT propvarIn, LONG *plRet)', RANGE.I32, 4),
        PropVariantToUInt32: toInteger(
            'HRESULT PropVariantToUInt32(REFPROPVARIANT propvarIn, ULONG *pulRet)', RANGE.U32, 4),
        PropVariantToInt64: toInteger(
            'HRESULT PropVariantToInt64(REFPROPVARIANT propvarIn, LONGLONG *pllRet)', RANGE.I64, 8),
        PropVariantToUInt64: toInteger(
            'HRESULT PropVariantToUInt64(REFPROPVARIANT propvarIn, ULONGLONG *pullRet)',
            RANGE.U64, 8),
        PropVariantToInt32WithDefault: withDefault('LONG PropVariantToInt32WithDefault('
            + 'REFPROPVARIANT propvarIn, LONG lDefault)', RANGE.I32),
        PropVariantToUInt32WithDefault: withDefault('ULONG PropVariantToUInt32WithDefault('
            + 'REFPROPVARIANT propvarIn, ULONG ulDefault)', RANGE.U32),

        PropVariantToDouble: { sig: 'HRESULT PropVariantToDouble(REFPROPVARIANT, DOUBLE *)',
            handler: (/** @type {number[]} */ [pv, out])=>{
                if (!pv || !out)
                {
                    return E_INVALIDARG;
                }
                const held = valueOf(pv);
                /** @type {number | null} */
                let value = null;
                if (held && 'integer' in held)
                {
                    value = Number(held.integer);
                }
                else if (held && 'real' in held)
                {
                    value = held.real;
                }
                else if (held && 'string' in held && held.string !== null
                && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(held.string))
                {
                    value = Number(held.string);
                }
                if (value === null)
                {
                    return DISP_E_TYPEMISMATCH;
                }
                guest.setF64(out, value);
                return S_OK;
            } },

        /** FALSE on any failure. */
        PropVariantToBoolean: { sig: 'HRESULT PropVariantToBoolean(REFPROPVARIANT, BOOL *)',
            handler: (/** @type {number[]} */ [pv, out])=>{
                if (!pv || !out)
                {
                    return E_INVALIDARG;
                }
                const { hr, value } = booleanOf(pv);
                guest.set32(out, value ? 1 : 0);
                return hr;
            } },
        PropVariantToBooleanWithDefault: {
            sig: 'BOOL PropVariantToBooleanWithDefault(REFPROPVARIANT, '
            + 'BOOL)',
            handler: (/** @type {number[]} */ [pv, fallback])=>{
                if (!pv)
                {
                    return fallback;
                }
                const { hr, value } = booleanOf(pv);
                return hr === S_OK ? (value ? 1 : 0) : fallback;
            },
        },

        /**
         * HRESULT PropVariantToString(REFPROPVARIANT, PWSTR buffer, UINT cch):
         * a string that does not fit is cut to the buffer, NUL-ended, and
         * answered STRSAFE_E_INSUFFICIENT_BUFFER.
         */
        PropVariantToString: { sig: 'HRESULT PropVariantToString(REFPROPVARIANT, PWSTR buffer, '
                                   + 'UINT cch)',
        handler: (/** @type {number[]} */ [pv, buffer, cch])=>{
            if (!pv || !buffer || (cch >>> 0) === 0)
            {
                return E_INVALIDARG;
            }
            const { hr, value } = stringOf(pv);
            if (hr !== S_OK)
            {
                guest.set16(buffer, 0);
                return hr;
            }
            guest.setText(buffer, value, true, cch >>> 0);
            return value.length < (cch >>> 0) ? S_OK : INSUFFICIENT_BUFFER;
        } },
        PropVariantToStringAlloc: { sig: 'HRESULT PropVariantToStringAlloc(REFPROPVARIANT, '
                                        + 'PWSTR *)',
        handler: (/** @type {number[]} */ [pv, out])=>{
            if (!pv || !out)
            {
                return E_INVALIDARG;
            }
            const { hr, value } = stringOf(pv);
            if (hr !== S_OK)
            {
                guest.setPtr(out, 0);
                return hr;
            }
            const copy = taskText(value);
            guest.setPtr(out, copy);
            return copy === 0 ? E_OUTOFMEMORY : S_OK;
        } },

        InitPropVariantFromGUIDAsString: { sig: 'HRESULT InitPropVariantFromGUIDAsString(REFGUID, '
                                               + 'PROPVARIANT *)',
        handler: (/** @type {number[]} */ [guid, out])=>{
            if (!guid)
            {
                return E_FAIL;
            }
            return recordOf(out, VT.LPWSTR, taskText(guest.guid(guid)));
        } },
        InitVariantFromGUIDAsString: { sig: 'HRESULT InitVariantFromGUIDAsString(REFGUID, '
                                           + 'VARIANT *)',
        handler: (/** @type {number[]} */ [guid, out])=>{
            if (!guid)
            {
                return E_FAIL;
            }
            const made = host.bstr?.(guest.guid(guid)) ?? 0;
            return recordOf(out, VT.BSTR, made);
        } },
        InitPropVariantFromBuffer: { sig: 'HRESULT InitPropVariantFromBuffer(const void *, UINT, '
                                         + 'PROPVARIANT *)',
        handler: (/** @type {number[]} */ [data, size, out])=>{
            return recordOf(out, VT.VECTOR | VT.UI1, taskFrom(data, size >>> 0), size >>> 0);
        } },
        InitVariantFromBuffer: { sig: 'HRESULT InitVariantFromBuffer(const void *, UINT, '
                                     + 'VARIANT *)',
        handler: (/** @type {number[]} */ [data, size, out])=>{
            if (size >>> 0)
            {
                verifyGuestRange(guest, data, size >>> 0);
            }
            return recordOf(out, VT.ARRAY | VT.UI1, host.byteArrayFrom?.(data, size >>> 0) ?? 0);
        } },
        InitPropVariantFromCLSID: { sig: 'HRESULT InitPropVariantFromCLSID(REFCLSID, '
                                        + 'PROPVARIANT *)',
        handler: (/** @type {number[]} */ [clsid, out])=>
            recordOf(out, VT.CLSID, taskFrom(clsid, 16)) },
        /**
         * HRESULT InitPropVariantFromStringVector(PCWSTR *strings, ULONG count, PROPVARIANT *):
         * each string copied, the vector a pointer even when it is empty.
         */
        InitPropVariantFromStringVector: {
            sig: 'HRESULT InitPropVariantFromStringVector(PCWSTR *strings, '
            + 'ULONG count, PROPVARIANT *)',
            handler: (/** @type {number[]} */ [strings, count, out])=>{
                const n = count >>> 0;
                const step = guest.pointerSize;
                const vector = host.heap.allocate(Math.max(n * step, 1));
                if (vector === 0)
                {
                    return E_OUTOFMEMORY;
                }
                /** @type {number[]} */
                const copies = [];
                for (let i = 0; i < n; i++)
                {
                    const copy = taskText(guest.wstr(guest.ptr(strings + i * step)));
                    if (copy === 0)
                    {
                        copies.forEach(at=>host.heap.free(at));
                        host.heap.free(vector);
                        return E_OUTOFMEMORY;
                    }
                    copies.push(copy);
                }
                copies.forEach((copy, i)=>guest.setPtr(vector + i * step, copy));
                return recordOf(out, VT.VECTOR | VT.LPWSTR, vector, n);
            },
        },
        /**
         * A
         * FILETIME with no date leaves the VARIANT empty, E_INVALIDARG.
         */
        InitVariantFromFileTime: { sig: 'HRESULT InitVariantFromFileTime(const FILETIME *, '
                                       + 'VARIANT *)',
        handler: (/** @type {number[]} */ [time, out])=>{
            /** @param {number | null} date */
            const write = date=>{
                if (date === null)
                {
                    guest.fill(out, 0, PV.SIZE);
                    return E_INVALIDARG;
                }
                empty(out, VT.DATE);
                guest.setF64(out + PV.value, date);
                return S_OK;
            };
            const date = host.fileTimeToDate?.(time) ?? null;
            return date !== null && typeof date === 'object' ? date.then(write) : write(date);
        } },
    };
}
