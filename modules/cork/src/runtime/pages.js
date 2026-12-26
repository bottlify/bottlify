/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page-flag table: one byte per 4 KiB page of the 4 GiB address space,
 * living in the memory at `layout.tables`, read by translated code before
 * every access (`emit/memory.js`) and written from here.
 *
 * A page beyond RAM is inaccessible from the start. A page holding translated
 * code carries HAS_CODE so a store into it leaves translated code with a
 * `stale` exit and the runtime invalidates what it translated there. The
 * null range is the host's to close (`closedBelow` in the cpu layer, where a
 * Windows process has it closed): the runtime marks nothing there itself.
 */

import { Tables, codeRangesAt, laysTables, mmuAt, pageFlagsAt } from './layout.js';
import { FRAME_CHECK, deltaOf } from '@bottlify/cellar';

/**
 * Page flag bits. CLOSED marks a page holding a block with no entry inside a
 * translated region's loop, which the runtime forms copies for once translated
 * code keeps leaving for it: the interpreter tier in wasm (`interp-wasm.c`, the
 * same bit) leaves a miss of the hash there to the host, which counts it.
 * NO_EXECUTE marks a page that reads but runs nothing -- the null range: a
 * fetch there leaves the wasm tier for the host, which faults it, and nothing
 * there is translated. Beside INACCESSIBLE, past that range, it is the host's mark of
 * a page closed for a while (the core's `holdPages`), and says nothing more here.
 *
 * WATCH and WRITTEN are a watched page's two states (`takeWrites`): armed, or
 * written since it was armed. A store that finds WATCH up turns it into WRITTEN
 * before it writes, in one compare-and-swap (`markWritten`), and every later
 * store to the page goes by as to any other; the host reads WRITTEN and arms
 * the page again in another (`takeWritten`). A watched page is in one state or
 * the other. The debug write trace alone sets both to keep the page armed.
 * A dirty-page reader then always gets it back as written.
 *
 * INACCESSIBLE, HAS_CODE and WATCH are the low three bits: what a store tests
 * its page for is then a mask an arm64 `tst` holds in the instruction
 * (`checkAccess`), where with WATCH a bit higher the mask was built in a
 * register first.
 */
export const PageFlag = Object.freeze({
    INACCESSIBLE: 1, HAS_CODE: 2, WATCH: 4, CLOSED: 8, NO_EXECUTE: 16, VOLATILE: 32,
    WRITTEN: 64, AWAY: 128,
});

/**
 * What closes a page to translated code: INACCESSIBLE, and to code flat over a space's run
 * (`flatLayout`) AWAY too. A frame with no page, or with one outside the run, is told framed
 * code by its entry and flat code by this flag alone; the interpreters read the entry.
 *
 * @param {{ runBase?: number }} layout @param {boolean} flat
 */
export const shutTo = (layout, flat)=>(flat && layout.runBase !== undefined
    ? PageFlag.INACCESSIBLE | PageFlag.AWAY : PageFlag.INACCESSIBLE);

/**
 * What a store tests its page for past INACCESSIBLE: translated code there, or
 * a watch to mark.
 */
export const STORE_FLAGS = PageFlag.HAS_CODE | PageFlag.WATCH;

/**
 * A store's mark on a watched page: WATCH becomes WRITTEN; any other page is
 * left as it is.
 *
 * @param {Uint8Array} flags  the page flags @param {number} page
 */
export function markWritten(flags, page){
    for (;;)
    {
        const now = Atomics.load(flags, page);
        if ((now & (PageFlag.WATCH | PageFlag.WRITTEN)) !== PageFlag.WATCH
            || Atomics.compareExchange(flags, page, now,
                (now & ~PageFlag.WATCH) | PageFlag.WRITTEN) === now)
        {
            return;
        }
    }
}

/**
 * Physical offset of a readable range within one frame, or null if a page is closed.
 *
 * @param {Uint8Array | DataView} memory
 * @param {Pick<import('../../../core/src/layers/cpu/engine.js').StateLayout,
 *     'tables' | 'mmu' | 'pageFlags' | 'entryBytes'>} layout
 * @param {number} address @param {number} size
 */
export function readableFrameOffset(memory, layout, address, size){
    const view = memory instanceof DataView ? memory
        : new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
    // A memory short of the table (a module's own copy of pages) is its own place.
    // A memory64's entries are 8 bytes, the delta of the whole address (`frameDelta`).
    const width = layout.entryBytes ?? 4;
    const at = mmuAt(layout) + Math.floor(address / 0x10000) * width;
    const entry = at + width <= view.byteLength ? view.getUint32(at, true) : 0;
    if ((entry & FRAME_CHECK) !== 0)
    {
        const flags = pageFlagsAt(layout);
        for (let page = Math.floor(address / 4096); page <= Math.floor((address + size - 1) / 4096);
            page++)
        {
            const flag = memory instanceof DataView ? memory.getUint8(flags + page)
                : memory[flags + page];
            if ((flag & PageFlag.INACCESSIBLE) !== 0)
            {
                return null;
            }
        }
    }
    return width === 8 && at + width <= view.byteLength
        ? address + deltaOf(entry) + view.getInt32(at + 4, true) * 2 ** 32
        : (address + deltaOf(entry)) >>> 0;
}

