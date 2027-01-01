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
     * @param {number} [place]  where in its first page the buffer begins
     */
    constructor(first, count, all = false, place = 0){
        this.first = first;
        this.place = place;
        this.count = count;
        /** A bit a page, 32 a word: one word lies here, more in a list. A buffer of a few pages is
         * made and let go of by the thousand. */
        this.word = 0;
        this.words = count > 32 ? new Int32Array((count + 31) >>> 5) : null;
        /** How many pages are marked. */
        this.size = 0;
        if (all)
        {
            this.reset(true);
        }
    }

    /** Every page marked, or none. @param {boolean} all */
    reset(all){
        this.words?.fill(all ? -1 : 0);
        this.word = 0;
        this.size = all ? this.count : 0;
        if (all && this.count > 0)
        {
            this.#put((this.count - 1) >>> 5, bitsFrom(0, (this.count - 1) & 31));
        }
    }

    /** @param {number} at */
    #get(at){
        return this.words === null ? this.word : this.words[at];
    }

    /** @param {number} at @param {number} word */
    #put(at, word){
        if (this.words === null)
        {
            this.word = word | 0;
            return;
        }
        this.words[at] = word;
    }

    /** Marks a page of the buffer; one outside it is not the buffer's. @param {number} page */
    add(page){
        const at = page - this.first;
        if (at >= 0 && at < this.count)
        {
            const bit = 1 << (at & 31);
            const word = this.#get(at >>> 5);
            if ((word & bit) === 0)
            {
                this.#put(at >>> 5, word | bit);
                this.size++;
            }
        }
    }

    /** @param {number} page */
    has(page){
        const at = page - this.first;
        return at >= 0 && at < this.count && (this.#get(at >>> 5) & (1 << (at & 31))) !== 0;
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
            const word = set ? this.#get(at >>> 5) : ~this.#get(at >>> 5);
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
            const marked = this.#get(word);
            this.size += bitsIn(mask & ~marked);
            this.#put(word, marked | mask);
        }
    }

    /** Unmarks every page. */
    clear(){
        if (this.size > 0)
        {
            this.words?.fill(0);
            this.word = 0;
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
            const marked = this.#get(word);
            const taken = marked & mask;
            if (taken === 0)
            {
                continue;
            }
            this.#put(word, marked & ~mask);
            this.size -= bitsIn(taken);
            if (into)
            {
                const there = into.#get(word);
                into.size += bitsIn(taken & ~there);
                into.#put(word, there | taken);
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
        length > 0 ? Math.floor((base + length - 1) / 4096) - first + 1 : 0, all,
        base - first * 4096);
};

/**
 * Whether `[low, high)` of a buffer of `length` bytes holds all of the page that begins at
 * `start` of it, before its first byte for the page it begins in.
 *
 * @param {number} length @param {number} start @param {number} low @param {number} high
 */
const holdsPage = (length, start, low, high)=>Math.max(0, start) >= low
    && Math.min(length, start + 4096) <= high;

/** What of one page was sent: `ends`' first `count`, a start and an end a part, sorted, apart.
 * @typedef {{ count: number, ends: number[] }} PageParts */

/** @type {Map<number, PageParts>} */
const NO_LISTS = new Map();

/** @param {PageParts} parts */
const emptied = parts=>{
    parts.count = 0;
};
/**
 * What was sent of a buffer's pages held in part, by page. The list of a page let go of waits
 * for its next: a page a program fills a quad at a time is held anew every frame.
 */
export class SentParts {
    constructor(){
        /** Every page held once, those let go of with no part. @type {Map<number, PageParts>} */
        this.lists = NO_LISTS;
        /** The pages held. */
        this.size = 0;
    }

    /** @param {number} page @returns {PageParts | undefined} */
    of(page){
        const parts = this.lists.get(page);
        return parts !== undefined && parts.count > 0 ? parts : undefined;
    }

    /** @param {number} page */
    drop(page){
        const parts = this.of(page);
        if (parts !== undefined)
        {
            parts.count = 0;
            this.size--;
        }
    }

    clear(){
        if (this.size > 0)
        {
            this.lists.forEach(emptied);
            this.size = 0;
        }
    }

    /**
     * Adds `[low, high)` to what was sent of a page, and answers whether that is now all of
     * `[start, end)`, the page's in the buffer.
     *
     * @param {number} page @param {number} low @param {number} high
     * @param {number} start @param {number} end
     */
    add(page, low, high, start, end){
        let parts = this.lists.get(page);
        if (parts === undefined)
        {
            parts = { count: 0, ends: [] };
            // Its own with the first part: a buffer sent whole has none.
            this.lists = this.lists === NO_LISTS ? new Map() : this.lists;
            this.lists.set(page, parts);
        }
        this.size += Number(parts.count === 0);
        const { count, ends } = parts;
        let at = 0;
        while (at < count && ends[at + 1] < low)
        {
            at += 2;
        }
        let cut = at;
        while (cut < count && ends[cut] <= high)
        {
            low = Math.min(low, ends[cut]);
            high = Math.max(high, ends[cut + 1]);
            cut += 2;
        }
        // The parts from `at` to `cut` become one, those after moved in place.
        if (cut === at)
        {
            for (let k = count - 1; k >= at; k--)
            {
                ends[k + 2] = ends[k];
            }
        }
        else
        {
            for (let k = cut; k < count; k++)
            {
                ends[at + 2 + k - cut] = ends[k];
            }
        }
        ends[at] = low;
        ends[at + 1] = high;
        parts.count = count + 2 - (cut - at);
        return parts.count === 2 && low <= start && high >= end;
    }
}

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
/** @param {PageParts} parts @param {number} key */
const listReached = (parts, key)=>{
    if (parts.count > 0 && key >= reachFirst && key <= reachLast)
    {
        partKeys[partKeyCount++] = key;
    }
};
/**
 * The pages of `parts` from `first` to `last`, ascending, into `partKeys`: how many. A
 * range of fewer pages than `parts` holds asks each of its pages; a longer one lists what
 * `parts` holds in it and sorts that, so neither costs more than n log n of the smaller.
 *
 * @param {SentParts} parts @param {number} first @param {number} last
 */
const partsReached = (parts, first, last)=>{
    partKeyCount = 0;
    if (last - first < parts.lists.size)
    {
        for (let page = first; page <= last; page++)
        {
            if (parts.of(page) !== undefined)
            {
                partKeys[partKeyCount++] = page;
            }
        }
        return partKeyCount;
    }
    reachFirst = first;
    reachLast = last;
    parts.lists.forEach(listReached);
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
 *     dirty: PageMarks, parts?: SentParts }} tracked
 * @param {number} page @param {number} place  where from: a page, and the byte from its start
 * @param {number} bytes
 */
