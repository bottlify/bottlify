/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Dual interfaces from one declaration of their members: the vtable a compiled program calls
 * through, and the IDispatch a script reaches the same members by, name first (oaidl.h).
 *
 * A member is a property, `get` and perhaps `put` of a `type`, or a method, `call` with what it
 * `takes` and `gives`; one with none of these is declared and answers E_NOTIMPL, said. An
 * implementation is given plain values and answers one; it refuses by throwing `refusal(hr)`,
 * which a compiled caller reads as the HRESULT and a script as an exception carrying it.
 */

import { createComObject } from '../ole32/objects.js';
import {
    VT_BOOL, VT_BSTR, VT_BYREF, VT_DATE, VT_DISPATCH, VT_EMPTY, VT_ERROR, VT_I4, VT_UNKNOWN,
    VT_VARIANT,
} from '../oleaut32/vartypes.js';
import { ExternalError } from '../script/external.js';
import {
    DISPATCH_METHOD, DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPATCH_PROPERTYPUTREF,
    DISPID_PROPERTYPUT, DISPID_UNKNOWN, IID_IDISPATCH,
} from '../script/guest-dispatch.js';
import { ForeignValue } from '../script/values.js';
import { createVariantCodec, variantSize } from '../script/variant.js';
import { wholeAddress } from '../../../system/address.js';
import { GUID_SIZE } from '../../../system/guid.js';
import { DISPPARAMS, EXCEPINFO } from './variant.js';
import { foldName } from '../../../system/text.js';

export const S_OK = 0;
export const E_INVALIDARG = 0x80070057 | 0;
export const E_POINTER = 0x80004003 | 0;
/** HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND). */
export const FILE_NOT_FOUND = 0x80070002 | 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const DISP_E_MEMBERNOTFOUND = 0x80020003 | 0;
const DISP_E_TYPEMISMATCH = 0x80020005 | 0;
const DISP_E_UNKNOWNNAME = 0x80020006 | 0;
const DISP_E_NONAMEDARGS = 0x80020007 | 0;
const DISP_E_EXCEPTION = 0x80020009 | 0;
const DISP_E_BADPARAMCOUNT = 0x8002000e | 0;

/** The collection's enumerator, by the DISPID a script's For Each asks for. */
export const DISPID_NEWENUM = -4;
const IID_IENUMVARIANT = '{00020404-0000-0000-C000-000000000046}';
/** A dual interface's first slot of its own, past IUnknown's three and IDispatch's four. */
const FIRST_SLOT = 7;
const RELEASE = 2;
/** How far a member's name is read. */
const MAX_NAME = 128;

/** What an implementation throws to refuse a call. @param {number} hr */
export const refusal = hr=>new ExternalError(hr);

/**
 * @typedef {'text' | 'long' | 'byte' | 'flag' | 'object' | 'unknown' | 'variant' | 'value'
 *     | 'date'} Type
 *     A BSTR (null for none), a LONG or an enum, a BYTE, a VARIANT_BOOL, an interface's pointer,
 *     which answered as 0 is none (S_FALSE); `variant` is the address of a VARIANT the method
 *     fills (`fill`), `value` a VARIANT it is given (`Given`); of a `date`, a DATE, only the
 *     place it takes is known.
 */
/**
 * A VARIANT given by value: its type and what it holds, one that points at another followed.
 * An argument a script left out is VT_ERROR, as a compiler passes it.
 *
 * @typedef {{ vt: number, value: any }} Given
 */

/**
 * `type`, `get` and `put` are a property's, the rest a method's; `id` is the DISPID, `optional`
 * how many of the last arguments a script may leave out. A `put` of null is declared and not
 * implemented. Each is given the object's state first and the object itself last.
 *
 * @template S
 * @typedef {{ id: number, name: string, type?: Type, get?: (state: S, object: any) => any,
 *     put?: ((state: S, value: any, object: any) => any) | null, takes?: Type[], gives?: Type,
 *     optional?: number, call?: (state: S, ...args: any[]) => any }} Member
 */

/**
 * @typedef {Object} AutomationHost
 * @property {import('../script/variant.js').GuestCom} com
 * @property {(object: import('../ole32/objects.js').ComObject, iid: string) => number} publish
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @typedef {{ name: string, takes: Type[], gives: Type | null, run: Function | null,
 *     optional?: number }} Slot */

/**
 * A member's places in the vtable, a property's get before its put.
 *
 * @param {Member<any>} member @returns {{ get?: Slot, put?: Slot, call?: Slot }}
 */
