/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What every WIC object here is made with: its interfaces from wincodec.h's
 * layout (a derived interface repeating its bases' methods first), each
 * method's answer a CodecError turned into its HRESULT, a method this build
 * does not give said once as a divergence and answered E_NOTIMPL, and guest
 * memory read and written through the host.
 */

import { createComObject } from '../ole32/objects.js';
import { CodecError } from './frames.js';
import { INTERFACES } from './layout.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';

export const S_OK = 0;
export const S_FALSE = 1;
export const E_NOTIMPL = 0x80004001 | 0;
export const E_NOINTERFACE = 0x80004002 | 0;
export const E_POINTER = 0x80004003 | 0;
export const E_FAIL = 0x80004005 | 0;
export const E_OUTOFMEMORY = 0x8007000e | 0;
export const E_INVALIDARG = 0x80070057 | 0;

/**
 * Pixels GDI handed over, top-down BGRA in a block of the process's heap: the
 * taker reads them there and gives the block back (`free`).
 *
 * @typedef {{ width: number, height: number, at: number, alpha: boolean,
 *     free: () => void }} HeldPixels
 */

/**
 * What WIC needs of the rest of the system.
 *
 * @typedef {Object} CodecsHost
 * @property {import('../ole32/objects.js').ComRegistry} registry
 * @property {{ publish: (object: import('../ole32/objects.js').ComObject, iid: string) => number }}
 *     vtables
 * @property {(pointer: number) => any} objectAt  the object behind a pointer this engine published
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => void }} heap
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(call: { entry: number, args: number[], thread?: unknown }) => Promise<number>}
 *     callGuest
 * @property {() => unknown} currentThread
 * @property {import('../kernel32/vfs.js').NamedFiles & {
 *     read: (node: any, offset: number, length: number)
 *         => Uint8Array | Promise<Uint8Array> }} files
 *     the volume, whose files the codecs read into the process or as a stream
 * @property {(handle: number) => { path: string, node: any } | null} [fileOf]
 *     the open file a handle names, or null for none
 * @property {(handle: number) => HeldPixels | null} [bitmapOf]  an HBITMAP's pixels, top-down
 * @property {(handle: number) => HeldPixels | null} [iconOf]  an HICON's pixels, its mask
 *     made alpha
 * @property {(section: number, offset: number, bytes: number) => number} [mapSection]
 *     a view of a section, 0 when it cannot be had
 * @property {(api: string, detail: string, kind?: string) => void} [divergence]
 */

/**
 * The methods of an interface and its bases, IUnknown's left out, and the
 * chain of interfaces from the first base on.
 *
 * @param {string} name
 * @returns {{ chain: string[], methods: import('./layout.js').InterfaceLayout['methods'] }}
 */
export function flatten(name){
    /** @type {string[]} */
    const chain = [];
    for (let at = name; at !== 'IUnknown'; at = INTERFACES[at].base)
    {
        if (!INTERFACES[at])
        {
            throw new Error(`no layout for ${at}`);
        }
        chain.unshift(at);
    }
    return { chain, methods: chain.flatMap(n=>INTERFACES[n].methods) };
}

/**
 * @typedef {(object: import('../ole32/objects.js').ComObject, args: number[])
 *     => number | Promise<number>} Method
 */

/** @param {CodecsHost} host */
export function createKit(host){
    /** @type {Set<string>} */
    const said = new Set();
    /**
     * Each object's definition: COM's registry makes its own object of a
     * class's definition, so a class registered with it hands over the
     * definition one of ours was made of (its state lives in the closures).
     *
     * @type {WeakMap<object, import('../ole32/objects.js').ComClassDefinition>}
     */
    const definitions = new WeakMap();
    /** @param {string} api @param {string} detail */
    const diverge = (api, detail)=>{
        if (!said.has(`${api}:${detail}`))
        {
            said.add(`${api}:${detail}`);
            host.divergence?.(api, detail);
        }
    };

    /** @param {unknown} e @returns {number} */
    const answer = e=>{
        if (e instanceof CodecError)
        {
            return e.hr;
        }
        throw e;
    };

    /** @param {Method} fn @returns {Method} */
    const guarded = fn=>(object, args)=>{
        try
        {
            const result = fn(object, args);
            return typeof result === 'number' ? result : result.catch(answer);
        }
        catch (e){
            return answer(e);
        }
    };

    /**
     * Interface descriptors for `names` and every base of theirs, each method
     * the implementation's or, missing there, E_NOTIMPL said once.
     *
     * @param {string[]} names @param {Record<string, Method>} impl
     * @returns {import('../ole32/objects.js').ComInterfaceDescriptor[]}
     */
    const descriptors = (names, impl)=>{
        /** @type {Map<string, import('../ole32/objects.js').ComInterfaceDescriptor>} */
        const out = new Map();
        for (const name of names)
        {
            const { chain } = flatten(name);
            chain.forEach((link, i)=>{
                const { iid } = INTERFACES[link];
                if (out.has(iid))
                {
                    return;
                }
                const methods = flatten(chain[i]).methods.map(([method, argBytes, marshal])=>{
                    const own = impl[method];
                    return { name: method, argBytes, ...marshal, invoke: own ? guarded(own)
                        : ()=>{
                            diverge(`${link}::${method}`, 'not provided');
                            return E_NOTIMPL;
                        } };
                });
                out.set(iid, { id: iid, methods });
            });
        }
        return [...out.values()];
    };

    const { guest } = host;
    /** A double passed by value: its two halves among the arguments. @param {number} lo @param {number} hi */
    const doubleOf = (lo, hi)=>{
        const view = new DataView(new ArrayBuffer(8));
        view.setUint32(0, lo >>> 0, true);
        view.setUint32(4, hi >>> 0, true);
        return view.getFloat64(0, true);
    };
    /** A WICRect, or null for a null pointer. @param {number} at */
    const rect = at=>(at === 0 ? null : { x: guest.i32(at), y: guest.i32(at + 4),
        width: guest.i32(at + 8), height: guest.i32(at + 12) });

    /**
     * A WIC string getter's contract: (cch, buffer, pcchActual). The length
     * with its NUL is said whenever there is somewhere to say it, before a
     * size with no buffer is refused (Wine's info test); a buffer too small
     * answers WINCODEC_ERR_INSUFFICIENTBUFFER.
     *
     * @param {string} text @param {number} cch @param {number} buffer @param {number} actual
     */
    const giveString = (text, cch, buffer, actual)=>{
        if (actual === 0)
        {
            return E_INVALIDARG;
        }
        guest.set32(actual, text.length + 1);
        if (buffer === 0)
        {
            return cch === 0 ? S_OK : E_INVALIDARG;
        }
        if (cch < text.length + 1)
        {
            return 0x88982f8c | 0;
        }
        guest.setBytes(buffer, utf16z(text));
        return S_OK;
    };

    /**
     * A guest object's method by its vtable slot, its HRESULT.
     *
     * @param {unknown} thread @param {number} pointer @param {number} slot @param {number[]} args
     */
    const method = (thread, pointer, slot, args)=>host.callGuest({
        entry: guest.method(pointer, slot),
        args: [wholeAddress(pointer), ...args.map(wholeAddress)],
        ...(thread === undefined ? {} : { thread }) }).then(hr=>hr | 0);

    /**
     * An object of ours, made with the interfaces named and published
     * through `out` as the first; at no `out`, released and E_INVALIDARG.
     *
     * @param {string} clsid @param {string[]} names @param {Record<string, Method>} impl
     * @param {any} state
     * @param {{ destroy?: () => void, lastRelease?: () => Promise<void> | void }} [hooks]
     */
    const make = (clsid, names, impl, state, hooks = {})=>{
        const definition = { interfaces: descriptors(names, impl), state, ...hooks };
        const object = createComObject(clsid, definition);
        definitions.set(object, definition);
        return object;
    };

    /**
     * Publishes `object` as `name` into `out`; with no `out` releases it.
     *
     * @param {import('../ole32/objects.js').ComObject} object @param {string} name
     * @param {number} out
     */
    const hand = (object, name, out)=>{
        if (out === 0)
        {
            object.release();
            return E_INVALIDARG;
        }
        const pointer = host.vtables.publish(object, INTERFACES[name].iid);
        guest.setPtr(out, pointer);
        return pointer === 0 ? E_OUTOFMEMORY : S_OK;
    };

    /** @param {import('../ole32/objects.js').ComObject} object */
    const definitionOf = object=>/** @type {import('../ole32/objects.js').ComClassDefinition} */ (
        definitions.get(object));

    return { diverge, descriptors, make, definitionOf, hand, method, doubleOf, rect, giveString };
}

/** @typedef {ReturnType<typeof createKit>} Kit */
