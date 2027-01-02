/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { createComRegistry } from '../ole32/objects.js';
import { guestOver, piecesVolume } from '../common/guest.fixture.js';
import { createWindowscodecs } from './functions.js';

const S_OK = 0;

/**
 * The imaging component over a flat memory from `base`, every object of ours
 * called straight through its interface records, as the bridge would.
 *
 * @param {4 | 8} [pointerSize] @param {number} [base]
 */
export function setupCodecs(pointerSize = 4, base = 0, /** @type {Record<string, any>} */ extra = {}){
    const bytes = new Uint8Array(0x800000);
    const view = new DataView(bytes.buffer);
    const guest = guestOver(bytes, pointerSize, [], 0, base);
    /** @type {Map<number, any>} */
    const records = new Map();
    /** @type {Map<any, number>} */
    const pointers = new Map();
    let nextPointer = base + 0x100000;
    let nextBlock = base + 0x1000;
    /** @type {string[]} */
    const said = [];
    const registry = createComRegistry();
    /** The heap blocks handed out and not given back, by address: their sizes. */
    const live = new Map();
    const host = {
        registry,
        vtables: {
            publish: (/** @type {any} */ object, /** @type {string} */ iid)=>{
                const record = object.interfaceFor(iid);
                if (!record)
                {
                    return 0;
                }
                if (!pointers.has(record))
                {
                    nextPointer += 0x10;
                    pointers.set(record, nextPointer);
                    records.set(nextPointer, record);
                }
                return /** @type {number} */ (pointers.get(record));
            },
        },
        objectAt: (/** @type {number} */ pointer)=>records.get(pointer)?.object ?? null,
        heap: {
            allocate: (/** @type {number} */ size)=>{
                const at = nextBlock;
                nextBlock += (size + 15) & ~15;
                live.set(at, size);
                return at;
            },
            free: (/** @type {number} */ at)=>void live.delete(at),
        },
        guest,
        callGuest: ()=>Promise.reject(new Error('no guest objects here')),
        currentThread: ()=>undefined,
        files: piecesVolume({}),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`),
        ...extra,
    };
    const exports = createWindowscodecs(/** @type {any} */ (host));
    let scratch = base + 0x780000;
    /** A block of the test's own. @param {number} size */
    const block = size=>{
        const at = scratch;
        scratch += (size + 15) & ~15;
        return at;
    };
    /** @param {string} guid */
    const guidAt = guid=>{
        const at = block(16);
        guest.setGuid(at, guid);
        return at;
    };
    /**
     * A method of an object of ours by name, through the interface at `pointer`.
     *
     * @param {number} pointer @param {string} name @param {number[]} args
     */
    const call = async(pointer, name, args)=>{
        const record = records.get(pointer);
        const method = record.methods.find((/** @type {any} */ m)=>m.name === name);
        assert.ok(method, `${name} on the interface at ${pointer.toString(16)}`);
        return (await method.invoke(record.object, args)) | 0;
    };
    const u32 = (/** @type {number} */ at)=>guest.u32(at);
    const ptr = (/** @type {number} */ at)=>guest.ptr(at);
    const factory = async()=>{
        const out = block(8);
        assert.equal(await exports.WICCreateImagingFactory_Proxy.handler([0x237, out]), S_OK);
        return ptr(out);
    };
    /**
     * Makes something through the factory and answers its pointer.
     *
     * @param {number} f @param {string} name @param {number[]} args
     */
    const made = async(f, name, args = [])=>{
        const out = block(8);
        assert.equal(await call(f, name, [...args, out]), S_OK, name);
        return ptr(out);
    };
    /** Doubles as a method takes them: each its low dword and its high. @param {number[]} values */
    const doubles = (...values)=>[...new Uint32Array(Float64Array.from(values).buffer)];
    return { doubles, host, bytes, view, guest, said, registry, exports, block, guidAt, call,
        u32, ptr, factory, made, live, records, heap: host.heap, vtables: host.vtables };
}