const slotsOf = ({ name, type, get, put, takes = [], gives, optional, call })=>(type ? {
    get: { name: `get_${name}`, takes: [], gives: type, run: get ?? null },
    ...put !== undefined ? { put: { name: `put_${name}`, takes: [type], gives: null,
        run: put } } : {},
} : { call: { name, takes, gives: gives ?? null, run: call ?? null, optional } });

/** The dwords an argument takes on the stack, and in the words the bridge hands over. */
const wordsOf = (/** @type {Type} */ type)=>(type === 'value' ? 4 : type === 'date' ? 2 : 1);

/** @type {Record<Type, string>} */
const C_TYPES = { text: 'BSTR ', long: 'LONG ', byte: 'BYTE ', flag: 'VARIANT_BOOL ',
    object: 'IDispatch *', unknown: 'IUnknown *', variant: 'VARIANT *', value: 'VARIANT ',
    date: 'DATE ' };
/** @type {Partial<Record<Type, number>>} */
const VARTYPES = { text: VT_BSTR, long: VT_I4, flag: VT_BOOL, object: VT_DISPATCH,
    unknown: VT_UNKNOWN, date: VT_DATE };

/** A slot's signature, as its header has it. @param {Slot} slot */
const signatureOf = ({ name, takes, gives })=>`HRESULT ${name}(${[
    ...takes.map((type, at)=>`${C_TYPES[type]}in${at}`),
    ...gives ? [`${C_TYPES[gives]}*out`] : []].join(', ') || 'void'})`;