/** Bytes in a guest page. */
export const GUEST_PAGE = 4096;

/** The marks of four pages in a word of the flags, and four armed and not written since. */
const FOUR_MARKS = (PageFlag.WATCH | PageFlag.WRITTEN) * 0x01010101;
const FOUR_ARMED = PageFlag.WATCH * 0x01010101;

const LOW_END = 2 ** 32;
/**
 * The page an address lies on: below 4 GiB, which may be given signed, by a shift, as a
 * fraction on the way is an object to V8 until the code is optimised.
 *
 * @param {number} address
 */
export const pageOf = address=>(address < LOW_END ? address >>> 12
    : Math.floor(address / GUEST_PAGE));

/**
 * @typedef {Object} PageTable
 * @property {(page: number, flag: number) => void} set
 * @property {(page: number, flag: number) => void} clear
 * @property {(page: number) => number} get
 * @property {(page: number) => boolean} takeWritten  whether the page was written since it was
 *     armed, or never was -- armed again from now
 * @property {(page: number, last: number) => number} writtenFrom  the first page from `page` to
 *     `last` that is not armed, or was written since: `last + 1` where none is
 * @property {(address: number, length: number) => void} markWrittenRange  a host write's mark
 *     on the watched pages it reaches
 * @property {(address: number, length: number) => void} markCode  the flag and the granules
 * @property {(page: number, from?: number, to?: number) => void} clearCode  this executor's code
 *     on the page is gone but for the granules [from, to), none by default. The flag stays up
 *     while any is left: a store meeting it down for a moment would go unseen
 * @property {(page: number) => [number, number]} codeRange  the page's code granules, [from, to)
 * @property {(address: number, length: number, flag: number) => void} markRange
 *     every page any byte of the range touches (the granularity is the page)
 * @property {(address: number, length: number, flag: number) => void} clearRange
 * @property {() => number} staleAddress  the lowest byte the stores into code pages since
 *     `clearStale` wrote
 * @property {() => number} staleSize     the bytes from it to the highest, 0 when none
 * @property {() => void} clearStale
 */

/**
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {ReturnType<typeof import('./shared-code.js').createSharedCode> | null} [shared]
 *     the process's record of who holds code where, when other executors share the flags: a
 *     page keeps its flag and range while any of them still holds code on it
 * @returns {PageTable}
 */
