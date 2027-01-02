/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The host's dword reads of guest memory -- a host call's stack words, a
 * thread block's field -- checked against the region map and read straight
 * out of the machine's RAM.
 *
 * A class rather than closures a `create()` makes: its methods are one set of
 * functions for the realm, optimised once and inlined into their callers in
 * every machine a process makes, where a closure of a later machine starts
 * unoptimised and is compiled around what the machines before it left.
 * What differs between machines -- the table, the
 * RAM, the spans read last -- is the instance's.
 */

/**
 * @typedef {Object} ReaderRegions
 * @property {number} version  Bumped whenever a region comes, goes or changes access.
 * @property {(address: number, length: number, mode: 'read') =>
 *     { base: number, size: number }} kept
 *     The region a span lies in, or a throw that says why it lies in none.
 */

/**
 * @typedef {Object} ReaderMachine
 * @property {(end?: number) => Uint8Array | null} [ramView]
 * @property {(address: number) => number} [placed]  where an address lies in `ramView`
 *     The guest's RAM, byte 0 at address 0: empty or detached once the
 *     machine's memory has moved, and asked for again.
 * @property {(address: number) => number} readU32
 * @property {(address: number, count: number, into: number[], at: number) => void} [readU32sInto]
 */

/** How many validated spans a reader keeps: a call's stack, its thread's block, its data. */
const SPANS = 4;
/**
 * Whether `length` bytes from `address` run past a 64 KiB frame's end: in place
 * they may lie apart (`roadmap/mmu.md`), so the machine reads them.
 *
 * @param {number} address @param {number} length
 */
const acrossFrames = (address, length)=>(address & 0xffff) + length > 0x10000;

/** The first address `>>> 2` cannot name: past it a dword goes by the view. */
const LOW = 2 ** 32;

export class DwordReader {
    /** @param {ReaderRegions} regions @param {ReaderMachine} machine */
    constructor(regions, machine){
        this.regions = regions;
        this.machine = machine;
        /** @type {DataView | null} */
        this.data = null;
        // The same RAM by aligned dword, for the reads another thread may be
        // writing meanwhile: one load, where a DataView's read went a byte at a
        // time and was seen half written (21 in 38 M reads in a probe).
        /** @type {Int32Array} */
        this.words = new Int32Array(0);
        this.lends = typeof machine.ramView === 'function';
        /** Where an address lies in the lent RAM (`placed`); itself where the machine names none. */
        this.place = typeof machine.placed === 'function'
            ? /** @type {(address: number) => number} */ (machine.placed) : (/** @type {number} */ a)=>a;
        // The last spans a read validated, as [from, to) pairs, and the
        // table's version they were validated at: a host call reads its
        // stack, its thread's block and the data its arguments point at, and
        // a cache of fewer missed on every read of that cycle.
        this.version = -1;
        this.spans = new Float64Array(SPANS * 2);
        this.replace = 0;
        // The span each kind of read found last, asked before the others: a
        // crossing reads its stack with one and its thread's block with the
        // other, and a walk of the table from the start was most of what
        // both cost.
        this.manyAt = 0;
        this.oneAt = 0;
    }

    /**
     * Whether the span lies in a region a read validated since the table
     * last changed -- the question every read asks first, answered here
     * without a call.
     *
     * @param {number} address @param {number} end
     */
    known(address, end){
        return this.find(address, end) >= 0;
    }

    /**
     * Where in the table a span validated since it last changed lies, or -1.
     *
     * @param {number} address @param {number} end
     */
    find(address, end){
        if (this.version !== this.regions.version)
        {
            return -1;
        }
        const spans = this.spans;
        for (let at = 0; at < SPANS * 2; at += 2)
        {
            if (address >= spans[at] && end <= spans[at + 1])
            {
                return at;
            }
        }
        return -1;
    }

    /**
     * `find`, asking the span at `at` before the rest.
     *
     * @param {number} address @param {number} end @param {number} at
     */
    spanOf(address, end, at){
        const spans = this.spans;
        if (address >= spans[at] && end <= spans[at + 1]
            && this.version === this.regions.version)
        {
            return at;
        }
        return this.find(address, end);
    }

    /**
     * Throws, as the region map does, unless every byte of the span is in one
     * readable region, and remembers the region for the reads after it.
     *
     * @param {number} address @param {number} length
     */
    check(address, length){
        if (length <= 0 || this.known(address, address + length))
        {
            return;
        }
        if (this.version !== this.regions.version)
        {
            this.version = this.regions.version;
            this.spans.fill(0);
        }
        const region = this.regions.kept(address, length, 'read');
        const at = this.replace;
        this.spans[at] = region.base;
        this.spans[at + 1] = region.base + region.size;
        this.replace = (at + 2) % (SPANS * 2);
    }

