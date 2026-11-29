/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program's IDispatch objects, as external objects a script can use: a
 * member access becomes GetIDsOfNames and Invoke through the object's own
 * vtable, with the arguments laid out as DISPPARAMS of VARIANTs in guest
 * memory and the answer read back out of one.
 *
 * Every guest pointer a script holds is held through one proxy per pointer,
 * which keeps the reference it came with until the engine lets them all go
 * (`releaseAll`, when the script engine closes): a script's objects have no
 * lifetime the engine can see end sooner.
 *
 * How a call is made is IDispatch's (oaidl.h): DISPATCH_METHOD with
 * DISPATCH_PROPERTYGET for a call whose answer is wanted, PROPERTYGET for a
 * read, PROPERTYPUT with the value as the named argument DISPID_PROPERTYPUT
 * for a write; DISPID_VALUE is the default member, DISPID_NEWENUM the
 * collection's IEnumVARIANT. A failed call is an {@link ExternalError} with
 * the HRESULT, or the EXCEPINFO's code and description for DISP_E_EXCEPTION.
 */

import { GUID_SIZE } from '../../../system/guid.js';
import { VT_BYREF, VT_DISPATCH, VT_UNKNOWN, VT_VARIANT } from '../oleaut32/vartypes.js';
import {
    DISP_E_EXCEPTION, DISP_E_UNKNOWNNAME, ExternalError, ExternalObject,
} from './external.js';
import { ForeignValue, unknownValue } from './values.js';
import { createVariantCodec, variantSize } from './variant.js';
import { DISPPARAMS, EXCEPINFO } from '../common/variant.js';
import { wholeAddress } from '../../../system/address.js';

/**
 * @typedef {import('./values.js').Value} Value
 * @typedef {import('./variant.js').GuestCom} GuestCom
 */

export const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
export const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';
export const IID_IDISPATCHEX = '{A6EF9860-C720-11D0-9337-00A0C90DCAA9}';
const IID_IENUMVARIANT = '{00020404-0000-0000-C000-000000000046}';

/** Invoke's wFlags. */
export const DISPATCH_METHOD = 1;
export const DISPATCH_PROPERTYGET = 2;
export const DISPATCH_PROPERTYPUT = 4;
export const DISPATCH_PROPERTYPUTREF = 8;
export const DISPATCH_CONSTRUCT = 0x4000;

/** The DISPIDs with a meaning of their own. */
export const DISPID_VALUE = 0;
export const DISPID_UNKNOWN = -1;
export const DISPID_PROPERTYPUT = -3;
const DISPID_NEWENUM = -4;
export const DISPID_THIS = -10;
export const DISPID_STARTENUM = -1;

/** Vtable slots. */
const QUERY_INTERFACE = 0;
const ADD_REF = 1;
const RELEASE = 2;
const GET_IDS_OF_NAMES = 5;
const INVOKE = 6;
const GET_MEMBER_NAME = 12;
const GET_NEXT_DISP_ID = 13;
const ENUM_NEXT = 3;
const ENUM_RESET = 5;

const S_OK = 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
/** fdexEnumAll: GetNextDispID's every member, not only the enumerable ones. */
const FDEX_ENUM_DEFAULT = 1;
/** The locale a call is made in when the embedder names none: English (US). */
const DEFAULT_LCID = 0x0409;

/**
 * @typedef {Object} GuestBridgeHooks
 * @property {(value: Value) => number | Promise<number>} exportObject
 *     A script's object (anything not already a guest pointer) as an
 *     IDispatch pointer carrying one reference for the receiver.
 * @property {(pointer: number) => Value | undefined} [findExported]
 *     The script value behind a pointer this engine published, so that an
 *     object that went out and came back is the same object.
 * @property {(value: Value) => Value} [prepare]  What a value is written as.
 * @property {(vt: number, value: Value) => Value} [adopt]  What a value read
 *     out of a VARIANT becomes (`variant.js`).
 */

