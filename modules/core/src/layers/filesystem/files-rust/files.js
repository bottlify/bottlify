/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../system/rust-module.js';
import { FILES_32, FILES_64 } from './files.bytes.js';

/** Reject coercions that could turn a bad span into another caller's address.
 * @param {number} value */
const isWord = value=>typeof value === 'number' && value === (value >>> 0);

/** @param {number} lo @param {number} hi @param {number} units @param {number} ready */
const isSpan = (lo, hi, units, ready)=>isWord(lo) && isWord(hi) && isWord(units) && isWord(ready);

/** @typedef {{ memory: WebAssembly.Memory,
 *     place: (size: number, options: { name: string }) => number,
 *     give: (at: number) => void }} Run */

/** @param {Run} run */
function instance(run){
    const exports = rustModule(run.memory, FILES_32, FILES_64);
    const kernel = /** @type {Record<string, (...args: number[]) => number>} */ (
        /** @type {unknown} */ (exports));
    const numbers = /** @type {Record<string, number>} */ ({});
    for (const key of Object.keys(kernel))
    {
        if (/^[A-Z]/.test(key))
        {
            numbers[key] = kernel[key]();
        }
    }
    // Only a host capability crosses here. Rust selects and installs the case tables.
    const upper = String.fromCharCode(numbers.CASE_PROBE).toUpperCase().charCodeAt(0);
    // cold: the caller unpacks this object once at wasm instance setup.
    return { kernel, numbers: Object.freeze(numbers), upper };
}

/**
 * One engine thread's path state. The exported numbers and the two result words belong
 * to this build. The caller supplies counted, pinned UTF-16 ranges for the call's duration.
 *
 * @param {Run} run
 */
export function createFiles(run){
    const { kernel, numbers, upper } = instance(run);
    const size = kernel.bytes();
    const at = run.place(size, { name: 'files' });
    const word = at / 4;
    if (!isWord(word) || word === 0)
    {
        throw new RangeError('files: invalid placement');
    }
    const words = new Int32Array(bufferReaching(run.memory, at + size), at, size / 4);
    const started = kernel.start(word, numbers.VERSION, upper);
    if (started !== 0)
    {
        run.give(at);
        throw new Error(`files: cannot open path state (${started}, case probe ${upper})`);
    }
    let released = false;
    const requireLive = ()=>{
        if (released)
        {
            throw new Error('files: released path state');
        }
    };
    // cold: one path workspace for the lifetime of this instance.
    return {
        word, numbers,
        info(){
            requireLive();
            return words[numbers.INFO];
        },
        device(){
            requireLive();
            return words[numbers.DEVICE];
        },
        /** @param {number} op @param {number} arg
         * @param {number} a @param {number} ah @param {number} units @param {number} ready
         * @param {number} b @param {number} bh @param {number} more @param {number} present
         * @param {number} out @param {number} high @param {number} capacity @param {number} room */
        path(op, arg, a, ah, units, ready, b, bh, more, present, out, high, capacity, room){
            requireLive();
            if (!isWord(op) || !isWord(arg) || !isSpan(a, ah, units, ready)
                || !isSpan(b, bh, more, present) || !isSpan(out, high, capacity, room))
            {
                return numbers.BAD_RANGE;
            }
            const result = kernel.path(word, op, arg, a, ah, units, ready, b, bh, more, present,
                out, high, capacity, room);
            if (result === numbers.UNSUPPORTED)
            {
                throw new Error(`files: unsupported path operation ${op} (${units}, ${more})`);
            }
            return result;
        },
        dispose(){
            if (!released)
            {
                released = true;
                run.give(at);
            }
        },
    };
}

/** @typedef {{ word: number, slots: number }} TreePlace */

/**
 * One volume per run, including a slot for its root. Publish its place after creation.
 * Stop publishing and join the workers before returning it.
 * @param {Run} run @param {number} slots
 */
