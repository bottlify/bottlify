/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OLE libraries' objects for the sweep of `graphics/seam/wide.fixture.js`: made in a
 * process whose program's memory lies past 4 GiB, the program's own objects there too. A
 * pointer a method calls through, or hands on, is one it read.
 */

import assert from 'node:assert/strict';
import { after } from 'node:test';

import { parametersOf, partsOf } from '../../../system/signature.js';
import { createAccessors } from '../../memory/internal/accessors.js';
import { Access, RegionKind, createRegionMap } from '../../memory/internal/regions.js';
import { asDeclared } from '../common/com-declared.fixture.js';
import { createGuest } from '../common/guest.js';
import { oleProcess } from './ole2.fixture.js';
import { createStorageFunctions } from './storage.js';

/**
 * A process of the sweep's (`processAt`), by what is used of it here.
 *
 * @typedef {{ base: number, memory: any, far: Uint8Array, seen: Set<number>, vtables: any,
 *     allocateFar: (bytes: number) => number, end: () => void,
 *     call: (pointer: number, slot: number, args: number[]) => any }} WideProcess
 *
 * @typedef {{ given?: Record<string, (number | null)[][]>,
 *     before?: Record<string, (process: any, pointer: number,
 *         part: (word: number) => number) => unknown>, only?: readonly string[] }} Calls
 */