const takeWritten = (tracked, page, place, bytes)=>{
    const pages = tracked.watch.take(page * 4096 + place, bytes);
    for (let k = 0; k < pages.length; k++)
    {
        tracked.dirty.add(pages[k]);
        tracked.parts?.drop(pages[k]);
    }
};

/**
 * The watch asked of the pages from `first` to `last` not in `asked`, which then are.
 *
 * @param {Parameters<typeof takeWritten>[0]} tracked
 * @param {number} first @param {number} last @param {PageMarks} asked
 */
const askUnasked = (tracked, first, last, asked)=>{
    for (let page = asked.find(first, last, false); page >= 0;
        page = asked.find(page, last, false))
    {
        const known = asked.find(page, last, true);
        const end = known < 0 ? last : known - 1;
        takeWritten(tracked, page, 0, (end - page + 1) * 4096);
        asked.mark(page, end);
    }
};

/** How many pages past a draw's first byte are looked at for what was sent: a program that
 * appends draws what comes next. */
const AHEAD = 16;
/** Past a buffer's beginning and its end: words, as a number past them is an object each time. */
export const BEFORE_ALL = -0x80000000, AFTER_ALL = 0x7fffffff;
/** What `sentFrom` found: of no more than one buffer, read before the next. */
export const SENT = { low: 0, high: 0 };

/**
 * The bytes from about `at` on of which none was written and not sent, into `SENT`: from `low` up
 * to `high`, the same where that byte waits; past the buffer's ends where they reach them, since a
 * draw that names more is cut there. With `at` below 0 it is the whole buffer or none of it.
 *
 * @param {Parameters<typeof takeWritten>[0]} tracked @param {number} length
 * @param {number} at @param {PageMarks} asked  as `writtenSpans` has it
 */
export function sentFrom(tracked, length, at, asked){
    const { dirty, parts } = tracked;
    const { first: home, place, count } = dirty;
    SENT.low = SENT.high = 0;
    if (at < 0 || dirty.size === 0)
    {
        // Nothing waits that is known of: the rest is asked about, once a run.
        dirty.size === 0 && askUnasked(tracked, home, home + count - 1, asked);
        if (dirty.size === 0)
        {
            SENT.low = BEFORE_ALL;
            SENT.high = AFTER_ALL;
        }
        if (at < 0 || dirty.size === 0)
        {
            return;
        }
    }
    const here = home + (place + at >>> 12);
    const last = Math.min(home + count - 1, here + AHEAD);
    if (at >= length)
    {
        return;
    }
    askUnasked(tracked, here, last, asked);
    /** @param {number} page */
    const startOf = page=>(page - home << 12) - place;
    let high = at;
    for (let page = here; page >= 0 && high === Math.max(at, startOf(page));)
    {
        if (dirty.has(page))
        {
            high = partEnd(parts?.of(page), high);
            page = page < last ? page + 1 : -1;
            continue;
        }
        page = dirty.find(page, last, true);
        high = startOf(page < 0 ? last + 1 : page);
    }
    const low = dirty.has(here) ? at : startOf(here);
    SENT.low = low <= 0 ? BEFORE_ALL : low;
    SENT.high = high >= length ? AFTER_ALL : high;
}

