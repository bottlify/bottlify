/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createRustRoot } from './bridge.mjs';
import { createDevice } from './device.mjs';
import { putBytes } from '../../internal/guest-span.js';

const url = new URL('./renderer.wasm', import.meta.url);
const renderer = await WebAssembly.compileStreaming(fetch(url));

/** @param {any} services @param {any} gpuDevice */
export function directRoot(services, gpuDevice){
    if (!gpuDevice || !services.run || services.guest.pointerSize !== 4)
    {
        throw new Error('in-thread GL requires a 32-bit process with a GPU and Cellar');
    }
    const root = createRustRoot({ ...services, gpuDevice, inThread: true }, renderer,
        createDevice, local);
    function local(/** @type {any} */ context, /** @type {any} */ _options, /** @type {any} */ { words, wasm, state, execute, grow,
        abort, input, direct })
    {
        const { run, guest } = services;
        const sources = words.subarray(5504, 5513);
        const bound = words.subarray(5513, 5513+278);
        /** @type {any} */
        let pinned = null;
        let directBytes = 0;
        let stagedBytes = 0;
        let calls = 0;
        let batches = 0;
        const frame = 65536;
        const map = 5464;
        const copied = map + 17;
        /** @type {any} */
        let ring;
        let pagedBytes = 0;
        let splitBatches = 0;
        let pageMisses = 0;
        // The GL reader normally pins the entire ring. If Cellar placed the
        // frames apart, pin them separately only when a batch needs one.
        // Attaching the release here ties the pins to the reader, even
        // when a context is deleted before its scratch span is freed.
        context.attachRing = (/** @type {any} */ reader, /** @type {any} */ access, /** @type {any} */ address, /** @type {any} */ bytes)=>{
            ring?.release();
            if (!access.placedRun || !access.unpinRun || !access.sharedMemory
                || !Number.isInteger(bytes) || bytes <= 0 || bytes > 1048576
                || !Number.isInteger(address) || address < 0 || (address & 3))
            {
                return;
            }
            const skip = address % frame;
            const size = skip+bytes;
            const start = address-skip;
            const held = { address, bytes, skip, pinned: 0, page, release };
            const close = reader.close;
            /** @param {number} i */
            function page(i){
                if (held.pinned & (1<<i))
                {
                    return words[map+i];
                }
                const low = Math.max(skip, i*frame);
                const length = Math.min(size, (i+1)*frame)-low;
                const at = access.placedRun(start+low, length);
                if (at < 0)
                {
                    return -1;
                }
                let keep = false;
                try
                {
                    const ram = access.sharedMemory();
                    if (!ram || ram.buffer !== run.memory.buffer || at+length > ram.byteLength)
                    {
                        return -1;
                    }
                    const base = ram.byteOffset+at-low%frame;
                    if (base < 0 || (base & 3))
                    {
                        return -1;
                    }
                    words[map+i] = base;
                    held.pinned |= 1<<i;
                    keep = true;
                    return base;
                }
                finally
                {
                    if (!keep)
                    {
                        access.unpinRun(start+low, length);
                    }
                }
            }
            function release(){
                if (ring === held)
                {
                    ring = null;
                }
                for (let i = 0; held.pinned; i++)
                {
                    if (held.pinned & (1<<i))
                    {
                        const low = Math.max(skip, i*frame);
                        const length = Math.min(size, (i+1)*frame)-low;
                        held.pinned &= ~(1<<i);
                        access.unpinRun(start+low, length);
                    }
                }
            }
            reader.close = ()=>{
                release();
                close.call(reader);
            };
            ring = held;
        };
        const destroy = context.destroy;
        context.destroy = ()=>{
            ring?.release();
            destroy.call(context);
        };
        /** @param {any} address @param {number} length */
        const copyRing = (address, length)=>{
            grow(length);
            guest.snapshot(address, length, input(), 0);
            stagedBytes += length;
            return execute(length/4, 0);
        };
        /** @param {any} records @param {number} length */
        function fromPages(records, length){
            const r = ring;
            const off = records.address-r.address;
            if (!Number.isInteger(off) || off < 0 || (off & 3) || off+length > r.bytes)
            {
                throw new Error('invalid range in paged GL ring');
            }
            const begin = off+r.skip;
            const first = Math.floor(begin/frame);
            const end = begin+length;
            let base;
            let contiguous = true;
            for (let i = first; i*frame < end; i++)
            {
                const at = r.page(i);
                if (at < 0)
                {
                    pageMisses++;
                    return copyRing(records.address, length);
                }
                if (i === first)
                {
                    base = at;
                }
                else if (at !== base+(i-first)*frame)
                {
                    contiguous = false;
                }
            }
            let count;
            let staged = 0;
            if (contiguous)
            {
                count = execute(length/4, 0, base+begin%frame);
            }
            else
            {
                grow(length);
                count = execute(length/4, 0, input().byteOffset, begin);
                staged = words[copied];
                splitBatches++;
            }
            pagedBytes += length-staged;
            directBytes += length-staged;
            stagedBytes += staged;
            return count;
        }

        const stats = context.stats;
        context.stats = ()=>({ ...stats(), directBytes, stagedBytes,
            pagedBytes, splitBatches, pageMisses, calls, batches,
            atMs: performance.now(), path: 'direct' });
        context.takeRing = (/** @type {any} */ records)=>{
            const length = records.length;
            try
            {
                if (!Number.isSafeInteger(length) || length < 0 || length % 4)
                {
                    throw new Error('unaligned GL records');
                }
                if (!length)
                {
                    return 0;
                }
                let count;
                if (records.within?.buffer === run.memory.buffer)
                {
                    pinned = records.within;
                }
                if (records instanceof Uint8Array && records.buffer === run.memory.buffer
                    && !(records.byteOffset & 3))
                {
                    directBytes += length;
                    count = execute(length/4, 0, records.byteOffset);
                }
                else if (records.within && records.within === pinned)
                {
                    const address = records.within.byteOffset + records.place;
                    if (!Number.isInteger(records.place) || records.place < 0 || (address & 3)
                        || records.place+length > records.within.byteLength)
                    {
                        throw new Error('invalid range in GL ring');
                    }
                    directBytes += length;
                    count = execute(length/4, 0, address);
                }
                else if (!Number.isInteger(records.address))
                {
                    // A replay can supply a typed array or a byte window.
                    // Neither denotes an address in the guest.
                    grow(length);
                    putBytes(input(), 0, records, 0, length);
                    stagedBytes += length;
                    count = execute(length/4, 0);
                }
                else
                {
                    count = ring ? fromPages(records, length) : copyRing(records.address, length);
                }
                calls += count;
                batches++;
                return count;
            }
            catch (e){
                return abort(e);
            }
        };
        Object.assign(context, {
            /**
             * @param {any} x @param {any} y @param {any} width @param {any} height
             * @param {any} format @param {any} type @param {any} offset @param {any} limit
             */
            readPixelsTo(x, y, width, height, format, type, offset, limit){
                return direct(1006, [x, y, width, height, format, type, offset,
                    limit ?? 0x7fffffff, limit === null ? 2 : 1]);
            },
        });
        Object.defineProperties(context, {
            errorFlag: { get: ()=>wasm.error(state, 0, 0) },
            drawSources: { get(){ wasm.mirror_sources(state); return sources; } },
            boundWords: { get(){ wasm.mirror(state); return bound; } },
            parametersWritten: { get: ()=>words[5803] },
        });
    }
    const swap = root.Swap;
    let last = -Infinity;
    root.Swap = context=>{
        const done = swap(context);
        if (performance.now()-last > 4000)
        {
            last = performance.now();
            void fetch('/rust-status', { method: 'POST', body: JSON.stringify(context.stats()) });
        }
        return done;
    };
    return root;
}