/** The process's own memory and the program's, through the engine's accessors. */
/** @type {WeakMap<object, import('../common/guest.js').Guest>} */
const guests = new WeakMap();
/** @param {WideProcess} process */
export function guestOf(process){
    const made = guests.get(process);
    if (made)
    {
        return made;
    }
    const { memory, base, far } = process;
    const regions = createRegionMap();
    for (const [name, at, size] of /** @type {const} */ ([['own', 0x1000, 0x1ff000],
        ['program', base, far.length]]))
    {
        regions.register({ name, base: at, size, kind: RegionKind.STACK,
            access: Access.READ_WRITE });
    }
    const read = (/** @type {number} */ address, /** @type {number} */ length)=>
        /** @type {Uint8Array} */ (/** @type {any} */ (memory).readMemory(address, length));
    const write = (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>
        /** @type {any} */ (memory).writeMemory(address, bytes);
    const accessors = createAccessors({ regions, raw: {
        readPhysical: read,
        contiguousPhysical: read,
        foldPhysical: (address, length, take, seed)=>take(seed, 0, read(address, length)),
        snapshotPhysical: read,
        writePhysicalInto: (address, length, make)=>{
            const bytes = read(address, length);
            make(bytes, 0);
            write(address, bytes);
        },
        writePhysical: write,
        readU32: address=>new DataView(read(address, 4).buffer).getUint32(0, true),
        writeU32Data: (address, value)=>
            write(address, new Uint8Array(Uint32Array.of(value).buffer)),
    } });
    // Told before its region is looked for: one that was cut has none.
    const told = Object.fromEntries(Object.entries(accessors).map(([name, one])=>[name,
        typeof one !== 'function' ? one : (/** @type {any[]} */ ...args)=>{
            process.seen.add(args[0]);
            return /** @type {Function} */ (one)(...args);
        }]));
    const guest = createGuest(/** @type {any} */ (told), memory.guest.pointerSize);
    guest.run = memory.guest.run;
    guests.set(process, guest);
    return guest;
}

/**
 * The tables published that are not as their headers declare them. Said once the file's tests are
 * done: a method that hands one out is called by a sweep, which takes a throw for a read.
 *
 * @type {Set<string>}
 */
const undeclared = new Set();
after(()=>assert.deepEqual([...undeclared], []));

/** @type {WeakMap<object, { ole: any, storage: any }>} */
const envs = new WeakMap();
/** The methods behind each pointer published in a process. @type {WeakMap<object, Map<number, any[]>>} */
const shown = new WeakMap();

/**
 * What the OLE libraries are made over, in `process`: one for its life.
 *
 * @param {WideProcess} process @returns {{ ole: any, storage: any }}
 */
export function oleEnv(process){
    const known = envs.get(process);
    if (known)
    {
        return known;
    }
    const guest = guestOf(process);
    const { env, registry } = oleProcess({ guest });
    /** @type {Map<number, { size: number, capacity: number }>} */
    const live = new Map();
    const heap = {
        allocate: (/** @type {number} */ size)=>{
            const at = process.allocateFar(Math.max(size, 16));
            live.set(at, { size, capacity: Math.max(size, 16) });
            return at;
        },
        free: (/** @type {number} */ at)=>{
            process.seen.add(at);
            return live.delete(at);
        },
        block: (/** @type {number} */ at)=>{
            process.seen.add(at);
            return live.get(at) ?? null;
        },
        resize: ()=>false,
    };
    /** @type {Map<number, any[]>} */
    const methods = new Map();
    shown.set(process, methods);
    const vtables = { ...process.vtables,
        publish: (/** @type {any} */ object, /** @type {string} */ iid)=>{
            const pointer = process.vtables.publish(object, iid);
            const table = object.interfaceFor(iid)?.methods ?? [];
            const wrong = asDeclared(iid, table);
            if (wrong !== null)
            {
                undeclared.add(wrong);
            }
            methods.set(pointer, table);
            return pointer;
        } };
    /**
     * An object published here by its slot; the program's answers every call with S_OK.
     *
     * @param {number} pointer @param {number} slot @param {(number | bigint)[]} args
     */
    const callMethod = async(pointer, slot, args)=>{
        [pointer, ...args].forEach(one=>process.seen.add(Number(one)));
        const object = process.vtables.objectAt(pointer);
        return object ? await process.call(pointer, slot, args.map(Number)) | 0 : 0;
    };
    /** @param {number} out */
    const handOut = out=>{
        guest.setPtr(out, process.base);
        return 0;
    };
    const ole = { ...env, guest, heap, callMethod, vtables, registry,
        pointerSize: guest.pointerSize,
        // A class of the program's own, its object at the start of the program's memory.
        createInstance: async(/** @type {any[]} */ ...given)=>handOut(given[4]),
        getClassObject: async(/** @type {any[]} */ ...given)=>handOut(given[3]),
        fileInfo: async()=>({ lastWrite: 1n }),
        storageClassOf: async()=>'{00000000-0000-0000-0000-000000000000}',
        openStorage: async(/** @type {any[]} */ ...given)=>handOut(given[2]),
        taskAlloc: heap.allocate,
        taskFree: heap.free,
        runningObjectTable: async(/** @type {number} */ out)=>handOut(out),
        // The program's object answers every interface with itself.
        queryPointer: async(/** @type {number} */ pointer)=>{
            process.seen.add(pointer);
            return pointer;
        },
        publish: vtables.publish };
    const storage = /** @type {any} */ (createStorageFunctions({ guest, heap, registry,
        vtables, files: undefined,
        call: async()=>0 }));
    const made = { ole, storage };
    envs.set(process, made);
    return made;
}

/**
 * Calls into the program, for a library that makes them itself. An object published here answers
 * by its own method; the program's has no code, answers S_OK, and QueryInterface with itself.
 *
 * @param {WideProcess} process
 * @returns {{ guest: import('../common/guest.js').Guest,
 *     call: (entry: number, args: (number | bigint)[]) => Promise<number> }}
 */
export function programOf(process){
    const whole = guestOf(process);
    const guest = Object.create(whole, { method: {
        value: (/** @type {number} */ object, /** @type {number} */ slot)=>{
            process.seen.add(object);
            return process.vtables.objectAt(object) ? whole.method(object, slot) : 0;
        } } });
    /**
     * What a method of ours is handed of a call's arguments, as the bridge hands it: in a
     * 64-bit process each parameter is one argument, a quadword's two dwords in the handler.
     *
     * @param {number} self @param {number} slot @param {(number | bigint)[]} given
     */
    const handed = (self, slot, given)=>{
        const sig = whole.pointerSize === 8 ? shown.get(process)?.get(self)?.[slot]?.sig
            : undefined;
        return sig === undefined ? given.map(Number)
            : parametersOf(partsOf(sig).params).flatMap(({ words }, at)=>{
                const value = given[at] ?? 0;
                return words === 2 ? [Number(BigInt.asIntN(32, BigInt(value))),
                    Number(BigInt.asIntN(32, BigInt(value) >> 32n))] : [Number(value)];
            });
    };
    return { guest, call: async(entry, args)=>{
        const [self, ...rest] = args.map(Number);
        [entry, self, ...rest].forEach(one=>process.seen.add(one));
        if (process.vtables.objectAt(self))
        {
            const table = whole.ptr(self);
            for (let slot = 0; ; slot++)
            {
                if (whole.ptr(table + slot * whole.pointerSize) === entry)
                {
                    return process.call(self, slot, handed(self, slot, args.slice(1)));
                }
            }
        }
        if (rest.length === 2 && rest[1] >= process.base)
        {
            whole.setPtr(rest[1], self);
        }
        return 0;
    } };
}

/**
 * What an export writes through its last argument.
 *
 * @param {WideProcess} process @param {{ handler: Function }} fn @param {number[]} args
 */
export async function madeBy(process, fn, ...args){
    const out = process.allocateFar(8);
    const hr = await fn.handler([...args, out]) | 0;
    if (hr !== 0)
    {
        throw new Error(`0x${(hr >>> 0).toString(16)}`);
    }
    return process.memory.guest.ptr(out);
}

/**
 * An interface for the sweep, its methods those of the object `make` answers.
 *
 * @param {WideProcess} process  one to ask its methods in
 * @param {string} name @param {(process: any) => number | Promise<number>} make
 * @param {Calls} [more]
 */
export async function methodsOf(process, name, make, more = {}){
    const pointer = await make(process);
    const methods = shown.get(process)?.get(pointer) ?? [];
    process.end();
    /** @type {[name: string, words: number, sig?: string][]} */
    const slots = methods.slice(3).map(({ name: method, sig })=>[method, 0, sig]);
    // One with nothing behind it is the bridge's E_NOTIMPL: it reads no argument.
    const only = methods.slice(3).filter(({ invoke, name: method })=>
        invoke && (more.only?.includes(method) ?? true)).map(({ name: method })=>method);
    return { name, make, slots, ...more, only };
}

/** Where a method is in the table of a pointer published. */
/** @param {WideProcess} process @param {number} pointer @param {string} name */
export const slotOf = (process, pointer, name)=>
    (shown.get(process)?.get(pointer) ?? []).findIndex(method=>method.name === name);