export function createFileTree(run, slots){
    const { kernel, numbers, upper } = instance(run);
    const bytes = isWord(slots) ? kernel.tree_bytes(slots) : 0;
    if (bytes <= 0)
    {
        throw new RangeError('files: invalid tree capacity');
    }
    const at = run.place(bytes, { name: 'fstree' });
    const word = at / 4;
    if (!isWord(word) || kernel.tree_start(word, numbers.TREE_VERSION, slots, upper) !== 0)
    {
        run.give(at);
        throw new Error('files: cannot place tree');
    }
    let live = true;
    // cold: the owner publishes one placement and its fixed budgets at mount.
    return {
        place: Object.freeze({ word, slots }), bytes, handles: kernel.handle_capacity(slots),
        dispose(){
            if (live)
            {
                if (kernel.tree_close(word, slots) !== 0)
                {
                    throw new Error('files: tree still in use or invalid');
                }
                live = false;
                run.give(at);
            }
        },
    };
}

/** @param {Run} run @param {TreePlace} place @param {ReturnType<typeof instance>} wasm */
function join(run, { word, slots }, { kernel, numbers, upper }){
    const bytes = kernel.bytes();
    const at = run.place(bytes, { name: 'fswork' });
    const local = at / 4;
    const ticket = isWord(word) && isWord(slots) && isWord(local)
        ? kernel.tree_join(word, slots, local, upper) : numbers.BAD_LAYOUT;
    if (ticket < 0)
    {
        run.give(at);
        throw new Error('files: invalid tree placement or version');
    }
    // cold: one registered attachment, private to the owner of its lifetime.
    return { local, ticket, bytes,
        leave(){
            if (kernel.tree_part(word, slots, local) !== 0)
            {
                throw new Error('files: invalid attachment');
            }
            run.give(at);
        } };
}

/**
 * The attachment owns its lifetime. Cellar can reuse both places and a new
 * volume can issue the same ticket.
 * @param {Run} run @param {TreePlace} place
 */
export function openFileTree(run, place){
    const { word, slots } = place;
    const wasm = instance(run);
    const { kernel, numbers } = wasm;
    const { bytes, local, ticket, leave } = join(run, place, wasm);
    let live = true;
    /** @type {(...words: number[]) => number} */
    const call = (op, arg, ms, msHigh, size, sizeHigh, a, ah, units, ready,
        b, bh, more, present, out, high, capacity, room)=>
    {
        if (!live)
        {
            return numbers.BAD_LAYOUT;
        }
        if (!isWord(op) || !isWord(arg) || !isWord(ms) || !isWord(msHigh)
            || !isWord(size) || !isWord(sizeHigh) || !isSpan(a, ah, units, ready)
            || !isSpan(b, bh, more, present) || !isSpan(out, high, capacity, room))
        {
            return numbers.BAD_RANGE;
        }
        return kernel.tree(word, slots, local, ticket, op, arg, ms, msHigh, size, sizeHigh,
            a, ah, units, ready, b, bh, more, present, out, high, capacity, room);
    };
    /** @type {(...words: number[]) => number} */
    const io = (op, id, number, flags, offset, offsetHigh, ms, high, length,
        a, ah, bytesA, ready, b, bh, pages, present, out, oh, capacity, room)=>
    {
        if (!live)
        {
            return numbers.BAD_LAYOUT;
        }
        if (!isWord(op) || !isWord(id) || !isWord(number) || !isWord(flags)
            || !isWord(offset) || !isWord(offsetHigh) || !isWord(ms) || !isWord(high)
            || !isWord(length) || !isSpan(a, ah, bytesA, ready)
            || !isSpan(b, bh, pages, present) || !isSpan(out, oh, capacity, room))
        {
            return numbers.BAD_RANGE;
        }
        return kernel.io(word, slots, local, ticket, op, id, number, flags, offset, offsetHigh,
            ms, high, length, a, ah, bytesA, ready, b, bh, pages, present,
            out, oh, capacity, room);
    };
    /** @type {(...words: number[]) => number} */
    const media = (op, arg, aux, lo, hi, request, high, length, ready)=>{
        if (!live)
        {
            return numbers.BAD_LAYOUT;
        }
        if (!isWord(op) || !isWord(arg) || !isWord(aux) || !isWord(lo) || !isWord(hi)
            || !isSpan(request, high, length, ready))
        {
            return numbers.BAD_RANGE;
        }
        return kernel.media(word, slots, local, ticket, op, arg, aux, lo, hi,
            request, high, length, ready);
    };
    // cold: one object per worker attachment, reused for all tree calls until disposal.
    return {
        numbers, local, bytes, call, io, media, handles: kernel.handle_capacity(slots),
        dispose(){
            if (live)
            {
                leave();
                live = false;
            }
        },
    };
}

