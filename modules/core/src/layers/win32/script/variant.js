/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * VARIANTs in guest memory, read as script values and written from them:
 * the layout of the 32-bit VARIANT, SAFEARRAY, BSTR and DECIMAL, and who
 * owns what each holds.
 *
 * Reading a VARIANT the guest handed over (`owned`) takes what it holds: a
 * BSTR is read and freed, a SAFEARRAY read and destroyed, an interface's
 * reference passed on to the object that wraps it. Reading one that is
 * only lent (an argument, an element of an array about to be destroyed)
 * copies what it holds and takes a reference of its own. Writing a value
 * gives the VARIANT whatever it holds -- a new BSTR, a new SAFEARRAY, an
 * interface with a reference -- for its receiver to clear with
 * VariantClear.
 *
 * Interfaces are not this file's: a dispatch pointer is turned into a value
 * and a value into a pointer by the {@link InterfaceCodec} it is given.
 *
 * @typedef {import('./values.js').Value} Value
 */

import {
    VT_ARRAY, VT_BOOL, VT_BSTR, VT_BYREF, VT_CY, VT_DATE, VT_DECIMAL, VT_DISPATCH, VT_EMPTY,
    VT_ERROR, VT_I1, VT_I2, VT_I4, VT_I8, VT_INT, VT_NULL, VT_R4, VT_R8, VT_TYPEMASK, VT_UI1,
    VT_UI2, VT_UI4, VT_UI8, VT_UINT, VT_UNKNOWN, VT_VARIANT,
} from '../oleaut32/vartypes.js';
import { ExternalError } from './external.js';
import { ForeignValue, NOTHING, arrayValue, dateValue, errorValue } from './values.js';
import { VARIANT } from '../common/variant.js';
import { safeArrayLayout } from '../common/safearray.js';
import { wholeAddress } from '../../../system/address.js';

/** A VARIANT's size in a process whose pointers are `pointerSize` bytes: 16, or 24. */
export const variantSize = (/** @type {number} */ pointerSize)=>VARIANT.at(pointerSize).SIZE;
const E_OUTOFMEMORY = 0x8007000e | 0;
const VARIANT_TRUE = 0xffff;

/**
 * What a script engine needs of the guest to reach its COM objects. The
 * embedder supplies it; nothing in the runtime calls the bridge itself.
 *
 * @typedef {Object} GuestCom
 * @property {(entry: number, args: number[], thread?: unknown) => number | Promise<number>} call
 *     Calls a guest stdcall function on a thread; a method takes its `this`
 *     first.
 * @property {() => unknown} [callerThread]  The thread whose call into the
 *     engine is being answered, read when the call arrives.
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(bytes: number) => number} allocate  Scratch memory the guest can
 *     read and write; 0 when there is none.
 * @property {(address: number) => void} free
 * @property {(name: string, args: number[]) => number | Promise<number>} oleaut32
 *     An OLEAUT32 export, called as the guest would: SysAllocStringLen,
 *     SysFreeString, VariantClear, SafeArrayCreate, SafeArrayDestroy.
 * @property {number} [lcid]  The locale a call is made in.
 */

/**
 * How interfaces cross: a pointer the guest gave becomes a value (`owned`
 * when the reference is the receiver's to keep), and a value that is an
 * object becomes a pointer carrying a reference for whoever receives it.
 *
 * @typedef {Object} InterfaceCodec
 * @property {(pointer: number, kind: 'dispatch' | 'unknown', owned: boolean)
 *     => Value | Promise<Value>} import
 * @property {(value: Value) => number | Promise<number>} export
 * @property {(value: Value) => Value} [prepare]  What a value is written as:
 *     a language's own wrapper of a VARIANT unwrapped, for one.
 * @property {(vt: number, value: Value) => Value} [adopt]  What a value read
 *     out of a VARIANT becomes, given its VARTYPE: a language that keeps a
 *     number's subtype wraps it (`values.js`), and one that tells Nothing
 *     from null says what a null interface pointer is. Not asked of an
 *     array, nor of an interface that points at something.
 */

/** @typedef {import('../common/guest.js').Guest} GuestMemory */