    /**
     * The RAM as a DataView, asked of the machine when there is none; null
     * when it lends none. A shared buffer can stay attached but too short.
     * @param {number} end  exclusive physical end
     */
    ram(end){
        if (this.data && (!this.data.buffer.byteLength || this.data.byteLength < end))
        {
            this.data = null;
        }
        if (this.data === null && this.lends)
        {
            const bytes = this.machine.ramView?.(end) ?? null;
            if (bytes === null)
            {
                this.lends = false;
                return null;
            }
            this.data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            this.words = bytes.byteOffset % 4 === 0
                ? new Int32Array(bytes.buffer, bytes.byteOffset,
                    Math.floor(bytes.byteLength / 4))
                : new Int32Array(0);
        }
        return this.data;
    }

    /**
     * Dwords, signed, into an array.
     *
     * @param {number} address @param {number} count
     * @param {number[]} into @param {number} at  Where the first lands.
     */
    readU32sInto(address, count, into, at){
        const data = this.data;
        const span = data === null ? -1 : this.spanOf(address, address + count * 4, this.manyAt);
        if (data !== null && span >= 0 && !acrossFrames(address, count * 4))
        {
            this.manyAt = span;
            const placed = this.place(address);
            const words = this.words;
            // `>>> 2` names the dword of an address below 4 GiB only: a wide
            // window's address past it goes by the view, which takes it whole.
            if ((placed & 3) === 0 && placed < LOW && (placed >>> 2) + count <= words.length)
            {
                const first = placed >>> 2;
                for (let word = 0; word < count; word++)
                {
                    into[at + word] = words[first + word];
                }
                return;
            }
            try
            {
                for (let word = 0; word < count; word++)
                {
                    into[at + word] = data.getInt32(placed + word * 4, true);
                }
                return;
            }
            catch {
                // Detached: the machine's memory moved, and the view is
                // asked for again below.
                this.data = null;
            }
        }
        this.readSlowly(address, count, into, at);
    }

    /**
     * The same, off the path every crossing takes: a span not yet validated,
     * a view not yet taken or gone stale, or a machine that lends none.
     *
     * @param {number} address @param {number} count
     * @param {number[]} into @param {number} at
     */
    readSlowly(address, count, into, at){
        this.check(address, count * 4);
        const placed = acrossFrames(address, count * 4) ? -1 : this.place(address);
        const data = placed < 0 ? null : this.ram(placed + count * 4);
        if (data !== null)
        {
            try
            {
                for (let word = 0; word < count; word++)
                {
                    into[at + word] = data.getInt32(placed + word * 4, true);
                }
                return;
            }
            catch {
                this.data = null;
            }
        }
        const machine = this.machine;
        if (machine.readU32sInto)
        {
            machine.readU32sInto(address, count, into, at);
            return;
        }
        for (let word = 0; word < count; word++)
        {
            into[at + word] = machine.readU32(address + word * 4) | 0;
        }
    }

    /** @param {number} address */
    readU32(address){
        const data = this.data;
        const span = data === null || acrossFrames(address, 4) ? -1
            : this.spanOf(address, address + 4, this.oneAt);
        if (data !== null && span >= 0)
        {
            this.oneAt = span;
            const placed = this.place(address);
            const word = (placed & 3) === 0 && placed < LOW ? this.words[placed >>> 2]
                : undefined;
            if (word !== undefined)
            {
                return word >>> 0;
            }
            try
            {
                return data.getUint32(placed, true);
            }
            catch {
                this.data = null;
            }
        }
        this.check(address, 4);
        const placed = acrossFrames(address, 4) ? -1 : this.place(address);
        const fresh = placed < 0 ? null : this.ram(placed + 4);
        if (fresh !== null)
        {
            try
            {
                return fresh.getUint32(placed, true);
            }
            catch {
                this.data = null;
            }
        }
        return this.machine.readU32(address) >>> 0;
    }

    /**
     * A byte or a word read in place, checked as a dword is; -1 where the
     * machine lends no RAM, and the caller reads it another way.
     *
     * @param {number} address @param {1 | 2} width
     */
    readSmall(address, width){
        if (acrossFrames(address, width))
        {
            return -1;
        }
        const data = this.data;
        const span = data === null ? -1 : this.spanOf(address, address + width, this.oneAt);
        if (data !== null && span >= 0)
        {
            this.oneAt = span;
            const placed = this.place(address);
            try
            {
                return width === 1 ? data.getUint8(placed) : data.getUint16(placed, true);
            }
            catch {
                // Detached, or too short by now. Its length is not asked first: past 1 GiB that
                // is a number made at each read.
                this.data = null;
            }
        }
        this.check(address, width);
        const placed = this.place(address);
        const fresh = this.ram(placed + width);
        if (fresh === null)
        {
            return -1;
        }
        try
        {
            return width === 1 ? fresh.getUint8(placed) : fresh.getUint16(placed, true);
        }
        catch {
            // Detached: asked for again by the next read.
            this.data = null;
            return -1;
        }
    }
}