/** Where the part that holds byte `at` ends, or `at`. @param {PageParts | undefined} parts
 * @param {number} at */
const partEnd = (parts, at)=>{
    const held = parts === undefined ? 0 : parts.count;
    for (let k = 0; k < held; k += 2)
    {
        const { ends } = /** @type {PageParts} */ (parts);
        if (ends[k] <= at && at < ends[k + 1])
        {
            return ends[k + 1];
        }
    }
    return at;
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
 *     dirty: PageMarks, parts?: SentParts }} tracked
 * @param {number} length  the buffer's; where it begins, `dirty` knows
 * @param {number} from @param {number} reach  what a draw names of it, which may run past
 *     its end (MinIndex and NumVertices as the program gave them): cut there, since
 *     the buffer's last page is often the next data's too
 * @param {PageMarks | null} [asked]  the buffer's pages the watch was asked of already, whose
 *     answer still stands: only the others are asked, and marked here
 * @returns {number}  how many numbers it wrote into `WRITTEN_SPANS`, two a span
 */
export function writtenSpans(tracked, length, from, reach, asked = null){
    const spans = WRITTEN_SPANS;
    let count = 0;
    // Places in a buffer held whole (`| 0`): V8 takes what comes of a float for one, and boxes it
    // at each call it is handed to.
    const to = Math.min(reach, length) | 0;
    if (to <= from)
    {
        return 0;
    }
    const dirty = tracked.dirty;
    // Not its address: past 1 GiB one is an object made at each call it is handed to.
    const { first: home, place: offset } = dirty;
    const parts = tracked.parts ??= new SentParts();
    // Page numbers whole, as the watch answers them: a buffer may lie past 4 GiB.
    const first = home + (offset + from >>> 12) | 0;
    const last = home + (offset + to - 1 >>> 12) | 0;
    if (asked === null)
    {
        takeWritten(tracked, home, offset + from, to - from);
    }
    else
    {
        askUnasked(tracked, first, last, asked);
    }
    if (dirty.size === 0)
    {
        return 0;
    }
    for (let page = dirty.find(first, last, true); page >= 0;)
    {
        const clear = dirty.find(page, last, false);
        const end = clear < 0 ? last : clear - 1;
        /** Where in the buffer the run's first page begins, and its last. */
        const pageAt = (page - home << 12) - offset | 0;
        const endAt = (end - home << 12) - offset | 0;
        const low = Math.max(from, pageAt) | 0;
        const high = Math.min(to, endAt + 4096) | 0;
        // The run less what was sent of its pages since they were written.
        let at = low;
        // The run's pages holding parts, ascending, kept for their deletion below.
        const reached = parts.size > 0 ? partsReached(parts, page, end) : 0;
        if (reached > 0)
        {
            for (let k = 0; k < reached; k++)
            {
                const { count: held, ends } = /** @type {PageParts} */ (parts.of(partKeys[k]));
                for (let index = 0; index < held; index += 2)
                {
                    if (ends[index] > at && at < high)
                    {
                        spans[count++] = at;
                        spans[count++] = Math.min(ends[index], high);
                    }
                    at = Math.max(at, ends[index + 1]);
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
        const wholeFrom = holdsPage(length, pageAt, low, high) ? page : page + 1;
        const wholeTo = holdsPage(length, endAt, low, high) ? end : end - 1;
        if (wholeFrom <= wholeTo)
        {
            dirty.take(wholeFrom, wholeTo);
            for (let k = 0; k < reached; k++)
            {
                if (partKeys[k] >= wholeFrom && partKeys[k] <= wholeTo)
                {
                    parts.drop(partKeys[k]);
                }
            }
        }
        for (let part = page; part <= end; part = part === end ? end + 1 : end)
        {
            if (part >= wholeFrom && part <= wholeTo)
            {
                continue;
            }
            const start = Math.max(0, part === page ? pageAt : endAt);
            const stop = Math.min(length, (part === page ? pageAt : endAt) + 4096);
            if (parts.add(part, Math.max(low, start), Math.min(high, stop), start, stop))
            {
                dirty.take(part, part);
                parts.drop(part);
            }
        }
        page = end < last ? dirty.find(end + 1, last, true) : -1;
    }
    return count;
}