/**
 * A DECIMAL's value (wReserved, scale, sign, Hi32, Lo64) as a number.
 *
 * @param {GuestMemory} memory @param {number} at @returns {number}
 */
function readDecimal(memory, at){
    const scale = memory.u8(at + 2);
    const negative = (memory.u8(at + 3) & 0x80) !== 0;
    const magnitude = (BigInt(memory.u32(at + 4)) << 64n) | memory.u64(at + 8);
    const value = Number(magnitude) / 10 ** scale;
    return negative ? -value : value;
}

/** @param {GuestCom} com @param {InterfaceCodec} interfaces */
export function createVariantCodec(com, interfaces){
    const memory = com.guest;
    const VARIANT_SIZE = variantSize(memory.pointerSize);
    const ARRAY = safeArrayLayout(memory.pointerSize);

    /** @param {number} bstr @returns {string} */
    const readBstr = bstr=>(bstr === 0 ? ''
        : memory.text(bstr, true, memory.u32(bstr - 4) & ~1, true));

    /** @param {string} text @returns {Promise<number>} a new BSTR */
    const allocateBstr = async text=>{
        const bstr = wholeAddress(await com.oleaut32('SysAllocStringLen', [0, text.length]));
        if (bstr === 0)
        {
            throw new ExternalError(E_OUTOFMEMORY);
        }
        memory.writeWide(bstr, text);
        return bstr;
    };

    /**
     * A value of a type held at `at`; a DECIMAL by value fills the whole
     * VARIANT, so `variant` is where it starts.
     *
     * @param {number} vt @param {number} at @param {number} variant @param {boolean} owned
     * @returns {Promise<Value>}
     */
    const readTyped = async(vt, at, variant, owned)=>{
        const adopt = interfaces.adopt;
        if (adopt && (vt & VT_ARRAY) === 0
            && ((vt !== VT_DISPATCH && vt !== VT_UNKNOWN) || memory.ptr(at) === 0))
        {
            return adopt(vt, await readScalar(vt, at, variant, owned));
        }
        return readScalar(vt, at, variant, owned);
    };

    /**
     * @param {number} vt @param {number} at @param {number} variant @param {boolean} owned
     * @returns {Promise<Value>}
     */
    const readScalar = async(vt, at, variant, owned)=>{
        if ((vt & VT_ARRAY) !== 0)
        {
            const array = memory.ptr(at);
            if (array === 0)
            {
                return null;
            }
            const contents = await readSafeArray(array, vt & VT_TYPEMASK);
            if (owned)
            {
                await com.oleaut32('SafeArrayDestroy', [array]);
            }
            return arrayValue(contents);
        }
        switch (vt)
        {
            case VT_EMPTY: return undefined;
            case VT_NULL: return null;
            case VT_I1: return memory.i8(at);
            case VT_UI1: return memory.u8(at);
            case VT_I2: return memory.i16(at);
            case VT_UI2: return memory.u16(at);
            case VT_I4: case VT_INT: return memory.i32(at);
            case VT_UI4: case VT_UINT: return memory.u32(at);
            case VT_R4: return memory.f32(at);
            case VT_R8: return memory.f64(at);
            case VT_CY: return Number(memory.i64(at)) / 10000;
            case VT_DECIMAL: return readDecimal(memory, variant);
            case VT_BOOL: return memory.u16(at) !== 0;
            case VT_DATE: return dateValue(memory.f64(at));
            case VT_ERROR: return errorValue(memory.i32(at));
            case VT_I8: return new ForeignValue(VT_I8, Number(memory.i64(at)));
            case VT_UI8: return new ForeignValue(VT_UI8, Number(memory.u64(at)));
            case VT_BSTR:
            {
                const bstr = memory.ptr(at);
                const text = readBstr(bstr);
                if (owned && bstr !== 0)
                {
                    await com.oleaut32('SysFreeString', [bstr]);
                }
                return text;
            }
            case VT_DISPATCH:
            case VT_UNKNOWN:
            {
                const pointer = memory.ptr(at);
                if (pointer === 0)
                {
                    return null;
                }
                return interfaces.import(pointer, vt === VT_DISPATCH ? 'dispatch' : 'unknown',
                    owned);
            }
            default:
                return new ForeignValue(vt, undefined);
        }
    };

    /**
     * A SAFEARRAY's contents. The bounds are stored last dimension first.
     *
     * @param {number} array @param {number} elementType
     * @returns {Promise<import('./values.js').SafeArrayValue>}
     */
    const readSafeArray = async(array, elementType)=>{
        const dims = memory.u16(array);
        const elementBytes = memory.u32(array + ARRAY.ELEMENT_BYTES);
        const data = memory.ptr(array + ARRAY.DATA);
        const bounds = [];
        let total = dims > 0 ? 1 : 0;
        for (let d = 0; d < dims; d++)
        {
            const entry = array + ARRAY.BOUNDS + (dims - 1 - d) * 8;
            const count = memory.u32(entry);
            bounds.push({ lower: memory.i32(entry + 4), count });
            total *= count;
        }
        const items = [];
        for (let i = 0; i < total; i++)
        {
            const at = data + i * elementBytes;
            items.push(elementType === VT_VARIANT
                ? await read(at, false) : await readTyped(elementType, at, at, false));
        }
        return { elementType, bounds, items };
    };

    /**
     * A VARIANT at `address` as a value.
     *
     * @param {number} address @param {boolean} owned
     * @returns {Promise<Value>}
     */
    const read = async(address, owned)=>{
        const vt = memory.u16(address);
        if ((vt & VT_BYREF) !== 0)
        {
            const target = memory.ptr(address + 8);
            const type = vt & ~VT_BYREF;
            if (target === 0)
            {
                return undefined;
            }
            return type === VT_VARIANT ? read(target, false)
                : readTyped(type, target, target, false);
        }
        return readTyped(vt, address + 8, address, owned);
    };

    /**
     * One element of an array, of the array's element type.
     *
     * @param {number} type @param {number} at @param {Value} value
     */
    const writeElement = async(type, at, value)=>{
        switch (type)
        {
            case VT_VARIANT:
                await write(at, value);
                return;
            case VT_BSTR:
                memory.setPtr(at, await allocateBstr(String(value ?? '')));
                return;
            case VT_I4: case VT_INT: case VT_UI4: case VT_UINT: case VT_ERROR:
                memory.set32(at, Number(value) | 0);
                return;
            case VT_I2: case VT_UI2:
                memory.set16(at, Number(value) & 0xffff);
                return;
            case VT_BOOL:
                memory.set16(at, value ? VARIANT_TRUE : 0);
                return;
            case VT_UI1: case VT_I1:
                memory.setBytes(at, Uint8Array.of(Number(value) & 0xff));
                return;
            case VT_R8: case VT_DATE:
                memory.setF64(at, value instanceof ForeignValue ? value.value : Number(value));
                return;
            case VT_DISPATCH: case VT_UNKNOWN:
                memory.setPtr(at, value === null || value === undefined
                    ? 0 : await interfaces.export(value));
                return;
            default:
                return;
        }
    };

    /** @param {import('./values.js').SafeArrayValue} contents @returns {Promise<number>} */
    const writeSafeArray = async contents=>{
        const dims = contents.bounds.length;
        const bounds = com.allocate(dims * 8);
        if (bounds === 0)
        {
            throw new ExternalError(E_OUTOFMEMORY);
        }
        let array;
        try
        {
            contents.bounds.forEach(({ lower, count }, d)=>{
                memory.set32(bounds + d * 8, count);
                memory.set32(bounds + d * 8 + 4, lower);
            });
            array = wholeAddress(await com.oleaut32('SafeArrayCreate', [contents.elementType, dims,
                bounds]));
        }
        finally
        {
            com.free(bounds);
        }
        if (array === 0)
        {
            throw new ExternalError(E_OUTOFMEMORY);
        }
        const elementBytes = memory.u32(array + ARRAY.ELEMENT_BYTES);
        const data = memory.ptr(array + ARRAY.DATA);
        for (let i = 0; i < contents.items.length; i++)
        {
            await writeElement(contents.elementType, data + i * elementBytes, contents.items[i]);
        }
        return array;
    };

    /**
     * Writes a value into the VARIANT at `address`, which holds nothing
     * that needs clearing.
     *
     * @param {number} address @param {Value} given
     */
    const write = async(address, given)=>{
        const value = interfaces.prepare ? interfaces.prepare(given) : given;
        memory.fill(address, 0, VARIANT_SIZE);
        /** @param {number} vt */
        const type = vt=>memory.set16(address, vt);
        switch (typeof value)
        {
            case 'undefined':
                return;
            case 'boolean':
                type(VT_BOOL);
                memory.set16(address + 8, value ? VARIANT_TRUE : 0);
                return;
            case 'number':
                if ((value | 0) === value && !Object.is(value, -0))
                {
                    type(VT_I4);
                    memory.set32(address + 8, value);
                }
                else
                {
                    type(VT_R8);
                    memory.setF64(address + 8, value);
                }
                return;
            case 'string':
                memory.setPtr(address + 8, await allocateBstr(value));
                type(VT_BSTR);
                return;
            default:
                break;
        }
        if (value === null)
        {
            type(VT_NULL);
            return;
        }
        if (value === NOTHING)
        {
            type(VT_DISPATCH);
            return;
        }
        if (value instanceof ForeignValue)
        {
            if (value.isArray)
            {
                memory.setPtr(address + 8, await writeSafeArray(value.value));
                type(value.vt);
                return;
            }
            switch (value.vt)
            {
                case VT_DATE:
                    memory.setF64(address + 8, value.value);
                    break;
                case VT_ERROR:
                    memory.set32(address + 8, value.value);
                    break;
                case VT_I8: case VT_UI8:
                    memory.setF64(address + 8, value.value);
                    type(VT_R8);
                    return;
                // A number held with its subtype is written as that type.
                case VT_I1: case VT_UI1:
                    memory.setBytes(address + 8, Uint8Array.of(value.value & 0xff));
                    break;
                case VT_I2: case VT_UI2:
                    memory.set16(address + 8, value.value & 0xffff);
                    break;
                case VT_I4: case VT_UI4: case VT_INT: case VT_UINT:
                    memory.set32(address + 8, value.value);
                    break;
                case VT_R4:
                    memory.setF32(address + 8, value.value);
                    break;
                case VT_R8:
                    memory.setF64(address + 8, value.value);
                    break;
                case VT_CY:
                    memory.set64(address + 8, BigInt(Math.round(value.value * 10000)));
                    break;
                case VT_DECIMAL:
                    writeDecimal(address, value.value);
                    return;
                case VT_UNKNOWN:
                    memory.setPtr(address + 8, await interfaces.export(value));
                    break;
                default:
                    return;
            }
            type(value.vt);
            return;
        }
        const pointer = await interfaces.export(value);
        memory.setPtr(address + 8, pointer);
        type(VT_DISPATCH);
    };


    /**
     * A number as the DECIMAL filling the VARIANT at `variant`, its vt
     * included: the digits a double spells, scaled to a whole number.
     *
     * @param {number} variant @param {number} number
     */
    const writeDecimal = (variant, number)=>{
        const [mantissa, exponent = '0'] = Math.abs(number).toPrecision(15).split('e');
        const [whole, fraction = ''] = mantissa.split('.');
        let digits = `${whole}${fraction}`.replace(/^0+(?=\d)/, '');
        let scale = fraction.length - Number(exponent);
        while (scale < 0)
        {
            digits += '0';
            scale++;
        }
        while (scale > 0 && digits.endsWith('0'))
        {
            digits = digits.slice(0, -1);
            scale--;
        }
        const magnitude = BigInt(digits || '0');
        // A DECIMAL is the VARIANT's first sixteen bytes, its vt in wReserved's place.
        const bytes = new Uint8Array(16);
        const view = new DataView(bytes.buffer);
        view.setUint16(0, VT_DECIMAL, true);
        view.setUint8(2, Math.min(scale, 28));
        view.setUint8(3, number < 0 ? 0x80 : 0);
        view.setUint32(4, Number((magnitude >> 64n) & 0xffffffffn), true);
        view.setBigUint64(8, magnitude & 0xffffffffffffffffn, true);
        memory.setBytes(variant, bytes);
    };

    return { read, write, readBstr, allocateBstr, memory };
}

/** @typedef {ReturnType<typeof createVariantCodec>} VariantCodec */
