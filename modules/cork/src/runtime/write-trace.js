/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** @typedef {{ address: number, length: number }} Range */
/** @typedef {'translated' | 'interpreter' | 'wasm' | 'host'} Writer */
/** @typedef {import('../../../core/src/layers/cpu/engine.js').StateLayout} Layout */

const KEEP = 64;
const HEADER = 16;
const PATH = 96;
const META = 48 + PATH * 2;
const WRITERS = ['translated', 'interpreter', 'wasm', 'host'];

/** The process keeps both ends of each range's history after its tables.
 * @param {Range[]} ranges @param {number} space */
export function writeTraceBytes(ranges, space){
    if (!Array.isArray(ranges))
    {
        throw new TypeError('watchWrites expects an array of { address, length } ranges');
    }
    let bytes = HEADER;
    for (const range of ranges)
    {
        if (!range || !Number.isSafeInteger(range.address) || range.address < 0
            || !Number.isSafeInteger(range.length) || range.length <= 0
            || range.address + range.length > space)
        {
            throw new RangeError(`watchWrites expects a range within ${space} bytes`);
        }
        bytes += 8 + KEEP * 2 * (META + 2 * range.length);
    }
    if (bytes > 16 << 20)
    {
        throw new RangeError('watchWrites history exceeds 16 MiB');
    }
    return ranges.length ? bytes : 0;
}

/** @param {Range} range @param {number} address @param {number} length */
const meets = (range, address, length)=>length > 0 && address < range.address + range.length
    && range.address < address + length;

/** @param {number} index */
const slot = index=>index < KEEP ? index : KEEP + index % KEEP;

/**
 * Has every store an interpreter makes go through `write`, which makes it by `store`, told
 * whether it was made.
 * @param {(address: number, length: number, eip: number, store: () => boolean) => void} write
 */
export function storeObserver(write){
    /** The wide interpreter splits after this point. Its locked swaps use a block directly.
     * @param {any} target @param {{ faultEip: number }} owner
     * @param {'write' | 'storeVector' | 'exchangeLocked' | 'exchangeQword'} method */
    function observe(target, owner, method){
        const original = target[method].bind(target);
        target[method] = (/** @type {any[]} */ ...args)=>{
            const address = Number(args[0]) + (target.blockBase ?? 0);
            const length = method === 'exchangeQword' ? 8 : args[1];
            let answer;
            write(address, length, owner.faultEip, ()=>{
                answer = original(...args);
                return method === 'exchangeQword' ? answer === args[1] : answer !== false;
            });
            return answer;
        };
    }

    /** @param {import('../interp.js').BlockMemory} block @param {{ faultEip: number }} owner */
    function swaps(block, owner){
        observe(block, owner, 'exchangeLocked');
        observe(block, owner, 'exchangeQword');
    }
    return { observe, swaps };
}

/** @typedef {ReturnType<typeof storeObserver>} StoreObserver */

/**
 * Every executor opens the same history. A matching store and its two snapshots are
 * one critical section so a later store cannot supply the earlier one's value.
 * @param {{ memory: WebAssembly.Memory, layout: Layout, at: number, ranges: Range[],
 *     read: (address: number) => number | undefined }} options
 */
