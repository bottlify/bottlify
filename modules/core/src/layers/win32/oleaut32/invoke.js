/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ITypeInfo::Invoke: a call through a vtable, made from a description.
 *
 * This is how an automation object answers IDispatch::Invoke without writing
 * a dispatcher of its own: it hands its own interface pointer, the member and
 * the DISPPARAMS to the type information, which finds the method, lays the
 * arguments out the way the compiled method expects them on the stack, calls
 * it, and turns what came back into the result variant.
 *
 * The layout is the whole job. A DISPPARAMS lists its arguments last first;
 * a method takes them first first, each as its declared type rather than as
 * a variant -- a BSTR is one pointer, a VARIANT is four words, a double two,
 * an [out, retval] parameter a pointer to a slot the method fills and the
 * caller never sees. Get one of those wrong and the method reads its second
 * argument as its first, which is a fault somewhere in the program's own code
 * with nothing pointing back here.
 */

import { pointerWidth } from '../common/pointers.js';
import { DISPPARAMS, EXCEPINFO, VARIANT, setScalarVariant } from '../common/variant.js';
import {
    TKIND_ALIAS, TKIND_DISPATCH, TKIND_ENUM, TKIND_INTERFACE,
    VT_BOOL, VT_BSTR, VT_I2, VT_PTR, VT_R4, VT_R8, VT_SAFEARRAY, VT_UI2, VT_USERDEFINED,
    isImport, resolveReference, slotOf,
} from './typelib.js';

/** Variant types this file lays out or reads back. */
const VT_EMPTY = 0;
const VT_NULL = 1;
const VT_I4 = 3;
const VT_CY = 6;
const VT_DATE = 7;
const VT_DISPATCH = 9;
const VT_ERROR = 10;
const VT_VARIANT = 12;
/** The flag a variant carrying a SAFEARRAY of its type sets. */
const VT_ARRAY = 0x2000;
const VT_UNKNOWN = 13;
const VT_I1 = 16;
const VT_UI1 = 17;
const VT_UI4 = 19;
const VT_INT = 22;
const VT_UINT = 23;
const VT_HRESULT = 25;
const VT_BYREF = 0x4000;
const VT_TYPEMASK = 0xfff;

/** TYPEFLAG_FDISPATCHABLE: an interface reached through IDispatch. */
const TYPEFLAG_FDISPATCHABLE = 0x1000;

/** PARAMFLAG bits. */
const PARAMFLAG_FIN = 1;
const PARAMFLAG_FOUT = 2;
const PARAMFLAG_FRETVAL = 8;

/** DISPATCH_* flags, which INVOKEKIND values mirror bit for bit. */
const DISPATCH_PROPERTYPUT = 4;
const DISPATCH_PROPERTYPUTREF = 8;

/** The one named argument Invoke understands: the value of a property put. */
const DISPID_PROPERTYPUT = -3;

/** HRESULTs. */
const E_OUTOFMEMORY = 0x8007000e | 0;
const DISP_E_TYPEMISMATCH = 0x80020005 | 0;
const DISP_E_NONAMEDARGS = 0x80020007 | 0;
const DISP_E_EXCEPTION = 0x80020009 | 0;
const DISP_E_BADPARAMCOUNT = 0x8002000e | 0;

const VARIANT_VALUE = 8;

/**
 * @typedef {import('./typelib.js').TypeLibrary} TypeLibrary
 * @typedef {import('./typelib.js').TypeInfoDescription} TypeInfoDescription
 * @typedef {import('./typelib.js').FunctionDescription} FunctionDescription
 * @typedef {import('./typelib.js').TypeDescription} TypeDescription
 */

/**
 * A variant's contents, read out of guest memory.
 *
 * @typedef {Object} VariantValue
 * @property {number} vt         The full VARTYPE, VT_BYREF included.
 * @property {number} reference  Where a VT_BYREF variant points; 0 otherwise.
 * @property {number} pointer    A string or an interface pointer, else 0.
 * @property {number | null} number
 * @property {string | null} text
 */

/**
 * @typedef {Object} InvokeHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => boolean }} heap
 * @property {(entry: number, args: (number | bigint)[]) => Promise<number>} call
 *           Calls a guest routine, stdcall, and resolves with EAX.
 * @property {(pvar: number) => void} clearVariant
 * @property {(bstr: number) => string} readBstr
 * @property {(text: string) => number} allocateBstr
 * @property {(bstr: number) => void} freeBstr
 * @property {(api: string, detail: string) => void} divergence
 */

