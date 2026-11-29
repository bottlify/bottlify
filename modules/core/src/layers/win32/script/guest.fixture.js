/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A guest for the scripting runtime's tests: flat memory with a heap that
 * notices a double free and reports what is still allocated, functions at
 * addresses that a call reaches, COM vtables for host objects as the
 * bridge publishes them, the OLEAUT32 exports the runtime calls, and a
 * guest-side IDispatch written against the ABI with its own small VARIANT
 * reading -- not the runtime's, so a test of the runtime's is not the
 * runtime agreeing with itself. Its structures are laid out by hand from
 * the ABI at either width: a 64-bit guest's pointers are eight bytes, and
 * its memory starts past 4 GiB, so a pointer cut to a dword misses it.
 */

import { test } from 'node:test';
import { guestOver } from '../common/guest.fixture.js';

const S_OK = 0;
const E_NOINTERFACE = 0x80004002 | 0;
const DISP_E_UNKNOWNNAME = 0x80020006 | 0;
const DISP_E_MEMBERNOTFOUND = 0x80020003 | 0;
const DISP_E_EXCEPTION = 0x80020009 | 0;
const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';
const IID_IENUMVARIANT = '{00020404-0000-0000-C000-000000000046}';
const DISPID_PROPERTYPUT = -3;
const DISPID_NEWENUM = -4;

/**
 * Bytes of one element, by VARTYPE, as SafeArrayCreate sizes them: a BSTR's
 * and an interface's a pointer, a VARIANT's 8 and two of them.
 *
 * @param {number} P
 */
const elementBytesOf = P=>new Map([[2, 2], [3, 4], [4, 4], [5, 8], [7, 8], [8, P], [9, P],
    [11, 2], [12, 8 + 2 * P], [13, P], [17, 1]]);