/**
 * @param {GuestCom} com @param {GuestBridgeHooks} hooks
 */
export function createGuestBridge(com, hooks){
    const lcid = com.lcid ?? DEFAULT_LCID;
    /** @type {Map<number, GuestDispatch>} */
    const proxies = new Map();
    /** Pointers held for values that are not proxies: an IUnknown, an enumerator. */
    /** @type {number[]} */
    const held = [];

    /**
     * @param {number} object @param {number} slot @param {number[]} args
     * @returns {Promise<number>} the HRESULT, signed
     */
    const callMethod = async(object, slot, args)=>{
        const entry = memory.method(object, slot);
        return (await com.call(entry, [wholeAddress(object), ...args], bridge.thread)) | 0;
    };
    /** @param {number} pointer */
    const addRef = pointer=>callMethod(pointer, ADD_REF, []);
    /** @param {number} pointer */
    const release = pointer=>callMethod(pointer, RELEASE, []);

    /**
     * Scratch memory for one call, freed whatever happens.
     *
     * @template T
     * @param {number} bytes @param {(block: number) => Promise<T>} use
     * @returns {Promise<T>}
     */
    const withBlock = async(bytes, use)=>{
        const block = wholeAddress(com.allocate(bytes));
        if (block === 0)
        {
            throw new ExternalError(E_OUTOFMEMORY);
        }
        try
        {
            return await use(block);
        }
        finally
        {
            com.free(block);
        }
    };

    /**
     * QueryInterface: the pointer, carrying a reference, or 0.
     *
     * @param {number} pointer @param {string} iid @returns {Promise<number>}
     */
    const queryInterface = (pointer, iid)=>withBlock(memory.pointerSize + GUID_SIZE, async block=>{
        const riid = block + memory.pointerSize;
        memory.setPtr(block, 0);
        memory.setGuid(riid, iid);
        const hr = await callMethod(pointer, QUERY_INTERFACE, [riid, block]);
        const found = memory.ptr(block);
        return hr < 0 ? 0 : found;
    });

    /**
     * A guest interface as a script value: its proxy, made once per pointer.
     *
     * @param {number} pointer @param {'dispatch' | 'unknown'} kind @param {boolean} owned
     * @returns {Promise<Value>}
     */
    const importInterface = async(pointer, kind, owned)=>{
        const own = hooks.findExported?.(pointer);
        if (own !== undefined)
        {
            if (owned)
            {
                await release(pointer);
            }
            return own;
        }
        if (kind === 'unknown')
        {
            const dispatch = await queryInterface(pointer, IID_IDISPATCH);
            if (dispatch === 0)
            {
                if (!owned)
                {
                    await addRef(pointer);
                }
                held.push(pointer);
                return unknownValue(pointer);
            }
            if (owned)
            {
                await release(pointer);
            }
            return importInterface(dispatch, 'dispatch', true);
        }
        const existing = proxies.get(pointer);
        if (existing)
        {
            if (owned)
            {
                await release(pointer);
            }
            return existing;
        }
        if (!owned)
        {
            await addRef(pointer);
        }
        const proxy = new GuestDispatch(bridge, pointer);
        proxies.set(pointer, proxy);
        return proxy;
    };

    /**
     * A value as an interface pointer with a reference for the receiver.
     *
     * @param {Value} value @returns {Promise<number>}
     */
    const exportInterface = async value=>{
        if (value instanceof GuestDispatch)
        {
            await addRef(value.pointer);
            return value.pointer;
        }
        if (value instanceof ForeignValue && value.vt === VT_UNKNOWN)
        {
            await addRef(value.value);
            return value.value;
        }
        return hooks.exportObject(value);
    };

    const codec = createVariantCodec(com, {
        import: importInterface, export: exportInterface, prepare: hooks.prepare,
        adopt: hooks.adopt,
    });
    const memory = codec.memory;
    const E = EXCEPINFO.at(memory.pointerSize);
    const P = DISPPARAMS.at(memory.pointerSize);
    const VARIANT_SIZE = variantSize(memory.pointerSize);

    /**
     * GetIDsOfNames for one name.
     *
     * @param {number} pointer @param {string} name @returns {Promise<number>}
     */
    const dispIdOf = (pointer, name)=>withBlock(GUID_SIZE + memory.pointerSize + 4
        + name.length * 2 + 2, async block=>{
        const names = block + GUID_SIZE;
        const out = names + memory.pointerSize;
        const text = out + 4;
        memory.fill(block, 0, GUID_SIZE);
        memory.writeWide(text, name);
        memory.setPtr(names, text);
        memory.set32(out, DISPID_UNKNOWN);
        const hr = await callMethod(pointer, GET_IDS_OF_NAMES, [block, names, 1, lcid, out]);
        if (hr < 0)
        {
            throw new ExternalError(hr);
        }
        return memory.i32(out);
    });

    /**
     * Invoke: the arguments first first, a put's value as the named
     * argument, the answer read when one is wanted. An argument `refs`
     * marks is passed as VT_BYREF|VT_VARIANT to a VARIANT of its own, and
     * what the object left there replaces it in `args`.
     *
     * @param {number} pointer @param {number} dispid @param {number} flags
     * @param {Value[]} args @param {{ value: Value } | null} put
     * @param {boolean[]} [refs]
     * @returns {Promise<Value>}
     */
    const invoke = (pointer, dispid, flags, args, put, refs)=>{
        const count = args.length + (put ? 1 : 0);
        const byRef = args.map((_arg, i)=>refs?.[i] === true);
        const referents = byRef.filter(Boolean).length;
        // The pointer-aligned parts first, the dwords and the IID after them.
        const size = P.SIZE + VARIANT_SIZE * (count + referents + 1) + E.SIZE + 8 + GUID_SIZE;
        return withBlock(size, async block=>{
            const params = block;
            const variants = params + P.SIZE;
            const referred = variants + VARIANT_SIZE * count;
            const result = referred + VARIANT_SIZE * referents;
            const excepinfo = result + VARIANT_SIZE;
            const named = excepinfo + E.SIZE;
            const argErr = named + 4;
            const iidNull = argErr + 4;
            memory.fill(block, 0, size);
            // DISPPARAMS lists its arguments last first, the named one before
            // all of them.
            let slot = 0;
            /** @type {number[]} */
            const written = [];
            /** @type {Map<number, number>} each by-reference argument's own VARIANT */
            const referentOf = new Map();
            try
            {
                if (put)
                {
                    await codec.write(variants, put.value);
                    written.push(variants);
                    slot++;
                }
                for (let i = args.length - 1; i >= 0; i--)
                {
                    const at = variants + VARIANT_SIZE * slot++;
                    if (byRef[i])
                    {
                        const target = referred + VARIANT_SIZE * referentOf.size;
                        await codec.write(target, args[i]);
                        referentOf.set(i, target);
                        memory.set16(at, VT_BYREF | VT_VARIANT);
                        memory.setPtr(at + 8, target);
                        continue;
                    }
                    await codec.write(at, args[i]);
                    written.push(at);
                }
                memory.setPtr(params + P.rgvarg, count > 0 ? variants : 0);
                memory.setPtr(params + P.rgdispidNamedArgs, put ? named : 0);
                memory.set32(params + P.cArgs, count);
                memory.set32(params + P.cNamedArgs, put ? 1 : 0);
                memory.set32(named, DISPID_PROPERTYPUT);
                const hr = await callMethod(pointer, INVOKE, [dispid >>> 0, iidNull, lcid, flags,
                    params, put ? 0 : result, excepinfo, argErr]);
                if (hr === DISP_E_EXCEPTION)
                {
                    throw await exception(excepinfo);
                }
                if (hr < 0)
                {
                    throw new ExternalError(hr);
                }
                for (const [i, target] of referentOf)
                {
                    referentOf.delete(i);
                    args[i] = await codec.read(target, true);
                }
                return put ? undefined : await codec.read(result, true);
            }
            finally
            {
                for (const at of [...written, ...referentOf.values()])
                {
                    await com.oleaut32('VariantClear', [at]);
                }
            }
        });
    };

    /**
     * What an EXCEPINFO says, its strings freed: deferred filling first,
     * when the object asked for it.
     *
     * @param {number} excepinfo @returns {Promise<ExternalError>}
     */
    const exception = async excepinfo=>{
        const deferred = memory.ptr(excepinfo + E.pfnDeferredFillIn);
        if (deferred !== 0)
        {
            await com.call(deferred, [excepinfo], bridge.thread);
        }
        const code = memory.u16(excepinfo + E.wCode);
        const scode = memory.i32(excepinfo + E.scode);
        const source = memory.ptr(excepinfo + E.bstrSource);
        const description = memory.ptr(excepinfo + E.bstrDescription);
        const help = memory.ptr(excepinfo + E.bstrHelpFile);
        const failure = new ExternalError(scode !== 0 ? scode : (0x800a0000 | code) | 0,
            codec.readBstr(description), codec.readBstr(source));
        for (const bstr of [source, description, help])
        {
            if (bstr !== 0)
            {
                await com.oleaut32('SysFreeString', [bstr]);
            }
        }
        return failure;
    };

    /**
     * The names IDispatchEx lists, where the object has it.
     *
     * @param {number} pointer @returns {Promise<string[]>}
     */
    const memberNames = async pointer=>{
        const ex = await queryInterface(pointer, IID_IDISPATCHEX);
        if (ex === 0)
        {
            return [];
        }
        try
        {
            // The DISPID, and the BSTR out a pointer's distance on.
            const name = memory.pointerSize;
            return await withBlock(name * 2, async block=>{
                const names = [];
                let id = DISPID_STARTENUM;
                for (;;)
                {
                    memory.set32(block, DISPID_UNKNOWN);
                    const hr = await callMethod(ex, GET_NEXT_DISP_ID, [FDEX_ENUM_DEFAULT,
                        id >>> 0, block]);
                    if (hr !== S_OK)
                    {
                        return names;
                    }
                    id = memory.i32(block);
                    memory.setPtr(block + name, 0);
                    if ((await callMethod(ex, GET_MEMBER_NAME, [id >>> 0, block + name])) >= 0)
                    {
                        const bstr = memory.ptr(block + name);
                        names.push(codec.readBstr(bstr));
                        if (bstr !== 0)
                        {
                            await com.oleaut32('SysFreeString', [bstr]);
                        }
                    }
                }
            });
        }
        finally
        {
            await release(ex);
        }
    };

    /**
     * The collection's IEnumVARIANT, walked one item at a time.
     *
     * @param {number} pointer
     * @returns {Promise<import('./external.js').ExternalEnumerator>}
     */
    const enumerate = async pointer=>{
        const size = VARIANT_SIZE + E.SIZE + P.SIZE + GUID_SIZE;
        const source = await withBlock(size, async block=>{
            const result = block;
            const excepinfo = result + VARIANT_SIZE;
            const params = excepinfo + E.SIZE;
            const iidNull = params + P.SIZE;
            memory.fill(block, 0, size);
            const hr = await callMethod(pointer, INVOKE, [DISPID_NEWENUM >>> 0, iidNull, lcid,
                DISPATCH_METHOD | DISPATCH_PROPERTYGET, params, result, excepinfo, 0]);
            if (hr === DISP_E_EXCEPTION)
            {
                throw await exception(excepinfo);
            }
            if (hr < 0)
            {
                throw new ExternalError(hr);
            }
            const vt = memory.u16(result);
            const unknown = vt === VT_UNKNOWN || vt === VT_DISPATCH ? memory.ptr(result + 8) : 0;
            const enumerator = unknown === 0 ? 0 : await queryInterface(unknown, IID_IENUMVARIANT);
            await com.oleaut32('VariantClear', [result]);
            if (enumerator === 0)
            {
                throw new ExternalError(DISP_E_UNKNOWNNAME);
            }
            return enumerator;
        });
        held.push(source);
        return {
            next: ()=>withBlock(VARIANT_SIZE + 4, async block=>{
                memory.fill(block, 0, VARIANT_SIZE + 4);
                const hr = await callMethod(source, ENUM_NEXT, [1, block, block + VARIANT_SIZE]);
                if (hr !== S_OK || memory.u32(block + VARIANT_SIZE) !== 1)
                {
                    return { done: true, value: undefined };
                }
                return { done: false, value: await codec.read(block, true) };
            }),
            reset: async()=>{
                await callMethod(source, ENUM_RESET, []);
            },
        };
    };

    const bridge = {
        /**
         * The guest thread the calls are made on: the one whose call into
         * the engine is being answered. Set by whoever takes that call.
         *
         * @type {unknown}
         */
        thread: undefined,
        /** Takes the calling thread, at the start of a call into the engine. */
        enter(){
            bridge.thread = com.callerThread?.();
        },
        codec,
        callMethod,
        queryInterface,
        importInterface,
        exportInterface,
        dispIdOf,
        invoke,
        memberNames,
        enumerate,
        /** Lets go of every guest pointer a script held. */
        async releaseAll(){
            const pointers = [...proxies.keys(), ...held];
            proxies.clear();
            held.length = 0;
            for (const pointer of pointers)
            {
                await release(pointer);
            }
        },
    };
    return bridge;
}