export function createPageTable(memory, layout, shared = null){
    // Growing a memory detaches its old buffer, and a view over a detached
    // buffer has no bytes: the views are taken afresh then, and only then. A
    // view made per call costs more than the lookup it serves, and the runtime
    // asks once per untranslated start. A shared memory's old buffer is not
    // detached, and its views still cover the table, which never moves.
    //
    // The flags and ranges are the process's, written by every executor: each
    // change is one atomic operation, a page's range one 16-bit pair, so two
    // executors publishing on one page at once lose neither's flag nor its
    // granules -- a lost HAS_CODE left a store into the code unseen for good.
    let flagView = new Uint8Array(0);
    let flagWords = new Int32Array(0);
    let flagHalves = new Uint16Array(0);
    let rangePairs = new Uint16Array(0);
    let words = new DataView(new ArrayBuffer(0));
    // A space's tables cover it whole (`spaceLayout`).
    const spacePages = Math.floor((layout.space ?? 2 ** 32) / GUEST_PAGE);
    // Page flags span the space. The executors' holder bitmap covers just
    // their 4 GiB translation block, wherever it starts.
    const firstCodePage = (layout.codeBase ?? 0) / GUEST_PAGE;
    const pastCode = Math.min(spacePages, firstCodePage + Tables.PAGE_FLAGS_SIZE);
    // Check both ends before publishing a holder or widening any granule.
    /** @param {number} first @param {number} last */
    const checkCode = (first, last)=>{
        if (shared && (first < firstCodePage || last >= pastCode || last < first))
        {
            throw new RangeError('code outside the shared translation block');
        }
    };
    const fresh = ()=>{
        const buffer = memory.buffer;
        flagView = new Uint8Array(buffer, pageFlagsAt(layout), spacePages);
        flagWords = new Int32Array(buffer, pageFlagsAt(layout), Math.floor(spacePages / 4));
        flagHalves = new Uint16Array(buffer, pageFlagsAt(layout), Math.floor(spacePages / 2));
        rangePairs = new Uint16Array(buffer, codeRangesAt(layout), spacePages);
        words = new DataView(buffer);
    };
    const flags = ()=>{
        if (flagView.byteLength === 0)
        {
            fresh();
        }
        return flagView;
    };
    /**
     * Raises `flag` on pages [first, last], or takes it down: by the half word, two pages at
     * once. JavaScriptCore's last compiler leaves out a byte's `Atomics.or` or `and` whose answer
     * nobody reads (tools/checks/check-byte-atomics.mjs): on Safari closed pages stood open. V8
     * makes a number of a whole word's answer past 2^30, read or not: 12 bytes a call.
     *
     * @param {number} first @param {number} last @param {number} flag @param {boolean} up
     */
    const changeFlags = (first, last, flag, up)=>{
        flags();
        const end = last >>> 1;
        for (let half = first >>> 1; half <= end; half++)
        {
            const low = half === first >>> 1 && (first & 1) === 1 ? 0 : flag;
            const high = half === end && (last & 1) === 0 ? 0 : flag << 8;
            if (up)
            {
                Atomics.or(flagHalves, half, low | high);
            }
            else
            {
                Atomics.and(flagHalves, half, ~(low | high) & 0xffff);
            }
        }
    };
    /** The ranges as one 16-bit pair a page, low granule in the low byte. */
    const pairs = ()=>{
        if (rangePairs.byteLength === 0)
        {
            fresh();
        }
        return rangePairs;
    };
    const tableWords = ()=>{
        if (words.byteLength === 0)
        {
            fresh();
        }
        return words;
    };
    const GRANULE = Tables.CODE_GRANULE_SHIFT;
    const ramPages = Math.ceil(layout.ramSize / GUEST_PAGE);
    if (laysTables(layout))
    {
        flags().fill(PageFlag.INACCESSIBLE, ramPages);
    }
    // Without a space an address wraps at 32 bits.
    /** @type {(address: number) => number} */
    const flagOf = layout.space === undefined ? address=>address >>> 12 : pageOf;
    /** The last page of a range, its first where it has no length.
     * @param {number} address @param {number} length */
    const lastOf = (address, length)=>flagOf(length > 0 ? address + length - 1 : address);
    return {
        set(page, flag){
            changeFlags(page, page, flag, true);
        },
        takeWritten(page){
            const table = flags();
            for (;;)
            {
                const now = Atomics.load(table, page);
                if ((now & PageFlag.WATCH) !== 0)
                {
                    return (now & PageFlag.WRITTEN) !== 0;
                }
                // Written, or never armed: either way the bytes may differ.
                const armed = (now & ~PageFlag.WRITTEN) | PageFlag.WATCH;
                if (Atomics.compareExchange(table, page, now, armed) === now)
                {
                    return true;
                }
            }
        },
        writtenFrom(page, last){
            const table = flags();
            for (let at = page; at <= last; at++)
            {
                // Four pages in one plain load of an aligned word, which tears no byte: an atomic
                // one is a call in V8, 10 ns, and an object where it is past 2^30. A store that
                // marks one after it leaves the mark there: the next look finds it. One the
                // caller must see was marked before what told the caller of it, by an atomic
                // load, and no load after that one goes before it.
                while ((at & 3) === 0 && at <= last
                    && (flagWords[at >>> 2] & FOUR_MARKS) === FOUR_ARMED)
                {
                    at += 4;
                }
                if (at <= last && (Atomics.load(table, at) & (PageFlag.WATCH | PageFlag.WRITTEN))
                    !== PageFlag.WATCH)
                {
                    return at;
                }
            }
            return last + 1;
        },
        markWrittenRange(address, length){
            const table = flags();
            // The valid prefix can end at the last byte of the space. The tail
            // has no flag and must never wrap around to a low page.
            const start = address < 0 ? address >>> 0 : address;
            const first = pageOf(start);
            const last = Math.min(spacePages - 1, pageOf(start + Math.max(length, 1) - 1));
            for (let page = first; page <= last; page++)
            {
                if ((table[page] & PageFlag.WATCH) !== 0)
                {
                    markWritten(table, page);
                }
            }
        },
        clear(page, flag){
            changeFlags(page, page, flag, false);
        },
        get(page){
            return flags()[page];
        },
        /**
         * Marks the bytes as translated code: the flag on every page, and
         * each page's range widened to the granules the bytes fall in.
         *
         * @param {number} address @param {number} length
         */
        markCode(address, length){
            const first = flagOf(address);
            const last = lastOf(address, length);
            checkCode(first, last);
            const range = pairs();
            const end = address + length - 1;
            for (let page = first; page <= last; page++)
            {
                shared?.hold(page - firstCodePage);
                const from = page === first ? (address & 0xfff) >>> GRANULE : 0;
                const to = (page === last ? (end & 0xfff) >>> GRANULE : (0xfff >>> GRANULE)) + 1;
                // Widened before the flag says there is code, so a reader that
                // sees the flag sees the granules with it.
                for (;;)
                {
                    const was = Atomics.load(range, page);
                    const lo = was & 0xff;
                    const hi = was >>> 8;
                    const now = (hi === 0 ? from : Math.min(lo, from))
                        | (hi === 0 ? to : Math.max(hi, to)) << 8;
                    if (now === was || Atomics.compareExchange(range, page, was, now) === was)
                    {
                        break;
                    }
                }
                changeFlags(page, page, PageFlag.HAS_CODE, true);
            }
        },
        clearCode(page, from = 0, to = 0){
            checkCode(page, page);
            const none = to <= from;
            const own = page - firstCodePage;
            const alone = shared === null || shared.leaving(own);
            const others = shared !== null
                && (none ? shared.release(own) : shared.heldElsewhere(own));
            // With another executor's code still on it, its granules too, the range stays as
            // wide as it was.
            if (alone && !others)
            {
                if (none)
                {
                    changeFlags(page, page, PageFlag.HAS_CODE, false);
                }
                Atomics.store(pairs(), page, none ? 0 : from | to << 8);
                if (shared?.heldElsewhere(own))
                {
                    // One that waited for this longer than it does marked its code meanwhile,
                    // which of the page's granules is lost.
                    Atomics.store(pairs(), page, 4096 >>> GRANULE << 8);
                    changeFlags(page, page, PageFlag.HAS_CODE, true);
                }
            }
            if (alone)
            {
                shared?.left();
            }
        },
        /** The page's code granules, [from, to). @param {number} page */
        codeRange(page){
            const pair = Atomics.load(pairs(), page);
            return [pair & 0xff, pair >>> 8];
        },
        markRange(address, length, flag){
            changeFlags(flagOf(address), lastOf(address, length), flag, true);
        },
        clearRange(address, length, flag){
            changeFlags(flagOf(address), lastOf(address, length), flag, false);
        },
        staleAddress(){
            if (layout.staleSpan !== undefined)
            {
                return Number(~tableWords().getBigUint64(layout.staleSpan, true)
                    & 0xffffffffffffffffn);
            }
            return ~tableWords().getUint32(layout.tables + Tables.STALE_LOW, true) >>> 0;
        },
        staleSize(){
            if (layout.staleSpan !== undefined)
            {
                const end = Number(tableWords().getBigUint64(layout.staleSpan + 8, true));
                return end === 0 ? 0 : end - this.staleAddress();
            }
            const end = tableWords().getUint32(layout.tables + Tables.STALE_END, true);
            return end === 0 ? 0 : (end - this.staleAddress()) >>> 0;
        },
        clearStale(){
            if (layout.staleSpan !== undefined)
            {
                tableWords().setBigUint64(layout.staleSpan, 0n, true);
                tableWords().setBigUint64(layout.staleSpan + 8, 0n, true);
                return;
            }
            tableWords().setUint32(layout.tables + Tables.STALE_LOW, 0, true);
            tableWords().setUint32(layout.tables + Tables.STALE_END, 0, true);
        },
    };
}

