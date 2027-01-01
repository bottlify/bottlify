/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The region map: what exists in the guest address space, and who may touch it.
 *
 * This is a registry and a validator, not an allocator. Callers decide where
 * things go; this records the decision, refuses layouts that overlap, and
 * answers whether a given access is legal. Keeping allocation out means the map
 * stays truthful even for memory we did not place ourselves -- a PE image loads
 * at the base its headers demand, and pointers handed to us by the guest are
 * checked against the same map.
 */

import { guestFault } from './faults.js';

/** What a region holds. Drives permissions and, later, diagnostics. */
export const RegionKind = {
    /** The first megabyte: real-mode leftovers and our boot ROM. */
    LOW_MEM: 'low_mem',
    /** A mapped PE image. */
    IMAGE: 'image',
    /** Guest-side call stubs. Executable and never written after setup. */
    THUNK_CODE: 'thunk_code',
    /** Scratch the host writes for the guest to read (entry vector and friends). */
    THUNK_DATA: 'thunk_data',
    /** A thread stack. */
    STACK: 'stack',
    /** Deliberately unusable: a guard band between other regions. */
    RESERVED: 'reserved',
    /**
     * Memory an allocator hands out, a heap or the far space: held block by block
     * as it is given (`back`), not when the region is declared.
     */
    ARENA: 'arena',
};

/** Access modes a region can permit. */
export const Access = {
    NONE: 'none',
    READ: 'r',
    READ_WRITE: 'rw',
    READ_EXECUTE: 'rx',
    READ_WRITE_EXECUTE: 'rwx',
};

/** What an arena is held by. */
const FRAME = 0x10000;

const PERMITS = {
    [Access.NONE]: { read: false, write: false, execute: false },
    [Access.READ]: { read: true, write: false, execute: false },
    [Access.READ_WRITE]: { read: true, write: true, execute: false },
    [Access.READ_EXECUTE]: { read: true, write: false, execute: true },
    [Access.READ_WRITE_EXECUTE]: { read: true, write: true, execute: true },
};

/**
 * @typedef {Object} Region
 * @property {string} name
 * @property {number} base
 * @property {number} size
 * @property {string} kind    One of RegionKind.
 * @property {string} access  One of Access.
 */

/**
 * Creates an empty region map.
 *
 * @param {{ backed?: (address: number) => boolean }} [memory]  Whether an address has
 *     memory behind it, by 64 KiB frame: what an arena holds of its span.
 */