/**
 * A value as a parameter of the method holds it: four bytes, eight, or an address.
 *
 * @typedef {{ bytes: 4 | 8, value: number | bigint } | { bytes: 'ptr', value: number }} Laid
 */

/**
 * Which VARTYPE a described type is passed and returned as. An alias is
 * what it stands for, an enum is a long, and an interface is a pointer that
 * is a dispatch pointer when the interface is reachable through IDispatch --
 * so a pointer to an interface is that same one word, not a pointer to it.
 *
 * @param {TypeLibrary} library @param {TypeDescription} type
 * @returns {number} a VARTYPE, or VT_USERDEFINED when nothing resolves it
 */
export function effectiveType(library, type){
    if (type.vt === VT_PTR && type.element)
    {
        const pointed = effectiveType(library, type.element);
        return pointed === VT_DISPATCH || pointed === VT_UNKNOWN ? pointed : VT_PTR;
    }
    if (type.vt !== VT_USERDEFINED)
    {
        return type.vt;
    }
    const reference = resolveReference(library, type.hreftype);
    if (!reference)
    {
        return VT_USERDEFINED;
    }
    if (isImport(reference))
    {
        return reference.kind === TKIND_INTERFACE ? VT_UNKNOWN : VT_USERDEFINED;
    }
    switch (reference.kind)
    {
        case TKIND_ENUM:
            return VT_I4;
        case TKIND_ALIAS:
            return reference.alias ? effectiveType(library, reference.alias) : VT_USERDEFINED;
        case TKIND_DISPATCH:
            return VT_DISPATCH;
        case TKIND_INTERFACE:
            return (reference.flags & TYPEFLAG_FDISPATCHABLE) !== 0 ? VT_DISPATCH : VT_UNKNOWN;
        default:
            return VT_USERDEFINED;
    }
}

/**
 * @param {number} vt
 * @returns {boolean} whether values of the type travel as a number in words
 */
const isNumeric = vt=>[VT_I2, VT_I4, VT_R4, VT_R8, VT_CY, VT_DATE, VT_BOOL, VT_ERROR,
    VT_I1, VT_UI1, VT_UI2, VT_UI4, VT_INT, VT_UINT, VT_HRESULT].includes(vt);

/**
 * A number as a method reads it.
 *
 * @param {number} vt @param {number} number
 * @returns {Laid}
 */
function numberLaid(vt, number){
    const view = new DataView(new ArrayBuffer(8));
    switch (vt)
    {
        case VT_R4:
            view.setFloat32(0, number, true);
            return { bytes: 4, value: view.getUint32(0, true) };
        case VT_R8:
        case VT_DATE:
            view.setFloat64(0, number, true);
            return { bytes: 8, value: view.getBigUint64(0, true) };
        case VT_CY:
            return { bytes: 8, value: BigInt.asUintN(64, BigInt(Math.round(number * 10000))) };
        case VT_BOOL:
            return { bytes: 4, value: number !== 0 ? 0xffff : 0 };
        default:
            return { bytes: 4, value: Math.trunc(number) >>> 0 };
    }
}

/**
 * A slot's contents as a variant of the given type.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at @param {number} vt
 * @returns {{ vt: number, value: number | bigint } | null} null for a type that
 *          cannot be a variant
 */
function variantOf(guest, at, vt){
    switch (vt)
    {
        case VT_BSTR:
        case VT_DISPATCH:
        case VT_UNKNOWN:
            return { vt, value: guest.ptr(at) };
        case VT_I4:
        case VT_UI4:
        case VT_ERROR:
        case VT_R4:
            return { vt, value: guest.u32(at) };
        case VT_INT:
            return { vt: VT_I4, value: guest.u32(at) };
        case VT_UINT:
        case VT_HRESULT:
            return { vt: VT_UI4, value: guest.u32(at) };
        case VT_I2:
        case VT_UI2:
        case VT_BOOL:
            return { vt, value: guest.u16(at) };
        case VT_I1:
        case VT_UI1:
            return { vt, value: guest.u8(at) };
        case VT_R8:
        case VT_DATE:
        case VT_CY:
            return { vt, value: guest.u64(at) };
        case VT_VARIANT:
            return { vt: guest.u16(at), value: guest.u64(at + VARIANT_VALUE) };
        default:
            return null;
    }
}

