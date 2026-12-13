/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A flat guest address space under the bridge's own vtable publisher, for the seam tests. */

import assert from 'node:assert/strict';
import { createVtables } from '../../bridge/internal/vtable.js';

/** A flat address space with the bridge's vtable publisher over it. */
export function machine(){
    const bytes = new Uint8Array(4 << 20);
    let next = 0x100;

    /** @param {number} address @param {number} length */
    const readBytes = (address, length)=>bytes.slice(address, address + length);
    /** @param {number} address @param {Uint8Array} value */
    const writeBytes = (address, value)=>{
        bytes.set(value, address);
    };
    const memory = {
        readBytes,
        writeBytes,
        /** @param {number} address */
        readU32: address=>{
            const b = readBytes(address, 4);
            return (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0;
        },
        /** @param {number} address @param {number} value */
        writeU32: (address, value)=>writeBytes(address, new Uint8Array([
            value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff,
        ])),
    };
    /** @type {Map<number, any>} */
    const registered = new Map();
    let nextTrap = 1;
    /** @param {number} size */
    const allocate = size=>{
        const at = next;
        next += (size + 16) & ~15;
        return at;
    };
    const vtables = createVtables({
        memory,
        /** @param {string} name @param {any} fn */
        register: (name, fn)=>{
            const id = nextTrap++;
            registered.set(id, { name, fn });
            return id;
        },
        heap: { allocate },
    });
    return {
        memory,
        allocate,
        services: { readMemory: readBytes, writeMemory: writeBytes },
        /** @param {any} object @param {string} id */
        publishInterface: (object, id)=>vtables.publish(object, id),
        /** @param {any} object @param {string} id */
        unpublishInterface: (object, id)=>vtables.unpublish(object, id),
        /** @param {number} pointer @param {number} index @param {number[]} args */
        call(pointer, index, args = []){
            const table = memory.readU32(pointer);
            const entry = registered.get(memory.readU32(table + index * 4));
            assert.ok(entry, `slot ${index} has an implementation`);
            return entry.fn.handler([pointer, ...args]) >>> 0;
        },
        /**
         * A call whose answer may be a promise the bridge would park the
         * caller on: awaited here as the caller would be resumed.
         *
         * @param {number} pointer @param {number} index @param {number[]} args
         */
        async callParked(pointer, index, args = []){
            const table = memory.readU32(pointer);
            const entry = registered.get(memory.readU32(table + index * 4));
            assert.ok(entry, `slot ${index} has an implementation`);
            return (await entry.fn.handler([pointer, ...args])) >>> 0;
        },
        /** @param {number} pointer @param {number} index */
        argBytesOf(pointer, index){
            const table = memory.readU32(pointer);
            return registered.get(memory.readU32(table + index * 4)).fn.argBytes;
        },
        /** @param {number[]} dwords @returns {number} where they were placed */
        place(dwords){
            const at = allocate(Math.max(4, dwords.length * 4));
            dwords.forEach((dword, index)=>memory.writeU32(at + index * 4, dword));
            return at;
        },
        /** @param {Uint8Array} data @returns {number} */
        placeBytes(data){
            const at = allocate(Math.max(4, data.length));
            writeBytes(at, data);
            return at;
        },
        /** @param {string} text @returns {number} a NUL-terminated string */
        placeString(text){
            return this.placeBytes(Uint8Array.from([...[...text].map(c=>c.charCodeAt(0)), 0]));
        },
        /** @param {string} guid @returns {number} */
        placeGuid(guid){
            const hex = guid.replace(/[{}-]/g, '');
            const data1 = parseInt(hex.slice(0, 8), 16);
            const data2 = parseInt(hex.slice(8, 12), 16);
            const data3 = parseInt(hex.slice(12, 16), 16);
            const tail = [];
            for (let index = 16; index < 32; index += 2)
            {
                tail.push(parseInt(hex.slice(index, index + 2), 16));
            }
            return this.placeBytes(Uint8Array.from([
                data1 & 0xff, data1 >>> 8 & 0xff, data1 >>> 16 & 0xff, data1 >>> 24 & 0xff,
                data2 & 0xff, data2 >>> 8, data3 & 0xff, data3 >>> 8, ...tail,
            ]));
        },
    };
}