/** @param {AutomationHost} host */
export function createAutomation(host){
    const { com } = host;
    const { guest } = com;
    const codec = createVariantCodec(com, {
        import: pointer=>new ForeignValue(VT_DISPATCH, pointer),
        export: value=>/** @type {ForeignValue} */ (value).value,
    });
    const P = DISPPARAMS.at(guest.pointerSize);
    const EXCEPTION = EXCEPINFO.at(guest.pointerSize);
    const VARIANT_SIZE = variantSize(guest.pointerSize);

    /** @param {unknown} thread @param {number} pointer @param {number} slot @param {number[]} args */
    const callMethod = async(thread, pointer, slot, args)=>
        (await com.call(guest.method(pointer, slot), [pointer, ...args], thread)) | 0;

    /** @param {number} at  A VARIANT. @returns {Promise<Given>} */
    const givenAt = async at=>{
        const vt = guest.u16(at);
        return vt === (VT_BYREF | VT_VARIANT) ? givenAt(guest.ptr(at + 8))
            : { vt: vt & ~VT_BYREF, value: vt === VT_EMPTY || vt === VT_ERROR ? undefined
                : await codec.read(at, false) };
    };
    /** A VARIANT as the bridge hands one over by value. @param {number[]} words */
    const givenIn = async words=>{
        const block = wholeAddress(com.allocate(VARIANT_SIZE));
        if (block === 0)
        {
            throw refusal(E_OUTOFMEMORY);
        }
        try
        {
            words.forEach((word, index)=>guest.set32(block + index * 4, word));
            return await givenAt(block);
        }
        finally
        {
            com.free(block);
        }
    };

    /** @param {Type} type @param {number} word  An argument as the bridge hands it. */
    const fromWord = (type, word)=>{
        switch (type)
        {
            case 'text': return wholeAddress(word) === 0 ? null
                : codec.readBstr(wholeAddress(word));
            case 'long': return word | 0;
            case 'byte': return word & 0xff;
            case 'flag': return (word & 0xffff) !== 0;
            default: return wholeAddress(word);
        }
    };

    /** Writes an answer at `at`, as its own type. @param {Type} type @param {number} at @param {any} value */
    const writeAnswer = async(type, at, value)=>{
        switch (type)
        {
            case 'text':
                guest.setPtr(at, value === null ? 0 : await codec.allocateBstr(value));
                return;
            case 'flag':
                guest.set16(at, value ? 0xffff : 0);
                return;
            case 'long':
                guest.set32(at, value);
                return;
            default:
                guest.setPtr(at, value);
        }
    };

    /**
     * A script's argument as the type a member takes, coerced as VariantChangeType coerces.
     *
     * @param {Type} type @param {number} at  Its VARIANT.
     */
    const fromVariant = async(type, at)=>{
        if (type === 'value')
        {
            return givenAt(at);
        }
        if (type === 'variant')
        {
            if (guest.u16(at) !== (VT_BYREF | VT_VARIANT))
            {
                throw refusal(DISP_E_TYPEMISMATCH);
            }
            return guest.ptr(at + 8);
        }
        const value = await codec.read(at, false);
        if (type === 'object' || type === 'unknown')
        {
            if (value instanceof ForeignValue && value.vt === VT_DISPATCH)
            {
                return value.value;
            }
        }
        else if (typeof value === 'string' || typeof value === 'number'
            || typeof value === 'boolean')
        {
            if (type === 'text')
            {
                return typeof value === 'boolean' ? (value ? 'True' : 'False') : String(value);
            }
            const word = typeof value === 'string' ? foldName(value.trim()) : '';
            const number = word === foldName('true') ? -1 : word === foldName('false') ? 0
                : typeof value === 'boolean' ? (value ? -1 : 0)
                    : value === '' ? NaN : Number(value);
            if (Number.isFinite(number))
            {
                return type === 'flag' ? number !== 0
                    : type === 'byte' ? number & 0xff : Math.round(number) | 0;
            }
        }
        throw refusal(DISP_E_TYPEMISMATCH);
    };

    /**
     * The interface of an object of the program's or ours, asked for and let go of again.
     *
     * @template T
     * @param {number} pointer @param {string} iid
     * @param {(face: number, thread: unknown) => Promise<T>} use
     * @returns {Promise<T>}
     */
    const withInterface = async(pointer, iid, use)=>{
        const thread = com.callerThread?.();
        const block = wholeAddress(com.allocate(GUID_SIZE + guest.pointerSize));
        if (block === 0)
        {
            throw refusal(E_OUTOFMEMORY);
        }
        /** @type {number} */
        let face;
        try
        {
            guest.setPtr(block, 0);
            guest.setGuid(block + guest.pointerSize, iid);
            const hr = await callMethod(thread, pointer, 0, [block + guest.pointerSize, block]);
            face = guest.ptr(block);
            if (hr < 0 || face === 0)
            {
                throw refusal(hr < 0 ? hr : E_POINTER);
            }
        }
        finally
        {
            com.free(block);
        }
        try
        {
            return await use(face, thread);
        }
        finally
        {
            await callMethod(thread, face, RELEASE, []);
        }
    };

    /**
     * An object handed out: its pointer, which carries the one reference.
     *
     * @param {string} iid @param {import('../ole32/objects.js').ComInterfaceDescriptor} face
     * @param {any} state @param {() => void} [destroy]
     */
    const hand = (iid, face, state, destroy)=>
        host.publish(createComObject(iid, { interfaces: [face], state, destroy }), iid);

    /** @param {string} label @param {Slot} slot @returns {(object: any, args: any[]) => any} */
    const running = (label, { name, run })=>(object, args)=>{
        if (!run)
        {
            host.divergence?.(`${label}::${name}`, 'not implemented; refused');
            throw refusal(E_NOTIMPL);
        }
        return run(object.state, ...args, object);
    };

    /** The HRESULT a call failed with. @param {unknown} e */
    const failure = e=>{
        if (e instanceof ExternalError)
        {
            return e.number;
        }
        throw e;
    };

    /**
     * A dual interface's descriptor, and `read`: its properties as another object's pointer
     * answers them, through that object's vtable, which may be the program's own.
     *
     * @template S
     * @param {string} label @param {string} iid @param {readonly Member<S>[]} members  in order
     * @param {string[]} [also]  The interfaces it begins with or ends as, by their own names.
     */
    const dual = (label, iid, members, also = [])=>{
        const places = members.map(member=>({ ...member, slots: slotsOf(member) }));
        const table = places.flatMap(({ slots })=>
            /** @type {Slot[]} */ ([slots.get, slots.put, slots.call].filter(Boolean)));
        const byName = new Map(places.map(place=>[foldName(place.name), place]));
        const byId = new Map(places.map(place=>[place.id, place]));

        /** @param {any} object @param {number[]} args  Invoke's. @returns {Promise<number>} */
        const invoke = async(object, [dispid, , , flags, params, result, exception])=>{
            const place = byId.get(dispid | 0);
            const at = wholeAddress(params);
            if (at === 0)
            {
                return E_INVALIDARG;
            }
            const putting = (flags & (DISPATCH_PROPERTYPUT | DISPATCH_PROPERTYPUTREF)) !== 0;
            const slot = putting ? place?.slots.put
                : (flags & DISPATCH_METHOD) !== 0 && place?.slots.call
                    || ((flags & (DISPATCH_PROPERTYGET | DISPATCH_METHOD)) !== 0
                        && place?.slots.get);
            if (!slot)
            {
                return DISP_E_MEMBERNOTFOUND;
            }
            const thread = com.callerThread?.();
            const count = guest.u32(at + P.cArgs);
            const named = guest.u32(at + P.cNamedArgs);
            if (named > (putting ? 1 : 0) || named === 1
                && guest.i32(guest.ptr(at + P.rgdispidNamedArgs)) !== DISPID_PROPERTYPUT)
            {
                return DISP_E_NONAMEDARGS;
            }
            if (count > slot.takes.length || count < slot.takes.length - (slot.optional ?? 0))
            {
                return DISP_E_BADPARAMCOUNT;
            }
            const variants = guest.ptr(at + P.rgvarg);
            const values = [];
            try
            {
                for (const [k, type] of slot.takes.entries())
                {
                    values.push(k >= count ? { vt: VT_ERROR, value: undefined }
                        : await fromVariant(type, variants + (count - 1 - k) * VARIANT_SIZE));
                }
            }
            catch (e){
                return failure(e);
            }
            try
            {
                const answer = await running(label, slot)(object, values);
                const out = wholeAddress(result);
                if (slot.gives && out !== 0)
                {
                    guest.fill(out, 0, VARIANT_SIZE);
                    // A script reads a BSTR that is not there as an empty one.
                    await writeAnswer(slot.gives, out + 8, answer);
                    guest.set16(out, /** @type {number} */ (VARTYPES[slot.gives]));
                }
                else if ((slot.gives === 'object' || slot.gives === 'unknown') && answer !== 0)
                {
                    await callMethod(thread, answer, RELEASE, []);
                }
                return S_OK;
            }
            catch (e){
                const hr = failure(e);
                const excepinfo = wholeAddress(exception);
                if (excepinfo !== 0)
                {
                    guest.fill(excepinfo, 0, EXCEPTION.SIZE);
                    guest.setPtr(excepinfo + EXCEPTION.bstrSource, await codec.allocateBstr(label));
                    guest.set32(excepinfo + EXCEPTION.scode, hr);
                }
                return DISP_E_EXCEPTION;
            }
        };

        /** @type {import('../ole32/objects.js').ComMethod[]} */
        const methods = [
            { name: 'GetTypeInfoCount', sig: 'HRESULT GetTypeInfoCount(UINT *pctinfo)',
                invoke: (_object, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    guest.set32(out, 0);
                    return S_OK;
                } },
            { name: 'GetTypeInfo',
                sig: 'HRESULT GetTypeInfo(UINT iTInfo, LCID lcid, ITypeInfo **ppTInfo)',
                invoke: (_object, [, , out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    guest.setPtr(out, 0);
                    host.divergence?.(`${label}::GetTypeInfo`, 'no type information is kept');
                    return E_NOTIMPL;
                } },
            { name: 'GetIDsOfNames',
                sig: 'HRESULT GetIDsOfNames(REFIID riid, LPOLESTR *rgszNames, UINT cNames, '
                    + 'LCID lcid, DISPID *rgDispId)',
                invoke: (_object, [, names, count, , ids])=>{
                    // The names after the first are of arguments, which have none here.
                    const id = byName.get(foldName(guest.wstr(guest.ptr(names),
                        MAX_NAME * 2)))?.id;
                    for (let k = 0; k < count >>> 0; k++)
                    {
                        guest.set32(ids + k * 4,
                            k === 0 ? id ?? DISPID_UNKNOWN : DISPID_UNKNOWN);
                    }
                    return id === undefined || count >>> 0 > 1 ? DISP_E_UNKNOWNNAME : S_OK;
                } },
            { name: 'Invoke',
                sig: 'HRESULT Invoke(DISPID dispIdMember, REFIID riid, LCID lcid, WORD wFlags, '
                    + 'DISPPARAMS *pDispParams, VARIANT *pVarResult, EXCEPINFO *pExcepInfo, '
                    + 'UINT *puArgErr)',
                invoke: (object, args)=>invoke(object, args) },
            ...table.map(slot=>({ name: slot.name, sig: signatureOf(slot),
                invoke: slot.run ? async(/** @type {any[]} */ ...given)=>{
                    const [object, args] = given;
                    /** Where each argument's words begin, and the answer's address after them. */
                    const starts = [0];
                    slot.takes.forEach((type, k)=>starts.push(starts[k] + wordsOf(type)));
                    const out = slot.gives ? wholeAddress(args[starts[slot.takes.length]]) : 0;
                    if (slot.gives && out === 0)
                    {
                        return E_POINTER;
                    }
                    try
                    {
                        const values = [];
                        for (const [k, type] of slot.takes.entries())
                        {
                            values.push(type === 'value'
                                ? await givenIn(args.slice(starts[k], starts[k] + 4))
                                : fromWord(type, args[starts[k]]));
                        }
                        const answer = await running(label, slot)(object, values);
                        if (slot.gives)
                        {
                            await writeAnswer(slot.gives, out, answer);
                        }
                        return slot.gives === 'object' && answer === 0 ? S_FALSE : S_OK;
                    }
                    catch (e){
                        if (slot.gives === 'text' || slot.gives === 'object')
                        {
                            guest.setPtr(out, 0);
                        }
                        return failure(e);
                    }
                } : undefined })),
        ];
        const descriptor = { id: iid, also: [...also, IID_IDISPATCH], methods };

        return {
            /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
            descriptor,
            /**
             * An object with this interface, handed out.
             *
             * @param {S} state @param {() => void} [destroy]  As its last reference goes.
             */
            hand: (state, destroy)=>hand(iid, descriptor, state, destroy),
            /** One there is already, handed out again. @param {any} object */
            refer: object=>{
                object.addRef();
                return host.publish(object, iid);
            },
            /**
             * @param {number} pointer @param {readonly string[]} names
             * @returns {Promise<Record<string, any>>}
             */
            read: (pointer, names)=>withInterface(pointer, iid, async(face, thread)=>{
                const block = wholeAddress(com.allocate(8));
                if (block === 0)
                {
                    throw refusal(E_OUTOFMEMORY);
                }
                try
                {
                    /** @type {Record<string, any>} */
                    const values = {};
                    for (const name of names)
                    {
                        const slot = table.findIndex(one=>one.name === `get_${name}`);
                        const type = /** @type {Type} */ (table[slot].gives);
                        guest.fill(block, 0, 8);
                        const hr = await callMethod(thread, face, FIRST_SLOT + slot, [block]);
                        if (hr < 0)
                        {
                            throw refusal(hr);
                        }
                        values[name] = fromWord(type, type === 'text' ? guest.ptr(block)
                            : guest.u32(block));
                        if (type === 'text' && guest.ptr(block) !== 0)
                        {
                            await com.oleaut32('SysFreeString', [guest.ptr(block)]);
                        }
                    }
                    return values;
                }
                finally
                {
                    com.free(block);
                }
            }),
        };
    };

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const enumerator = { id: IID_IENUMVARIANT, methods: [
        { name: 'Next', sig: 'HRESULT Next(ULONG celt, VARIANT *rgVar, ULONG *pCeltFetched)',
            invoke: async({ state }, [count, out, fetched])=>{
                const wanted = count >>> 0;
                const at = out;
                if (at === 0 || fetched === 0 && wanted > 1)
                {
                    return E_POINTER;
                }
                const taken = state.items.slice(state.at, state.at + wanted);
                for (const [k, make] of taken.entries())
                {
                    guest.fill(at + k * VARIANT_SIZE, 0, VARIANT_SIZE);
                    guest.setPtr(at + k * VARIANT_SIZE + 8, make());
                    guest.set16(at + k * VARIANT_SIZE, VT_DISPATCH);
                }
                state.at += taken.length;
                if (fetched !== 0)
                {
                    guest.set32(fetched, taken.length);
                }
                return taken.length === wanted ? S_OK : S_FALSE;
            } },
        { name: 'Skip', sig: 'HRESULT Skip(ULONG celt)', invoke: ({ state }, [count])=>{
            const to = state.at + (count >>> 0);
            state.at = Math.min(to, state.items.length);
            return to <= state.items.length ? S_OK : S_FALSE;
        } },
        { name: 'Reset', sig: 'HRESULT Reset(void)', invoke: ({ state })=>{
            state.at = 0;
            return S_OK;
        } },
        { name: 'Clone', sig: 'HRESULT Clone(IEnumVARIANT **ppEnum)', invoke: ({ state }, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, hand(IID_IENUMVARIANT, enumerator, { ...state }));
            return S_OK;
        } },
    ] };

    return {
        dual, codec,
        /**
         * The enumerator of a collection as it is now, each object made as it is reached.
         *
         * @param {(() => number)[]} items
         */
        enumerate: items=>hand(IID_IENUMVARIANT, enumerator, { items, at: 0 }),
        /** An answer into the VARIANT a method was handed the address of. @param {number} at @param {any} value */
        fill: (at, value)=>codec.write(at, value),
    };
}