/**
 * @param {InvokeHost} host
 */
export function createInvoker(host){
    const { guest } = host;
    const VARIANT_BYTES = VARIANT.sizeOf(guest.pointerSize);
    const PARAMS = DISPPARAMS.at(guest.pointerSize);
    const ERROR = EXCEPINFO.at(guest.pointerSize);
    // One slot per parameter. A VARIANT is the largest value a method can fill.
    const SLOT_BYTES = VARIANT_BYTES;
    const { quadword } = pointerWidth(guest.pointerSize);

    /** The words of a call a laid value is passed in. @param {Laid} laid */
    const passed = laid=>(typeof laid.value === 'bigint' ? quadword(laid.value) : [laid.value]);
    /** @param {number} at @param {Laid} laid */
    const store = (at, laid)=>{
        if (laid.bytes === 'ptr')
        {
            guest.setPtr(at, laid.value);
        }
        else if (typeof laid.value === 'bigint')
        {
            guest.set64(at, laid.value);
        }
        else
        {
            guest.set32(at, laid.value);
        }
    };

    /**
     * Reads a variant, and the value behind a reference.
     *
     * @param {number} pvar
     * @returns {VariantValue | null} null when a reference points nowhere
     */
    const loadVariant = pvar=>{
        const declared = guest.u16(pvar);
        const vt = declared & VT_TYPEMASK;
        const byref = (declared & VT_BYREF) !== 0;
        const at = byref ? guest.ptr(pvar + VARIANT_VALUE) : pvar + VARIANT_VALUE;
        if (byref && at === 0)
        {
            return null;
        }
        /** @type {VariantValue} */
        const value = {
            vt: declared, reference: byref ? at : 0, pointer: 0, number: null, text: null,
        };
        switch (vt)
        {
            case VT_BSTR:
                value.pointer = guest.ptr(at);
                value.text = host.readBstr(value.pointer);
                break;
            case VT_DISPATCH:
            case VT_UNKNOWN:
                value.pointer = guest.ptr(at);
                break;
            case VT_EMPTY:
            case VT_NULL:
                value.number = 0;
                break;
            case VT_I1: value.number = guest.i8(at); break;
            case VT_UI1: value.number = guest.u8(at); break;
            case VT_I2:
            case VT_BOOL: value.number = guest.i16(at); break;
            case VT_UI2: value.number = guest.u16(at); break;
            case VT_I4:
            case VT_INT:
            case VT_ERROR:
            case VT_HRESULT: value.number = guest.i32(at); break;
            case VT_UI4:
            case VT_UINT: value.number = guest.u32(at); break;
            case VT_R4: value.number = guest.f32(at); break;
            case VT_R8:
            case VT_DATE: value.number = guest.f64(at); break;
            case VT_CY: value.number = Number(guest.i64(at)) / 10000; break;
            default:
                break;
        }
        return value;
    };

    /**
     * Invokes `fn` on `instance` with the DISPPARAMS at `params`.
     *
     * @param {TypeLibrary} library
     * @param {TypeInfoDescription} type
     * @param {FunctionDescription} fn
     * @param {number} instance   The interface pointer the vtable hangs off.
     * @param {number} flags      DISPATCH_* flags.
     * @param {number} params     DISPPARAMS*.
     * @param {number} result     VARIANT*, or 0.
     * @param {number} excepInfo  EXCEPINFO*, or 0.
     * @param {number} argErr     UINT*, or 0.
     * @returns {number | Promise<number>} an HRESULT
     */
    const invoke = (library, type, fn, instance, flags, params, result, excepInfo, argErr)=>{
        const argsAt = guest.ptr(params + PARAMS.rgvarg);
        const namedAt = guest.ptr(params + PARAMS.rgdispidNamedArgs);
        const count = guest.u32(params + PARAMS.cArgs);
        const named = guest.u32(params + PARAMS.cNamedArgs);
        // The one named argument with a meaning here is a property's new
        // value, which sits first in the list -- where the last parameter is
        // found anyway.
        if (named > 1 || (named === 1
            && ((flags & (DISPATCH_PROPERTYPUT | DISPATCH_PROPERTYPUTREF)) === 0
                || (guest.u32(namedAt) | 0) !== DISPID_PROPERTYPUT)))
        {
            host.divergence('ITypeInfo::Invoke',
                `${type.name}.${fn.name}: named arguments are not matched by name`);
            return DISP_E_NONAMEDARGS;
        }
        const positional = fn.parameters.filter(
            parameter=>(parameter.flags & PARAMFLAG_FRETVAL) === 0);
        if (count !== positional.length)
        {
            return DISP_E_BADPARAMCOUNT;
        }

        /** Words pushed after the interface pointer, first parameter first. */
        /** @type {(number | bigint)[]} */
        const words = [];
        /** @type {number[]} */
        const temporaryStrings = [];
        /** @type {{ at: number, vt: number } | null} */
        let retval = null;
        // One block of slots: a slot per parameter passed by pointer to
        // something the method fills or reads.
        const slots = host.heap.allocate(SLOT_BYTES * Math.max(fn.parameters.length, 1));
        if (slots === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.fill(slots, 0, SLOT_BYTES * Math.max(fn.parameters.length, 1));
        const giveUp = (/** @type {number} */ code, /** @type {number} */ index)=>{
            host.heap.free(slots);
            for (const bstr of temporaryStrings)
            {
                host.freeBstr(bstr);
            }
            if (argErr !== 0)
            {
                guest.set32(argErr, index);
            }
            return code;
        };

        let next = 0;
        for (let index = 0; index < fn.parameters.length; index++)
        {
            const parameter = fn.parameters[index];
            const slot = slots + index * SLOT_BYTES;
            const declared = parameter.type;
            if ((parameter.flags & PARAMFLAG_FRETVAL) !== 0)
            {
                // Filled by the method, read after it returns.
                const element = declared.vt === VT_PTR && declared.element
                    ? effectiveType(library, declared.element)
                    : VT_USERDEFINED;
                retval = { at: slot, vt: element };
                words.push(slot);
                continue;
            }
            // Arguments are listed last first.
            const argument = argsAt + (count - 1 - next) * VARIANT_BYTES;
            const position = next;
            next++;
            const value = loadVariant(argument);
            if (value === null)
            {
                host.divergence('ITypeInfo::Invoke', `${type.name}.${fn.name}: argument`
                    + ` ${position} is no VARIANT it can read`);
                return giveUp(DISP_E_TYPEMISMATCH, position);
            }
            const byref = (value.vt & VT_BYREF) !== 0;
            const vt = value.vt & VT_TYPEMASK;
            const wanted = effectiveType(library, declared);

            if (wanted === VT_PTR && declared.element)
            {
                // A pointer parameter: to a variant, the argument itself; to
                // anything else, the argument's referent when it is one, else
                // a slot holding the value.
                const element = effectiveType(library, declared.element);
                if (element === VT_VARIANT)
                {
                    words.push(byref && vt === VT_VARIANT ? value.reference : argument);
                    continue;
                }
                if (byref)
                {
                    words.push(value.reference);
                    continue;
                }
                const direction = parameter.flags & (PARAMFLAG_FIN | PARAMFLAG_FOUT);
                if (direction === PARAMFLAG_FOUT)
                {
                    words.push(slot);
                    continue;
                }
                if (element === VT_SAFEARRAY && (value.vt & VT_ARRAY) !== 0)
                {
                    // SAFEARRAY(T) *: a slot holding the array the variant carries.
                    guest.copy(slot, argument + VARIANT_VALUE, guest.pointerSize);
                    words.push(slot);
                    continue;
                }
                const laid = layOut(element, value, temporaryStrings);
                if (laid === null)
                {
                    host.divergence('ITypeInfo::Invoke', `${type.name}.${fn.name}: no conversion`
                        + ` from VARTYPE ${value.vt} to a pointer to ${element}`);
                    return giveUp(DISP_E_TYPEMISMATCH, position);
                }
                store(slot, laid);
                words.push(slot);
                continue;
            }

            if (wanted === VT_VARIANT)
            {
                if (guest.pointerSize === 8)
                {
                    // Of more than eight bytes: x64 passes the address of a copy.
                    guest.copy(slot, argument, VARIANT_BYTES);
                    words.push(slot);
                    continue;
                }
                for (let offset = 0; offset < VARIANT_BYTES; offset += 4)
                {
                    words.push(guest.u32(argument + offset));
                }
                continue;
            }
            if (wanted === VT_SAFEARRAY && (value.vt & VT_ARRAY) !== 0)
            {
                // SAFEARRAY(T) is passed as the array itself: the pointer a
                // VT_ARRAY variant holds, or the one its reference points at.
                words.push(guest.ptr(byref ? value.reference : argument + VARIANT_VALUE));
                continue;
            }
            const laid = layOut(wanted, value, temporaryStrings);
            if (laid === null)
            {
                host.divergence('ITypeInfo::Invoke',
                    `${type.name}.${fn.name}: no conversion from VARTYPE ${value.vt} to ${wanted}`);
                return giveUp(DISP_E_TYPEMISMATCH, position);
            }
            words.push(...passed(laid));
        }

        const entry = guest.method(instance, slotOf(library, fn));
        return host.call(entry, [instance, ...words]).then(returned=>{
            const hr = returned | 0;
            for (const bstr of temporaryStrings)
            {
                host.freeBstr(bstr);
            }
            if (hr < 0)
            {
                host.heap.free(slots);
                if (excepInfo === 0)
                {
                    return hr;
                }
                // A method that failed is reported as an exception carrying
                // its code, which is what a caller handing an EXCEPINFO asked
                // for.
                const info = new Uint8Array(ERROR.SIZE);
                new DataView(info.buffer).setInt32(ERROR.scode, hr, true);
                guest.setBytes(excepInfo, info);
                return DISP_E_EXCEPTION;
            }
            if (retval !== null)
            {
                const filled = variantOf(guest, retval.at, retval.vt);
                if (result !== 0 && filled !== null)
                {
                    setScalarVariant(guest, result, filled.vt, filled.value, host.clearVariant);
                }
                else if (filled === null)
                {
                    host.divergence('ITypeInfo::Invoke',
                        `${type.name}.${fn.name}: a result of VARTYPE ${retval.vt} is dropped`);
                }
                else
                {
                    host.divergence('ITypeInfo::Invoke',
                        `${type.name}.${fn.name}: a result nobody asked for is not released`);
                }
            }
            else if (result !== 0)
            {
                host.clearVariant(result);
            }
            host.heap.free(slots);
            return hr;
        });
    };

    /**
     * A variant's value as a parameter of type `vt` holds it.
     *
     * @param {number} vt @param {VariantValue} value
     * @param {number[]} temporaryStrings  Where a BSTR made for the call is noted.
     * @returns {Laid | null} null when there is no conversion
     */
    const layOut = (vt, value, temporaryStrings)=>{
        const source = value.vt & VT_TYPEMASK;
        if (vt === VT_BSTR)
        {
            if (source === VT_BSTR)
            {
                return { bytes: 'ptr', value: value.pointer };
            }
            if (source === VT_EMPTY || source === VT_NULL)
            {
                return { bytes: 'ptr', value: 0 };
            }
            const text = value.text ?? (value.number === null ? null : String(value.number));
            if (text === null)
            {
                return null;
            }
            const bstr = host.allocateBstr(text);
            temporaryStrings.push(bstr);
            return { bytes: 'ptr', value: bstr };
        }
        if (vt === VT_DISPATCH || vt === VT_UNKNOWN)
        {
            if (source === VT_DISPATCH || source === VT_UNKNOWN)
            {
                return { bytes: 'ptr', value: value.pointer };
            }
            return source === VT_EMPTY || source === VT_NULL ? { bytes: 'ptr', value: 0 } : null;
        }
        if (isNumeric(vt))
        {
            const number = value.number ?? (value.text === null ? null : Number(value.text));
            if (number === null || Number.isNaN(number))
            {
                return null;
            }
            return numberLaid(vt, number);
        }
        return null;
    };

    return {
        /**
         * The function that `memid` and `flags` name, or null.
         *
         * @param {FunctionDescription[]} functions
         * @param {number} memid @param {number} flags
         */
        find: (functions, memid, flags)=>functions.find(
            fn=>fn.memberId === memid && (fn.invokeKind & flags) !== 0) ?? null,
        invoke,
    };
}
