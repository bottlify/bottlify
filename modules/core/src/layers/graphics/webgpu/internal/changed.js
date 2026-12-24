/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where two runs of bytes differ, as spans: what a buffer the program writes
 * outside its locks holds now against what was last sent of it.
 *
 * It runs for every draw from such a buffer, so it compares four bytes at a
 * time, eight words to a test, where both runs lie on four-byte boundaries (a buffer's base and a
 * vertex's stride nearly always do) and stops looking inside a span only
 * after `gap` equal bytes, so a model rewritten vertex by vertex is one span
 * rather than a span a vertex.
 *
 * @param {Uint8Array} now  what the bytes are
 * @param {Uint8Array} was  what was sent, as long as `now` or longer
 * @param {number} [gap]  equal bytes that end a span
 * @param {number[]} [spans]  Reused output, cleared on every comparison.
 * @returns {number[]}  start and end (exclusive) of each span, flat
 */
export function changedSpans(now, was, gap = 64, spans = []){
    spans.length = 0;
    const length = Math.min(now.length, was.length);
    // Two runs off a four-byte boundary by the same amount -- a draw's
    // sixteen-bit indices from an odd first one -- are compared a byte at a
    // time to the boundary and by words after it, not a byte at a time
    // throughout, which is eight times as slow.
    const skew = now.byteOffset & 3;
    if (skew !== 0 && (was.byteOffset & 3) === skew && length > 8)
    {
        const head = 4 - skew;
        changedSpans(now.subarray(0, head), was.subarray(0, head), gap, spans);
        const rest = changedSpans(now.subarray(head, length), was.subarray(head, length), gap);
        for (let index = 0; index < rest.length; index += 2)
        {
            const start = rest[index] + head;
            const end = rest[index + 1] + head;
            const last = spans.length - 1;
            if (last > 0 && start - spans[last] <= gap)
            {
                spans[last] = end;
            }
            else
            {
                spans.push(start, end);
            }
        }
        return spans;
    }
    let start = -1;
    let lastChanged = -1;
    let at = 0;
    if (((now.byteOffset | was.byteOffset) & 3) === 0 && length >= 4)
    {
        const words = length >>> 2;
        const a = new Int32Array(now.buffer, now.byteOffset, words);
        const b = new Int32Array(was.buffer, was.byteOffset, words);
        const gapWords = Math.max(1, gap >>> 2);
        const blocks = words & ~7;
        for (let word = 0; word < words; word++)
        {
            // Eight words at once, folded into one test: most of what a draw
            // reads is unchanged, and this goes four times as fast as a word
            // at a time. An equal run ends a span as the words one by one
            // would, since the gap only grows along it.
            if ((word & 7) === 0 && word < blocks)
            {
                const differ = (a[word] ^ b[word]) | (a[word + 1] ^ b[word + 1])
                    | (a[word + 2] ^ b[word + 2]) | (a[word + 3] ^ b[word + 3])
                    | (a[word + 4] ^ b[word + 4]) | (a[word + 5] ^ b[word + 5])
                    | (a[word + 6] ^ b[word + 6]) | (a[word + 7] ^ b[word + 7]);
                if (differ === 0)
                {
                    word += 7;
                    if (start >= 0 && word - lastChanged > gapWords)
                    {
                        spans.push(start << 2, (lastChanged + 1) << 2);
                        start = -1;
                    }
                    continue;
                }
                // Inside a span that no equal run in the block could end --
                // a model rewritten whole -- only its last change matters.
                if (start >= 0 && word + 7 - lastChanged <= gapWords)
                {
                    let last = word + 7;
                    while (a[last] === b[last])
                    {
                        last--;
                    }
                    lastChanged = last;
                    word += 7;
                    continue;
                }
            }
            if (a[word] === b[word])
            {
                if (start >= 0 && word - lastChanged > gapWords)
                {
                    spans.push(start << 2, (lastChanged + 1) << 2);
                    start = -1;
                }
                continue;
            }
            if (start < 0)
            {
                start = word;
            }
            lastChanged = word;
        }
        if (start >= 0)
        {
            spans.push(start << 2, (lastChanged + 1) << 2);
            start = -1;
        }
        at = words << 2;
    }
    for (; at < length; at++)
    {
        if (now[at] === was[at])
        {
            if (start >= 0 && at - lastChanged > gap)
            {
                spans.push(start, lastChanged + 1);
                start = -1;
            }
            continue;
        }
        if (start < 0)
        {
            // A byte tail after the words joins the words' last span when it
            // touches it.
            const previous = spans.length;
            if (previous > 0 && at - spans[previous - 1] <= gap)
            {
                start = spans[previous - 2];
                spans.length = previous - 2;
            }
            else
            {
                start = at;
            }
        }
        lastChanged = at;
    }
    if (start >= 0)
    {
        spans.push(start, lastChanged + 1);
    }
    return spans;
}

/** The set bits of a 32-bit word. @param {number} word */
const bitsIn = word=>{
    const value = word >>> 0;
    let bits = value - ((value >>> 1) & 0x55555555);
    bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
    return Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
};

/** Bits `low` to `high` of a word, both inside it. @param {number} low @param {number} high */
const bitsFrom = (low, high)=>((0xffffffff >>> (31 - high)) & (0xffffffff << low)) >>> 0;

/**
 * 4 KiB page numbers over one buffer's pages, as bits: the pages its write
 * watch said were written and are not sent yet (`writtenSpans`). A draw
 * reaches hundreds of a buffer's pages, and a set asked for each of them
 * cost the draw its range; bits are read a word of 32 pages at a time.
 */
export class PageMarks
{
    /**
     * @param {number} first  the buffer's first page
     * @param {number} count  how many pages it spans
     * @param {boolean} [all]  every one of them marked
     */
    constructor(first, count, all = false){
        this.first = first;
        this.count = count;
        this.words = new Uint32Array((count + 31) >>> 5);
        /** How many pages are marked. */
        this.size = 0;
        if (all)
        {
            this.reset(true);
        }
    }

    /** Every page marked, or none. @param {boolean} all */
    reset(all){
        this.words.fill(all ? 0xffffffff : 0);
        this.size = all ? this.count : 0;
        if (all && this.count > 0)
        {
            this.words[this.words.length - 1] = bitsFrom(0, (this.count - 1) & 31);
        }
    }

    /** Marks a page of the buffer; one outside it is not the buffer's. @param {number} page */
    add(page){
        const at = page - this.first;
        if (at >= 0 && at < this.count)
        {
            const bit = 1 << (at & 31);
            const word = this.words[at >>> 5];
            if ((word & bit) === 0)
            {
                this.words[at >>> 5] = word | bit;
                this.size++;
            }
        }
    }

    /** @param {number} page */
    has(page){
        const at = page - this.first;
        return at >= 0 && at < this.count && (this.words[at >>> 5] & (1 << (at & 31))) !== 0;
    }

    /**
     * The first page in `[from, last]` marked (`set` true) or not, or -1.
     *
     * @param {number} from @param {number} last @param {boolean} set
     */
    find(from, last, set){
        let at = Math.max(from - this.first, 0);
        const end = Math.min(last - this.first, this.count - 1);
        while (at <= end)
        {
            const word = set ? this.words[at >>> 5] : ~this.words[at >>> 5];
            const bits = word >>> (at & 31);
            if (bits !== 0)
            {
                const found = at + 31 - Math.clz32(bits & -bits);
                return found <= end ? found + this.first : -1;
            }
            at = ((at >>> 5) + 1) << 5;
        }
        return -1;
    }

    /** Marks `[from, last]`. @param {number} from @param {number} last */
    mark(from, last){
        const low = Math.max(from - this.first, 0);
        const high = Math.min(last - this.first, this.count - 1);
        if (low > high)
        {
            return;
        }
        for (let word = low >>> 5; word <= high >>> 5; word++)
        {
            const mask = bitsFrom(Math.max(low, word << 5) & 31,
                Math.min(high, (word << 5) + 31) & 31);
            this.size += bitsIn(mask & ~this.words[word]);
            this.words[word] |= mask;
        }
    }

    /** Unmarks every page. */
    clear(){
        if (this.size > 0)
        {
            this.words.fill(0);
            this.size = 0;
        }
    }

    /**
     * Unmarks `[from, last]`, and with `into`, marks over the same pages,
     * marks there what it unmarked here.
     *
     * @param {number} from @param {number} last @param {PageMarks} [into]
     */
    take(from, last, into){
        const low = Math.max(from - this.first, 0);
        const high = Math.min(last - this.first, this.count - 1);
        if (low > high)
        {
            return;
        }
        for (let word = low >>> 5; word <= high >>> 5; word++)
        {
            const mask = bitsFrom(Math.max(low, word << 5) & 31,
                Math.min(high, (word << 5) + 31) & 31);
            const taken = this.words[word] & mask;
            if (taken === 0)
            {
                continue;
            }
            this.words[word] &= ~mask;
            this.size -= bitsIn(taken);
            if (into)
            {
                into.size += bitsIn(taken & ~into.words[word]);
                into.words[word] |= taken;
            }
        }
    }
}

/**
 * The pages of a buffer at `base` of `length` bytes, unmarked, or all of
 * them marked.
 *
 * @param {number} base @param {number} length @param {boolean} [all]
 */
export const pageMarksOf = (base, length, all = false)=>{
    const first = Math.floor(base / 4096);
    return new PageMarks(first,
        length > 0 ? Math.floor((base + length - 1) / 4096) - first + 1 : 0, all);
};

/**
 * Whether `[low, high)` of a buffer at `base` of `length` bytes holds all of
 * the page the buffer has of `page`.
 *
 * @param {number} base @param {number} length @param {number} page
 * @param {number} low @param {number} high
 */
const holdsPage = (base, length, page, low, high)=>Math.max(0, page * 4096 - base) >= low
    && Math.min(length, (page + 1) * 4096 - base) <= high;

/**
 * Adds `[low, high)` to a page's parts sent (sorted, apart, flat), and
 * answers whether they now hold all of `[start, end)`, the page's in the buffer.
 *
 * @param {number[]} parts @param {number} low @param {number} high
 * @param {number} start @param {number} end
 */
const sentOver = (parts, low, high, start, end)=>{
    let at = 0;
    while (at < parts.length && parts[at + 1] < low)
    {
        at += 2;
    }
    let cut = at;
    while (cut < parts.length && parts[cut] <= high)
    {
        low = Math.min(low, parts[cut]);
        high = Math.max(high, parts[cut + 1]);
        cut += 2;
    }
    // The parts from `at` to `cut` become one, moved in place: a splice answers what it
    // removed, a list made each call.
    const removed = cut - at - 2;
    if (removed > 0)
    {
        for (let k = cut; k < parts.length; k++)
        {
            parts[k - removed] = parts[k];
        }
        parts.length -= removed;
    }
    else if (removed < 0)
    {
        parts.length += 2;
        for (let k = parts.length - 1; k >= at + 2; k--)
        {
            parts[k] = parts[k - 2];
        }
    }
    parts[at] = low;
    parts[at + 1] = high;
    return parts.length === 2 && parts[0] <= start && parts[1] >= end;
};

/**
 * What `writtenSpans` found, start and end (exclusive) of each span, flat, in the buffer:
 * the module's one list, filled again by the next call, so a caller reads it before it
 * asks again. A list made a call was a draw's garbage, for every draw from a watched
 * buffer.
 *
 * @type {number[]}
 */
export const WRITTEN_SPANS = [];

/**
 * The pages holding parts sent that a look reaches, ascending (`partsReached`): one list,
 * filled again at each look.
 */
const partKeys = /** @type {number[]} */ ([]);
let partKeyCount = 0;
let reachFirst = 0;
let reachLast = 0;
/** @param {unknown} _ @param {number} key */
const listReached = (_, key)=>{
    if (key >= reachFirst && key <= reachLast)
    {
        partKeys[partKeyCount++] = key;
    }
};
/**
 * The pages of `parts` from `first` to `last`, ascending, into `partKeys`: how many. A
 * range of fewer pages than `parts` holds asks each of its pages; a longer one lists what
 * `parts` holds in it and sorts that, so neither costs more than n log n of the smaller.
 *
 * @param {Map<number, number[]>} parts @param {number} first @param {number} last
 */
const partsReached = (parts, first, last)=>{
    partKeyCount = 0;
    if (last - first < parts.size)
    {
        for (let page = first; page <= last; page++)
        {
            if (parts.has(page))
            {
                partKeys[partKeyCount++] = page;
            }
        }
        return partKeyCount;
    }
    reachFirst = first;
    reachLast = last;
    parts.forEach(listReached);
    sortKeys(partKeyCount);
    return partKeyCount;
};
/**
 * `partKeys`' first `count` in ascending order, in place: a heap sort, so a list in any
 * order costs n log n and nothing is allocated.
 *
 * @param {number} count
 */
const sortKeys = count=>{
    for (let root = (count >> 1) - 1; root >= 0; root--)
    {
        siftDown(root, count);
    }
    for (let end = count - 1; end > 0; end--)
    {
        const top = partKeys[0];
        partKeys[0] = partKeys[end];
        partKeys[end] = top;
        siftDown(0, end);
    }
};
/** @param {number} root @param {number} count */
const siftDown = (root, count)=>{
    const key = partKeys[root];
    let at = root;
    for (let child = 2 * at + 1; child < count; child = 2 * at + 1)
    {
        if (child + 1 < count && partKeys[child + 1] > partKeys[child])
        {
            child++;
        }
        if (partKeys[child] <= key)
        {
            break;
        }
        partKeys[at] = partKeys[child];
        at = child;
    }
    partKeys[at] = key;
};

/**
 * What the watch says was written of `[from, to)` put among the pages not sent yet.
 *
 * @param {{ watch: { take: (address: number, length: number) => number[] },
 *     dirty: PageMarks, parts?: Map<number, number[]> }} tracked
 * @param {number} from @param {number} bytes  an address and a length
 */
const takeWritten = (tracked, from, bytes)=>{
    const pages = tracked.watch.take(from, bytes);
    for (let k = 0; k < pages.length; k++)
    {
        tracked.dirty.add(pages[k]);
        tracked.parts?.delete(pages[k]);
    }
};

/**
 * The parts of a buffer's `[from, to)` on pages its write watch says were
 * written since they were last taken: what is sent or uploaded of them as it
 * is, with no comparison, since a write the watch saw is all a comparison
 * could have found. A page the range covers only in part stays in `dirty`,
 * with what of it was sent in `parts`, until all of it the buffer holds was
 * sent; a range that reaches it again sends only the rest, and a write the
 * watch says of it makes all of it unsent again. A page put in `dirty` other
 * than by the watch must have no parts.
 *
 * @param {{ watch: { take: (address: number, length: number) => number[] },
 *     dirty: PageMarks, parts?: Map<number, number[]> }} tracked
 * @param {number} base @param {number} length  the buffer's
 * @param {number} from @param {number} reach  what a draw names of it, which may run past
 *     its end (MinIndex and NumVertices as the program gave them): cut there, since
 *     the buffer's last page is often the next data's too
 * @param {PageMarks | null} [asked]  the buffer's pages the watch was asked of already, whose
 *     answer still stands: only the others are asked, and marked here
 * @returns {number}  how many numbers it wrote into `WRITTEN_SPANS`, two a span
 */
export function writtenSpans(tracked, base, length, from, reach, asked = null){
    const spans = WRITTEN_SPANS;
    let count = 0;
    const to = Math.min(reach, length);
    if (to <= from)
    {
        return 0;
    }
    const dirty = tracked.dirty;
    const parts = tracked.parts ??= new Map();
    // Page numbers whole, as the watch answers them: a buffer may lie past 4 GiB.
    const last = Math.floor((base + to - 1) / 4096);
    if (asked === null)
    {
        takeWritten(tracked, base + from, to - from);
    }
    else
    {
        for (let page = asked.find(Math.floor((base + from) / 4096), last, false); page >= 0;
            page = asked.find(page, last, false))
        {
            const known = asked.find(page, last, true);
            const end = known < 0 ? last : known - 1;
            takeWritten(tracked, page * 4096, (end - page + 1) * 4096);
            asked.mark(page, end);
        }
    }
    if (dirty.size === 0)
    {
        return 0;
    }
    for (let page = dirty.find(Math.floor((base + from) / 4096), last, true); page >= 0;)
    {
        const clear = dirty.find(page, last, false);
        const end = clear < 0 ? last : clear - 1;
        const low = Math.max(from, page * 4096 - base);
        const high = Math.min(to, (end + 1) * 4096 - base);
        // The run less what was sent of its pages since they were written.
        let at = low;
        // The run's pages holding parts, ascending, kept for their deletion below.
        const reached = parts.size > 0 ? partsReached(parts, page, end) : 0;
        if (reached > 0)
        {
            for (let k = 0; k < reached; k++)
            {
                const held = /** @type {number[]} */ (parts.get(partKeys[k]));
                for (let index = 0; index < held.length; index += 2)
                {
                    if (held[index] > at && at < high)
                    {
                        spans[count++] = at;
                        spans[count++] = Math.min(held[index], high);
                    }
                    at = Math.max(at, held[index + 1]);
                }
            }
        }
        if (at < high)
        {
            spans[count++] = at;
            spans[count++] = high;
        }
        // Only its first and last pages can be held in part: those keep what
        // was sent of them, and the rest are sent whole.
        const sentFrom = holdsPage(base, length, page, low, high) ? page : page + 1;
        const sentTo = holdsPage(base, length, end, low, high) ? end : end - 1;
        if (sentFrom <= sentTo)
        {
            dirty.take(sentFrom, sentTo);
            for (let k = 0; k < reached; k++)
            {
                if (partKeys[k] >= sentFrom && partKeys[k] <= sentTo)
                {
                    parts.delete(partKeys[k]);
                }
            }
        }
        for (let part = page; part <= end; part = part === end ? end + 1 : end)
        {
            if (part >= sentFrom && part <= sentTo)
            {
                continue;
            }
            const start = Math.max(0, part * 4096 - base);
            const stop = Math.min(length, (part + 1) * 4096 - base);
            let held = parts.get(part);
            if (!held)
            {
                held = [];
                parts.set(part, held);
            }
            if (sentOver(held, Math.max(low, start), Math.min(high, stop), start, stop))
            {
                dirty.take(part, part);
                parts.delete(part);
            }
        }
        page = end < last ? dirty.find(end + 1, last, true) : -1;
    }
    return count;
}