export function createRegionMap({ backed = ()=>true } = {}){
    /** Lowest address first. @type {Region[]} */
    const regions = [];
    /**
     * The last two regions a lookup found, most recent first. Both are
     * forgotten when a region is given back, the one change that can make
     * either stale. Two rather than one because a host call reads its own
     * stack and the TEB in the same crossing, and those alternate: a
     * one-entry cache misses on every single lookup for a pattern that a
     * two-entry one answers from cache every time but the first.
     * @type {Region | undefined}
     */
    let mostRecent;
    /** @type {Region | undefined} */
    let secondMostRecent;

    /**
     * @param {number} base
     * @param {number} size
     * @returns {Region | undefined}
     */
    const overlapping = (base, size)=>regions.find(
        region=>base < region.base + region.size && region.base < base + size);

    /**
     * Check the whole span, returning whether any part is executable. A
     * store needs both answers before its first byte changes. An empty
     * range is refused nowhere.
     * @param {Region | undefined} region @param {number} address @param {number} length
     * @param {'read' | 'write' | 'execute'} mode @returns {boolean}
     */
    const check = (region, address, length, mode)=>{
        if (length <= 0)
        {
            return false;
        }
        const end = address + length;
        let code = false;
        for (let at = address; ; region = table.find(at))
        {
            if (!region)
            {
                throw guestFault(`Unmapped ${mode} at 0x${at.toString(16)} (${length} bytes`
                    + ` from 0x${address.toString(16)})`, at, length, mode);
            }
            const permits = PERMITS[region.access];
            if (!permits[mode])
            {
                throw guestFault(`Region "${region.name}" (${region.access}) does not permit`
                    + ` ${mode} at 0x${at.toString(16)}`, at, length, mode);
            }
            code ||= permits.execute;
            at = region.base + region.size;
            if (at >= end)
            {
                return code;
            }
        }
    };

    /** @typedef {{ from: number, to: number, come: () => void }} Awaited */
    /** What the host's next access waits for (`await`). @type {Awaited[]} */
    const awaited = [];
    /** @param {number} address @param {number} length */
    const met = (address, length)=>{
        for (let k = awaited.length - 1; k >= 0; k--)
        {
            const one = awaited[k];
            if (one !== undefined && address < one.to && address + length > one.from)
            {
                one.come();
            }
        }
    };
    /** The part of a region around `address` that nothing is awaited in.
     * @param {Region} region @param {number} address @returns {Region} */
    const clearOf = (region, address)=>{
        let from = region.base;
        let to = region.base + region.size;
        for (const one of awaited)
        {
            from = one.to <= address ? Math.max(from, one.to) : from;
            to = one.from > address ? Math.min(to, one.from) : to;
        }
        return { ...region, base: from, size: to - from }; // cold: while a target is locked.
    };
    // Plain fields rather than getters over closed-over counters: a getter in
    // this literal put the whole table in V8's dictionary mode, and `version`,
    // read twice on every host read of guest memory, was a tenth of what a
    // host call cost.
    const table = {
        /**
         * Bumped whenever the table or a region's permissions change, so a
         * caller that remembers the region an address fell in can tell when
         * that memory is stale rather than asking again on every read.
         */
        version: 0,
        /** How many lookups missed both cached regions. Diagnostics and tests only. */
        scans: 0,
        /**
         * Records a region, refusing anything that collides with what is already
         * mapped. An overlap is a layout bug, and it is far cheaper to hear about
         * it here than to debug a guest whose stack quietly grew into its own code.
         *
         * @param {Region} region
         * @returns {Region}
         */
        register(region){
            if (region.size <= 0)
            {
                throw new Error(`Region "${region.name}" must have a positive size`);
            }
            if (!(region.access in PERMITS))
            {
                throw new Error(`Region "${region.name}" has unknown access "${region.access}"`);
            }
            // A name has one owner: `unregister` takes the first by name, and
            // two regions of one name let one owner's release unmap the other's.
            if (regions.some(candidate=>candidate.name === region.name))
            {
                throw new Error(`Region "${region.name}" is already registered`);
            }
            const clash = overlapping(region.base, region.size);
            if (clash)
            {
                throw new Error(
                    `Region "${region.name}" at 0x${region.base.toString(16)}`
                    + `+0x${region.size.toString(16)} overlaps "${clash.name}"`
                    + ` at 0x${clash.base.toString(16)}+0x${clash.size.toString(16)}`);
            }
            let place = regions.length;
            while (place > 0 && regions[place - 1].base > region.base)
            {
                place--;
            }
            regions.splice(place, 0, { ...region });
            table.version++;
            return region;
        },

        /**
         * Gives a region back: its span is unmapped from here on, and free for
         * whatever is registered next. For memory whose owner is gone -- the
         * stack of a thread that has exited -- and never for memory someone
         * may still reach.
         *
         * @param {string} name
         * @returns {Region} the region given back
         */
        unregister(name){
            const at = regions.findIndex(candidate=>candidate.name === name);
            if (at < 0)
            {
                throw new Error(`No region named "${name}"`);
            }
            const [gone] = regions.splice(at, 1);
            mostRecent = undefined;
            secondMostRecent = undefined;
            table.version++;
            return gone;
        },

        /**
         * Whether a region lies anywhere in [base, base + size).
         *
         * @param {number} base @param {number} size
         */
        occupied: (base, size)=>size > 0 && overlapping(base, size) !== undefined,

        /**
         * Changes what a region permits, the way VirtualProtect does.
         *
         * The case this exists for: thunk code is written once at setup and must
         * be read-only afterwards, so a later stray write is caught instead of
         * silently rewriting the stubs the guest calls through.
         *
         * @param {string} name
         * @param {string} access
         */
        protect(name, access){
            const region = regions.find(candidate=>candidate.name === name);
            if (!region)
            {
                throw new Error(`No region named "${name}"`);
            }
            if (!(access in PERMITS))
            {
                throw new Error(`Unknown access "${access}"`);
            }
            region.access = access;
            table.version++;
        },

        /**
         * @param {number} address
         * @returns {Region | undefined}
         */
        find(address){
            // Asked on every read and write the host makes, thousands a
            // frame, nearly all of them in one of the last two regions hit:
            // those are tried first, and the walk below makes no closure.
            if (mostRecent
                && address >= mostRecent.base && address < mostRecent.base + mostRecent.size)
            {
                return mostRecent;
            }
            if (secondMostRecent
                && address >= secondMostRecent.base
                && address < secondMostRecent.base + secondMostRecent.size)
            {
                const found = secondMostRecent;
                secondMostRecent = mostRecent;
                mostRecent = found;
                return found;
            }
            table.scans++;
            for (let index = 0; index < regions.length; index++)
            {
                const region = regions[index];
                if (address >= region.base && address < region.base + region.size)
                {
                    secondMostRecent = mostRecent;
                    mostRecent = region;
                    return region;
                }
            }
            return undefined;
        },

        /**
         * The mapped region with the lowest base above an address, for
         * answering how far a free gap runs: `VirtualQuery` on an
         * unmapped address needs where the *next* thing starts, not what
         * contains it. Uncached and a linear scan, unlike `find` above --
         * asked only when a query already fell through to the free branch,
         * never on the hot read/write path.
         *
         * @param {number} address
         * @returns {Region | undefined}
         */
        nextRegionAfter(address){
            let index = 0;
            while (index < regions.length && regions[index].base <= address)
            {
                index++;
            }
            return regions[index];
        },

        /**
         * Throws unless every byte of the span is mapped and permits `mode`.
         * A span across regions side by side is one access, as Windows takes
         * it: refused only at the first byte not there or not for this, which
         * the fault names. Answers the region a span with bytes starts in.
         *
         * @param {number} address
         * @param {number} length
         * @param {'read' | 'write' | 'execute'} mode
         */
        assert(address, length, mode){
            if (awaited.length > 0)
            {
                met(address, length);
            }
            const first = this.find(address);
            check(first, address, length, mode);
            return /** @type {Region} */ (first);
        },

        /** The same for who keeps the region for its next accesses: what of it is around `address`
         * and has nothing awaited in it. Another `version` ends it.
         * @param {number} address @param {number} length @param {'read' | 'write'} mode */
        kept(address, length, mode){
            const region = this.assert(address, length, mode);
            return awaited.length > 0 ? clearOf(region, address) : region;
        },

        /** An access there that asks no region: what is awaited in it comes (`await`).
         * @param {number} address @param {number} length */
        meet(address, length){
            if (awaited.length > 0)
            {
                met(address, length);
            }
        },

        /**
         * Has `come` called before the host next reads or writes any of [from, to), until it is
         * taken back (`forgo`): what those bytes should be is elsewhere yet. No span answered
         * meanwhile reaches into it, so that who keeps spans asks here.
         *
         * @param {number} from @param {number} to @param {() => void} come  forgoes it itself
         * @returns {Awaited}
         */
        await(from, to, come){
            const one = { from, to, come }; // cold: a lock of a target, once a frame.
            awaited.push(one);
            table.version++;
            return one;
        },
        /** @param {Awaited} one */
        forgo(one){
            const at = awaited.indexOf(one);
            if (at >= 0)
            {
                awaited.splice(at, 1);
                table.version++;
            }
        },

        /**
         * Where the run of regions side by side from `address` that permit
         * `mode` ends, looked for up to `limit`: how far a scan from it may read. An
         * arena is there only where it holds memory. `address` itself where it is
         * not there or not for this.
         *
         * @param {number} address @param {'read' | 'write'} mode @param {number} [limit]
         */
        extent(address, mode, limit = Infinity){
            let at = address;
            for (let region = this.find(at); at < limit && region && PERMITS[region.access][mode];
                region = this.find(at))
            {
                const end = region.base + region.size;
                if (region.kind !== RegionKind.ARENA)
                {
                    at = end;
                    continue;
                }
                while (at < end && at < limit)
                {
                    if (!backed(at))
                    {
                        return at;
                    }
                    at = Math.min(end, (Math.floor(at / FRAME) + 1) * FRAME);
                }
            }
            return at;
        },

        /**
         * Validate a store and say whether to notify the translator, even
         * when only the last byte lies in executable memory.
         * @param {number} address @param {number} length
         */
        assertWrite(address, length){
            if (awaited.length > 0)
            {
                met(address, length);
            }
            return check(this.find(address), address, length, 'write');
        },

        /**
         * Whether the span lies in one region that may be written: no where it runs on into
         * another, which `assertWrite` looks at.
         * @param {number} address @param {number} length
         */
        writable(address, length){
            if (awaited.length > 0)
            {
                met(address, length);
            }
            const region = this.find(address);
            return region !== undefined && address + length <= region.base + region.size
                && PERMITS[region.access].write;
        },

        /** @returns {Region[]} every region, lowest address first. */
        list: ()=>regions.slice(),
        /** The same, read where they lie: until the next is registered or given back.
         * @returns {readonly Region[]} */
        inOrder: ()=>regions,
    };
    return table;
}