/**
 * The run's linker issues a new positive 31-bit lifetime for every attachment,
 * including reusing a placement in a later volume on the same memory.
 * @param {Run} run @param {TreePlace} place @param {number} lifetime
 * @param {4 | 8} [pointerSize] Guest pointer bytes. Omit for legacy same-width callers.
 * @param {number} [processId] Positive run identity, shared by its threads.
 * @param {number} [threadId] Positive guest thread identity.
 */
export function openFileKernel(run, place, lifetime, pointerSize, processId, threadId){
    if (!isWord(lifetime) || lifetime < 1 || lifetime > 0x7fffffff)
    {
        throw new RangeError('files: invalid kernel lifetime');
    }
    if (pointerSize !== undefined && pointerSize !== 4 && pointerSize !== 8)
    {
        throw new RangeError('files: invalid guest pointer width');
    }
    if ((processId !== undefined || threadId !== undefined)
        && (!processId || !threadId || !isWord(processId) || !isWord(threadId) || !pointerSize))
    {
        throw new RangeError('files: invalid process or thread identity');
    }
    const wasm = instance(run);
    const { kernel, numbers } = wasm;
    const { word, slots } = place;
    const { bytes, local, ticket, leave } = join(run, place, wasm);
    const status = pointerSize === undefined
        ? kernel.bind_thread(word, slots, local, ticket, lifetime)
        : processId === undefined || threadId === undefined
            ? kernel.bind_thread_abi(word, slots, local, ticket, lifetime, pointerSize)
            : kernel.bind_process(word, slots, local, ticket, lifetime, pointerSize,
                processId, threadId);
    if (status !== 0)
    {
        leave();
        throw new Error('files: invalid kernel attachment');
    }
    let live = true;
    // cold: the linker retains these raw wasm exports and four words until detach.
    return {
        word, slots, local, lifetime, bytes, numbers,
        mount: kernel.mount,
        thunk: kernel.thunk, relocate: kernel.relocate, transfer: kernel.transfer,
        dispose(){
            if (live)
            {
                leave();
                live = false;
            }
        },
    };
}

/**
 * One reusable workspace for an executor. Bind with the registration ticket and
 * a fresh lifetime, detach with that lifetime before the next bind.
 * @param {Run} run @param {TreePlace} place
 */
export function openFileExecutor(run, place){
    const wasm = instance(run);
    const { kernel, numbers } = wasm;
    const { word, slots } = place;
    const { bytes, local, ticket, leave } = join(run, place, wasm);
    let live = true;
    // cold: the scheduler links these wasm exports once per executor.
    return {
        word, slots, local, ticket, bytes, numbers,
        attach: kernel.bind_executor, detach: kernel.unbind_process,
        mount: kernel.mount,
        thunk: kernel.thunk, relocate: kernel.relocate, transfer: kernel.transfer,
        dispose(){
            if (live)
            {
                leave();
                live = false;
            }
        },
    };
}

/** @param {Run} run @param {TreePlace} source @param {TreePlace} destination */
export function openDriveMove(run, source, destination){
    const wasm = instance(run);
    const { kernel, numbers } = wasm;
    const { word, slots } = source;
    const { word: target, slots: capacity } = destination;
    const first = join(run, source, wasm);
    /** @type {ReturnType<typeof join>} */
    let second;
    try
    {
        second = join(run, destination, wasm);
    }
    catch (e){
        first.leave();
        throw e;
    }
    let live = true;
    /** @type {(...words: number[]) => number} */
    const move = (id, flags, time, upper, at, high, length, ready)=>{
        if (!live)
        {
            return numbers.BAD_LAYOUT;
        }
        if (!isWord(id) || !isWord(flags) || !isWord(time) || !isWord(upper)
            || !isSpan(at, high, length, ready))
        {
            return numbers.BAD_RANGE;
        }
        return kernel.cross(word, slots, first.local, first.ticket,
            target, capacity, second.local, second.ticket,
            id, flags, time, upper, at, high, length, ready);
    };
    // cold: one direction of a mounted drive pair, pinned until disposal.
    return {
        move, sourceLocal: first.local, destinationLocal: second.local, bytes: first.bytes,
        dispose(){
            if (live)
            {
                live = false;
                second.leave();
                first.leave();
            }
        },
    };
}