/** @param {number} [size] @param {4 | 8} [pointerSize] */
export function createFakeGuest(size = 1 << 22, pointerSize = 4){
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    const P = pointerSize;
    const base = P === 8 ? 2 ** 32 : 0;
    const guest = guestOver(bytes, P, [], 0, base);
    /** A VARIANT: the type, three reserved words, the value at 8, as big as a record's two pointers. */
    const VARIANT = 8 + 2 * P;
    /** DISPPARAMS: rgvarg, rgdispidNamedArgs, cArgs, cNamedArgs. */
    const PARAMS = { named: P, count: 2 * P, namedCount: 2 * P + 4 };
    /** EXCEPINFO: two words, then a pointer each, scode last. */
    const EXCEPINFO = { source: P, description: 2 * P, scode: 7 * P, size: 8 * P };
    /** SAFEARRAY: cDims, fFeatures, cbElements, cLocks, pvData, the bounds. */
    const ARRAY = { data: P === 8 ? 16 : 12, bounds: P === 8 ? 24 : 16 };
    let top = base + 0x10000;
    /** @type {Map<number, number>} */
    const live = new Map();
    /** @type {Map<number, (args: number[]) => number | Promise<number>>} */
    const functions = new Map();
    let nextEntry = 0x7f000000;

    const memory = {
        ...guest,
        /** @param {number} a @param {number} v */
        setU16: (a, v)=>guest.set16(a, v),
        /** @param {number} a @param {number} v */
        setU32: (a, v)=>guest.set32(a, v),
        /** @param {number} a @param {number} units */
        wide: (a, units)=>guest.text(a, true, units * 2, true),
        /** @param {number} a */
        wideString: a=>guest.wstr(a),
        /** @param {number} a @param {string} text */
        setWide: (a, text)=>guest.writeWide(a, text),
    };

    /** @param {number} count @returns {number} */
    const allocate = count=>{
        const at = top;
        top += (Math.max(count, 1) + 15) & ~15;
        if (top > base + size)
        {
            return 0;
        }
        guest.fill(at, 0xcd, count);
        live.set(at, count);
        return at;
    };
    /** @param {number} at */
    const free = at=>{
        if (at === 0)
        {
            return;
        }
        if (!live.delete(at))
        {
            throw new Error(`free of 0x${at.toString(16)}, which is not allocated`);
        }
    };

    /** @param {(args: number[]) => number | Promise<number>} handler @returns {number} */
    const entry = handler=>{
        const at = nextEntry;
        nextEntry += 4;
        functions.set(at, handler);
        return at;
    };
    /** @param {number} at @param {number[]} args */
    const call = (at, args)=>{
        const handler = functions.get(at >>> 0);
        if (!handler)
        {
            throw new Error(`no function at 0x${(at >>> 0).toString(16)}`);
        }
        return handler(args);
    };
    /**
     * Calls a method of an object through its vtable.
     *
     * @param {number} object @param {number} slot @param {number[]} args
     */
    const callMethod = (object, slot, args)=>call(guest.method(object, slot), [object, ...args]);

    /**
     * An object whose methods are these functions, `this` first in each
     * one's arguments.
     *
     * @param {((args: number[]) => number | Promise<number>)[]} methods @returns {number}
     */
    const guestObject = methods=>{
        const vtable = allocate(methods.length * P);
        methods.forEach((method, slot)=>guest.setPtr(vtable + slot * P, entry(method)));
        const object = allocate(P);
        guest.setPtr(object, vtable);
        return object;
    };

    /** @type {Map<object, number>} */
    const publishedRecords = new Map();
    /** @type {Map<number, any>} */
    const publishedObjects = new Map();
    /**
     * A host COM object's interface in guest memory, as the bridge
     * publishes one: IUnknown's three answered from the object model.
     *
     * @param {any} object @param {string} iid @returns {number}
     */
    const publish = (object, iid)=>{
        const record = object.interfaceFor(iid);
        if (!record)
        {
            return 0;
        }
        const known = publishedRecords.get(record);
        if (known !== undefined)
        {
            return known;
        }
        const pointer = guestObject(record.methods.map((/** @type {any} */ method)=>{
            /** @type {(args: number[]) => number | Promise<number>} */
            let handler;
            switch (method.builtin)
            {
                case 'queryInterface':
                    handler = ([, riid, out])=>{
                        const found = object.queryInterface(memory.guid(riid));
                        guest.setPtr(out, found ? publish(object, found.id) : 0);
                        return found ? S_OK : E_NOINTERFACE;
                    };
                    break;
                case 'addRef':
                    handler = ()=>object.addRef();
                    break;
                case 'release':
                    handler = ()=>object.release();
                    break;
                default:
                    handler = ([, ...args])=>method.invoke(object, args);
                    break;
            }
            return handler;
        }));
        publishedRecords.set(record, pointer);
        publishedObjects.set(pointer, object);
        return pointer;
    };

    /** @param {string} text @returns {number} */
    const sysAllocString = text=>{
        const block = allocate(4 + text.length * 2 + 2);
        memory.setU32(block, text.length * 2);
        memory.setWide(block + 4, text);
        return block + 4;
    };
    /** @param {number} bstr @returns {string} */
    const readBstr = bstr=>(bstr === 0 ? '' : memory.wide(bstr, memory.u32(bstr - 4) / 2));

    /** @param {number} variant @returns {Promise<void>} */
    const variantClear = async variant=>{
        const vt = memory.u16(variant);
        if ((vt & 0x4000) === 0)
        {
            if ((vt & 0x2000) !== 0)
            {
                await safeArrayDestroy(guest.ptr(variant + 8));
            }
            else if (vt === 8)
            {
                free(guest.ptr(variant + 8) - 4);
            }
            else if ((vt === 9 || vt === 13) && guest.ptr(variant + 8) !== 0)
            {
                await callMethod(guest.ptr(variant + 8), 2, []);
            }
        }
        guest.fill(variant, 0, VARIANT);
    };
    /** @param {number} array */
    const safeArrayDestroy = async array=>{
        const dims = memory.u16(array);
        const elementBytes = memory.u32(array + 4);
        const data = guest.ptr(array + ARRAY.data);
        const type = memory.u32(array - 4);
        let count = 1;
        for (let d = 0; d < dims; d++)
        {
            count *= memory.u32(array + ARRAY.bounds + d * 8);
        }
        for (let i = 0; i < count; i++)
        {
            const at = data + i * elementBytes;
            if (type === 12)
            {
                await variantClear(at);
            }
            else if (type === 8 && guest.ptr(at) !== 0)
            {
                free(guest.ptr(at) - 4);
            }
        }
        free(data);
        free(array - P);
    };

    /** @type {Record<string, (args: number[]) => number | Promise<number>>} */
    const oleaut32 = {
        SysAllocStringLen: ([source, length])=>{
            const bstr = sysAllocString('\0'.repeat(length));
            if (source !== 0)
            {
                guest.setBytes(bstr, guest.snapshot(source, length * 2));
            }
            return bstr;
        },
        SysFreeString: ([bstr])=>{
            if (bstr !== 0)
            {
                free(bstr - 4);
            }
            return 0;
        },
        VariantClear: async([variant])=>{
            await variantClear(variant);
            return S_OK;
        },
        // The VARTYPE is kept in the four bytes before the descriptor, as
        // FADF_HAVEVARTYPE arrays keep it.
        SafeArrayCreate: ([vt, dims, bounds])=>{
            const elementBytes = elementBytesOf(P).get(vt) ?? 0;
            let count = 1;
            for (let d = 0; d < dims; d++)
            {
                count *= memory.u32(bounds + d * 8);
            }
            const block = allocate(P + ARRAY.bounds + dims * 8);
            const array = block + P;
            const data = allocate(count * elementBytes);
            guest.fill(data, 0, count * elementBytes);
            guest.fill(block, 0, P + ARRAY.bounds);
            memory.setU32(array - 4, vt);
            memory.setU16(array, dims);
            memory.setU32(array + 4, elementBytes);
            guest.setPtr(array + ARRAY.data, data);
            for (let d = 0; d < dims; d++)
            {
                guest.setBytes(array + ARRAY.bounds + (dims - 1 - d) * 8,
                    guest.snapshot(bounds + d * 8, 8));
            }
            return array;
        },
        SafeArrayDestroy: async([array])=>{
            await safeArrayDestroy(array);
            return S_OK;
        },
    };

    /** @type {import('./variant.js').GuestCom} */
    const com = {
        call: (at, args)=>call(at, args),
        guest,
        allocate,
        free,
        oleaut32: (name, args)=>{
            const handler = oleaut32[name];
            if (!handler)
            {
                throw new Error(`OLEAUT32 ${name} is not in the fixture`);
            }
            return handler(args);
        },
    };

    /**
     * A VARIANT, read as a test reads one: what it holds, plainly.
     *
     * @param {number} variant @returns {any}
     */
    const readVariant = variant=>{
        const vt = memory.u16(variant);
        switch (vt)
        {
            // An argument passed by reference, as VBScript passes a variable.
            case 0x400c: return readVariant(guest.ptr(variant + 8));
            case 0: return undefined;
            case 1: return null;
            case 2: return guest.i16(variant + 8);
            case 3: return memory.i32(variant + 8);
            case 5: return memory.f64(variant + 8);
            case 7: return { date: memory.f64(variant + 8) };
            case 8: return readBstr(guest.ptr(variant + 8));
            case 9: case 13: return { pointer: guest.ptr(variant + 8) };
            case 11: return memory.u16(variant + 8) !== 0;
            default: return { vt };
        }
    };
    /**
     * Writes a plain value as a VARIANT: an integer as VT_I4, any other
     * number as VT_R8, a string as a new BSTR, `{ pointer }` as a
     * VT_DISPATCH it adds a reference to.
     *
     * @param {number} variant @param {any} value
     */
    const writeVariant = async(variant, value)=>{
        guest.fill(variant, 0, VARIANT);
        if (value === undefined)
        {
            return;
        }
        if (value === null)
        {
            memory.setU16(variant, 1);
        }
        else if (typeof value === 'boolean')
        {
            memory.setU16(variant, 11);
            memory.setU16(variant + 8, value ? 0xffff : 0);
        }
        else if (typeof value === 'number' && Number.isInteger(value))
        {
            memory.setU16(variant, 3);
            guest.set32(variant + 8, value);
        }
        else if (typeof value === 'number')
        {
            memory.setU16(variant, 5);
            memory.setF64(variant + 8, value);
        }
        else if (typeof value === 'string')
        {
            memory.setU16(variant, 8);
            guest.setPtr(variant + 8, sysAllocString(value));
        }
        else if (typeof value.pointer === 'number')
        {
            memory.setU16(variant, 9);
            guest.setPtr(variant + 8, value.pointer);
            await callMethod(value.pointer, 1, []);
        }
    };

    /**
     * A guest IDispatch over a table of members, each `{ get, put, call }`
     * on plain values, matched without case. Every Invoke is recorded.
     *
     * @param {Record<string, { get?: (args: any[]) => any, put?: (value: any, args: any[]) => void,
     *     call?: (args: any[]) => any }>} members
     * @param {{ items?: any[], value?: () => any }} [extra]
     */
    const dispatchObject = (members, extra = {})=>{
        const names = Object.keys(members);
        const state = {
            refs: 1,
            /** @type {{ name: string, flags: number, args: any[] }[]} */
            invokes: [],
            pointer: 0,
        };
        /** @param {number} self @param {number} riid @param {number} out */
        const queryInterface = (self, riid, out)=>{
            const iid = memory.guid(riid);
            if (iid === IID_IUNKNOWN || iid === IID_IDISPATCH)
            {
                state.refs++;
                guest.setPtr(out, self);
                return S_OK;
            }
            guest.setPtr(out, 0);
            return E_NOINTERFACE;
        };
        state.pointer = guestObject([
            ([self, riid, out])=>queryInterface(self, riid, out),
            ()=>++state.refs,
            ()=>--state.refs,
            ([, out])=>{
                memory.setU32(out, 0);
                return S_OK;
            },
            ()=>0x8002000b | 0,
            ([, , namesAt, count, , out])=>{
                const name = memory.wideString(guest.ptr(namesAt)).toLowerCase();
                const index = names.findIndex(known=>known.toLowerCase() === name);
                for (let i = 0; i < count; i++)
                {
                    memory.setU32(out + i * 4, i === 0 && index >= 0 ? index + 1 : -1);
                }
                return index >= 0 ? S_OK : DISP_E_UNKNOWNNAME;
            },
            async([, id, , , flags, params, result, excepinfo])=>{
                const variants = guest.ptr(params);
                const count = memory.u32(params + PARAMS.count);
                const named = memory.u32(params + PARAMS.namedCount);
                /** @type {any[]} */
                const args = [];
                for (let i = count - 1; i >= named; i--)
                {
                    args.push(readVariant(variants + i * VARIANT));
                }
                const putting = named > 0
                    && memory.i32(guest.ptr(params + PARAMS.named)) === DISPID_PROPERTYPUT;
                const putValue = putting ? readVariant(variants) : undefined;
                if ((id | 0) === DISPID_NEWENUM)
                {
                    const enumerator = itemsEnumerator(extra.items ?? []);
                    memory.setU16(result, 13);
                    guest.setPtr(result + 8, enumerator);
                    return S_OK;
                }
                const name = (id | 0) === 0 ? '' : names[id - 1];
                state.invokes.push({ name, flags, args: putValue === undefined
                    ? args : [...args, putValue] });
                const member = (id | 0) === 0 ? { get: extra.value } : members[name];
                if (!member)
                {
                    return DISP_E_MEMBERNOTFOUND;
                }
                try
                {
                    let answer;
                    if ((flags & 4) !== 0 && member.put)
                    {
                        member.put(putValue, args);
                    }
                    else if ((flags & 1) !== 0 && member.call)
                    {
                        answer = await member.call(args);
                    }
                    else if ((flags & 2) !== 0 && member.get)
                    {
                        answer = await member.get(args);
                    }
                    else
                    {
                        return DISP_E_MEMBERNOTFOUND;
                    }
                    if (result !== 0)
                    {
                        await writeVariant(result, answer);
                    }
                    return S_OK;
                }
                catch (e){
                    guest.fill(excepinfo, 0, EXCEPINFO.size);
                    guest.setPtr(excepinfo + EXCEPINFO.source, sysAllocString('Fixture'));
                    guest.setPtr(excepinfo + EXCEPINFO.description,
                        sysAllocString(e instanceof Error ? e.message : String(e)));
                    memory.setU32(excepinfo + EXCEPINFO.scode, 0x800a0001);
                    return DISP_E_EXCEPTION;
                }
            },
        ]);
        return state;
    };

    /**
     * An IEnumVARIANT over plain values.
     *
     * @param {any[]} items @returns {number}
     */
    const itemsEnumerator = items=>{
        let at = 0;
        return guestObject([
            ([self, riid, out])=>{
                const iid = memory.guid(riid);
                const known = iid === IID_IUNKNOWN || iid === IID_IENUMVARIANT;
                guest.setPtr(out, known ? self : 0);
                return known ? S_OK : E_NOINTERFACE;
            },
            ()=>1,
            ()=>0,
            async([, count, variants, fetched])=>{
                let n = 0;
                while (n < count && at < items.length)
                {
                    await writeVariant(variants + n * VARIANT, items[at++]);
                    n++;
                }
                if (fetched !== 0)
                {
                    memory.setU32(fetched, n);
                }
                return n === count ? S_OK : 1;
            },
            ([, count])=>{
                at += count;
                return S_OK;
            },
            ()=>{
                at = 0;
                return S_OK;
            },
        ]);
    };

    return {
        bytes, view, memory, guest, base, pointerSize, variantBytes: VARIANT, com, allocate,
        free, live, entry, call, callMethod, guestObject,
        publish, publishedObjects, readBstr, sysAllocString, readVariant, writeVariant,
        dispatchObject,
    };
}

/** @typedef {ReturnType<typeof createFakeGuest>} FakeGuest */

/**
 * A test run at both widths, named with its width: the same body given a
 * 32-bit guest's pointer size, then a 64-bit one's.
 *
 * @param {string} name @param {(pointerSize: 4 | 8) => Promise<void>} body
 */
export function testAtWidths(name, body){
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        test(`${name}, ${pointerSize * 8}-bit`, ()=>body(pointerSize));
    }
}