/** @typedef {ReturnType<typeof createGuestBridge>} GuestBridge */

/** A guest IDispatch, as an external object. */
export class GuestDispatch extends ExternalObject
{
    /** @param {GuestBridge} bridge @param {number} pointer */
    constructor(bridge, pointer){
        super();
        this.bridge = bridge;
        this.pointer = pointer;
        /** @type {Map<string, number>} DISPIDs by the name as the script spelled it */
        this.ids = new Map();
    }

    /** @param {string | null} name @returns {Promise<number>} */
    async id(name){
        if (name === null)
        {
            return DISPID_VALUE;
        }
        const known = this.ids.get(name);
        if (known !== undefined)
        {
            return known;
        }
        const id = await this.bridge.dispIdOf(this.pointer, name);
        this.ids.set(name, id);
        return id;
    }

    /** @param {string | null} name @param {Value[]} args */
    async get(name, args){
        return this.bridge.invoke(this.pointer, await this.id(name), DISPATCH_PROPERTYGET, args,
            null);
    }

    /** @param {string | null} name @param {Value} value @param {Value[]} args */
    async put(name, value, args){
        await this.bridge.invoke(this.pointer, await this.id(name), DISPATCH_PROPERTYPUT, args,
            { value });
    }

    /** @param {string | null} name @param {Value} value @param {Value[]} args */
    async putRef(name, value, args){
        await this.bridge.invoke(this.pointer, await this.id(name), DISPATCH_PROPERTYPUTREF,
            args, { value });
    }

    /**
     * @param {string | null} name @param {Value[]} args @param {boolean[]} [refs]
     */
    async call(name, args, refs){
        return this.bridge.invoke(this.pointer, await this.id(name),
            DISPATCH_METHOD | DISPATCH_PROPERTYGET, args, null, refs);
    }

    /** @param {string} name */
    async has(name){
        try
        {
            await this.id(name);
            return true;
        }
        catch (e){
            if (e instanceof ExternalError)
            {
                return false;
            }
            throw e;
        }
    }

    keys(){
        return this.bridge.memberNames(this.pointer);
    }

    enumerate(){
        return this.bridge.enumerate(this.pointer);
    }
}