export function createWriteTrace({ memory, layout, at, ranges, read }){
    const size = writeTraceBytes(ranges, layout.space ?? 2 ** 32);
    let view = new DataView(memory.buffer, at, size);
    let lock = new Int32Array(memory.buffer, at, 1);
    let next = HEADER;
    const watched = ranges.map(({ address, length })=>{
        const countAt = next;
        const stride = META + 2 * length;
        next += 8 + KEEP * 2 * stride;
        return { address, length, countAt,
            row: (/** @type {number} */ i)=>countAt + 8 + slot(i) * stride };
    });

    let held = false;
    /** @template T @param {() => T} work */
    function locked(work){
        // A producer can make another host call on this executor.
        if (held)
        {
            return work();
        }
        if (lock.byteLength === 0)
        {
            view = new DataView(memory.buffer, at, size);
            lock = new Int32Array(memory.buffer, at, 1);
        }
        let start = 0;
        while (Atomics.compareExchange(lock, 0, 0, 1) !== 0)
        {
            start ||= performance.now();
            if (performance.now() - start > 1000)
            {
                throw new Error('watchWrites: another executor did not finish its record');
            }
        }
        held = true;
        try
        {
            return work();
        }
        finally
        {
            held = false;
            Atomics.store(lock, 0, 0);
        }
    }

    /** @param {Range} range */
    const snapshot = ({ address, length })=>{
        const bytes = [];
        for (let i = 0; i < length; i++)
        {
            const byte = read(address + i);
            if (byte === undefined)
            {
                return null;
            }
            bytes.push(byte);
        }
        return bytes;
    };
    /** @param {number} start @param {number[] | null} bytes */
    const put = (start, bytes)=>{
        bytes?.forEach((byte, i)=>view.setUint8(start + i, byte));
    };
    /** @param {number} start @param {number} length */
    const hex = (start, length)=>{
        let text = '';
        for (let i = 0; i < length; i++)
        {
            text += view.getUint8(start + i).toString(16).padStart(2, '0');
        }
        return text;
    };
    /** @param {number} pos @param {number} length */
    const record = (pos, length)=>{
        const kind = view.getUint8(pos + 40);
        let path = '';
        for (let i = 0; i < view.getUint8(pos + 42); i++)
        {
            path += String.fromCharCode(view.getUint16(pos + 48 + i * 2, true));
        }
        const data = pos + META;
        return { sequence: view.getFloat64(pos, true), address: view.getFloat64(pos + 8, true),
            length: view.getFloat64(pos + 16, true), writer: WRITERS[kind],
            eip: WRITERS[kind] === 'host' ? null : view.getFloat64(pos + 24, true),
            path: path || null, ...(view.getUint8(pos + 45) ? { partial: true } : {}),
            thread: view.getFloat64(pos + 32, true) || null, executor: view.getUint8(pos + 41),
            before: view.getUint8(pos + 43) ? hex(data, length) : null,
            after: view.getUint8(pos + 44) ? hex(data + length, length) : null };
    };
    const report = ()=>locked(()=>({ ranges: watched.map(({ address, length, countAt, row })=>{
        const count = view.getFloat64(countAt, true);
        /** @param {number} from */
        const records = from=>Array.from({ length: Math.min(count, KEEP) },
            (_, i)=>record(row(from + i), length));
        return { address, length, count, first: records(0),
            last: records(Math.max(0, count - KEEP)) };
    }) }));

    /** A split store or fallback inside a writer is still one write. */
    let inside = false;
    /** @param {number} address @param {number} length */
    const overlaps = (address, length)=>watched.some(range=>meets(range, address, length));
    /**
     * @param {number} address @param {number} length @param {Writer} writer
     * @param {number} eip @param {string} path @param {() => boolean} store
     * @param {string} [method]  the memory operation under the host call
     */
    const write = (address, length, writer, eip, path, store, method = '')=>{
        if (inside || !overlaps(address, length))
        {
            return store();
        }
        return locked(()=>{
            const hits = watched.filter(range=>meets(range, address, length));
            const adopted = method === 'wrote' || method === 'markWritten';
            const before = hits.map(range=>adopted ? null : snapshot(range));
            const state = new DataView(memory.buffer);
            const thread = layout.bits === 64 ? Number(state.getBigUint64(layout.gsBase, true))
                : layout.fsBase >= 0 ? state.getUint32(layout.fsBase, true) : 0;
            let failure;
            let partial = false;
            inside = method !== 'writePhysicalInto';
            try
            {
                if (!store())
                {
                    return false;
                }
            }
            catch (e){
                // A producer can throw after changing part of the buffer.
                if (writer !== 'host' || !hits.some((range, i)=>{
                    const after = snapshot(range);
                    return after && before[i]?.some((byte, j)=>byte !== after[j]);
                }))
                {
                    throw e;
                }
                partial = true;
                failure = e;
            }
            finally
            {
                inside = false;
            }
            if (path.length > PATH)
            {
                path = '...' + path.slice(3 - PATH);
            }
            const sequence = view.getFloat64(8, true) + 1;
            view.setFloat64(8, sequence, true);
            hits.forEach((range, i)=>{
                const count = view.getFloat64(range.countAt, true);
                const pos = range.row(count);
                const after = snapshot(range);
                view.setFloat64(range.countAt, count + 1, true);
                view.setFloat64(pos, sequence, true);
                view.setFloat64(pos + 8, address, true);
                view.setFloat64(pos + 16, length, true);
                view.setFloat64(pos + 24, eip, true);
                view.setFloat64(pos + 32, thread, true);
                view.setUint8(pos + 40, WRITERS.indexOf(writer));
                view.setUint8(pos + 41, layout.processor ?? 0);
                view.setUint8(pos + 42, path.length);
                view.setUint8(pos + 43, Number(before[i] !== null));
                view.setUint8(pos + 44, Number(after !== null));
                view.setUint8(pos + 45, Number(partial));
                for (let j = 0; j < path.length; j++)
                {
                    view.setUint16(pos + 48 + j * 2, path.charCodeAt(j), true);
                }
                put(pos + META, before[i]);
                put(pos + META + range.length, after);
            });
            if (partial)
            {
                throw failure;
            }
            return true;
        });
    };
    /** @type {Writer} */
    let tier = 'interpreter';
    /** @template T @param {Writer} from @param {() => T} step */
    function runAs(from, step){
        const previous = tier;
        tier = from;
        try
        {
            return step();
        }
        finally
        {
            tier = previous;
        }
    }

    const { observe, swaps } = storeObserver((address, length, eip, store)=>
        write(address, length, tier, eip, '', store));
    return { runAs, observe, swaps, overlaps, write, report };
}

/** @typedef {ReturnType<typeof createWriteTrace>} WriteTrace */