/**
 * A page table as the translator sees a code block's pages (`codeBase`): its
 * addresses and pages are offsets in the block, the table's the window's.
 *
 * @param {PageTable} pages @param {number} base  the block's first byte, a multiple of 4 GiB
 * @returns {PageTable}
 */
export function codeBlockPages(pages, base){
    if (base === 0)
    {
        return pages;
    }
    const first = base / GUEST_PAGE;
    return {
        set: (page, flag)=>pages.set(page + first, flag),
        clear: (page, flag)=>pages.clear(page + first, flag),
        get: page=>pages.get(page + first),
        takeWritten: page=>pages.takeWritten(page + first),
        writtenFrom: (page, last)=>pages.writtenFrom(page + first, last + first) - first,
        markWrittenRange: (address, length)=>pages.markWrittenRange(address + base, length),
        markCode: (address, length)=>pages.markCode(address + base, length),
        clearCode: (page, from, to)=>pages.clearCode(page + first, from, to),
        codeRange: page=>pages.codeRange(page + first),
        markRange: (address, length, flag)=>pages.markRange(address + base, length, flag),
        clearRange: (address, length, flag)=>pages.clearRange(address + base, length, flag),
        staleAddress: ()=>pages.staleAddress() - base,
        staleSize: ()=>pages.staleSize(),
        clearStale: ()=>pages.clearStale(),
    };
}
