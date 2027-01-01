/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Writes into code, and where code may be formed: a store into a page that
 * holds translated code drops the regions made of a byte it changed
 * (`storedInto`, judged against the bytes they were formed from), a page
 * written over too often is left to the other executor for a while
 * (`volatileUntil`) or taken for stubs (`STUB_WRITES`), and the pages'
 * generations tell a region formed before a write from one formed after. The
 * host's ways in - its own writes (`stored`), the stores an executor met
 * (`codeWritten`, `takeCodeWrites`), the write watch (`takeWrites`,
 * `markWritten`) and the threads' stacks (`noteStack`) - all end here.
 */

import { createCodeGranules } from './code-granules.js';
import { GUEST_PAGE, PageFlag, pageOf } from './pages.js';
import { SharedSwitch } from './shared-code.js';
import { PAGES } from './region-words.js';
import { sourcesOf as readBySummary } from './standing-region.js';
import { hashOfSources, ownPageAt, pagesFrom } from './summary-words.js';

/** The pages of the 4 GiB a runtime's code lies in. */
const BLOCK_PAGES = 2 ** 20;

/** @typedef {import('./state.js').RegionRecord} RegionRecord */

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createCodeWrites(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { bytesAt, readsHere, codeBase, codePages, codeShared, guestBytes, layout, nowMs,
        pages, read, settings
    } = /** @type {import('./state.js').Base} */ (state);
    const { bringsIn, byPage, candidates, counts, readsFaulted,
        stackCodeSeen, stackPages, unpublish, untestedFrom, watched } = rt;
    /** Where stores into code fell and the code was (`code-granules.js`). */
    const granules = import.meta.BOTTLIFY_DIAGNOSTICS !== false && codeShared !== null
        ? createCodeGranules() : null;
    /** Of the pages dropped whole, as one is with several executors: by who dropped it, the
     * finder of the store or an executor at its look, how many pages and regions, and how many
     * of either no store had changed a byte of; and what counting them cost. */
    const drops = { found: { pages: 0, unchanged: 0, regions: 0, same: 0 },
        looked: { pages: 0, unchanged: 0, regions: 0, same: 0 }, ms: 0 };
    let looking = false;
    /** @param {Set<RegionRecord>} on  the regions of a page about to go */
    const noteDrop = on=>{
        const began = performance.now();
        const by = looking ? drops.looked : drops.found;
        let same = 0;
        for (const record of on)
        {
            same += rt.facts.hash(record.facts, read) === record.hash ? 1 : 0;
        }
        by.pages++;
        by.regions += on.size;
        by.same += same;
        by.unchanged += same === on.size ? 1 : 0;
        drops.ms += performance.now() - began;
    };
    /** The code of a page about to be dropped for a store there.
     * @param {number} page @param {Iterable<RegionRecord>} on */
    const noteCode = (page, on)=>{
        for (const record of on)
        {
            rt.facts.granules(record.facts, (at, from, to)=>{
                if (at === page)
                {
                    granules?.code(page, from, to);
                }
            });
        }
    };
    /** @type {Map<number, number>} page -> times invalidated, the stamp a batch checks */
    const generation = new Map();
    /**
     * By page, the writes that dropped its regions: how many since `since`, the window's
     * start, how many in all (`costs`), and how many times it was left volatile.
     * @type {Map<number, { times: number, since: number, left: number, costs: number }>}
     */
    const dropped = new Map();
    /**
     * Writes that cost a page its regions, in all, past which it is a page of stubs: code a
     * program patches one piece at a time (a managed runtime's precode, each stub written
     * when its method is first called), never enough at once to be volatile, while every
     * write dropped each region that ran into a stub there.
     */
    const STUB_WRITES = 2;
    /** By volatile page, when it is translated again. @type {Map<number, number>} */
    const volatileUntil = new Map();
    /**
     * By volatile page, the entries of the regions writes dropped there, with
     * their tops: code that ran hot enough to be translated, which the
     * interpreter's own counts -- saturated long before the page is let go --
     * would not hand over again.
     * @type {Map<number, Map<number, number>>}
     */
    const leftEntries = new Map();
    /** The pages whose hold is over go back to the translator. */
    const liftVolatile = ()=>{
        if (volatileUntil.size === 0)
        {
            return;
        }
        const at = nowMs();
        for (const [page, until] of volatileUntil)
        {
            if (at >= until)
            {
                volatileUntil.delete(page);
                codePages.clear(page, PageFlag.VOLATILE);
                // What was asked for there while it was left formed nothing: asked
                // again, it is translated.
                candidates.forget(page, false);
                for (const [entry, top] of leftEntries.get(page) ?? [])
                {
                    rt.runtimeApi?.noteHot(entry, top, 256);
                }
                leftEntries.delete(page);
                const record = dropped.get(page);
                if (record !== undefined)
                {
                    record.times = 0;
                    record.since = at;
                }
            }
        }
    };

    /** What says that none of these pages was written since. Their generations' sum is the same
     * only where each is, as long as one only grows, is never taken out of the map, and the
     * pages asked are the same ones. @param {Iterable<number>} of */
    const stamp = of=>{
        let sum = 0;
        for (const page of of)
        {
            sum += generation.get(page) ?? 0;
        }
        return sum;
    };
    /** The same of the pages a region's code lies on.
     * @param {import('./summary.js').SummedRegion} region */
    const stampOf = region=>{
        const { summary } = region;
        if (summary === undefined)
        {
            return stamp(region.pages);
        }
        let sum = 0;
        for (let i = pagesFrom(summary), end = i + summary[PAGES]; i < end; i++)
        {
            const page = ownPageAt(summary, i);
            sum += page < 0 ? 0 : generation.get(page) ?? 0;
        }
        return sum;
    };

    /**
     * @param {number} page
     * @param {RegionRecord[]} [only]  the regions on it that go; every one by default
     * @returns {RegionRecord[]}  the regions that went, unless the page was left volatile
     */
    const invalidatePage = (page, only)=>{
        if (!watched(page))
        {
            return [];
        }
        const on = byPage.get(page);
        const going = only ?? (on ? [...on] : []);
        const cost = going.length;
        if (cost > 0)
        {
            unpublish(going, 'written');
            counts.invalidations += cost;
        }
        counts.queueDrops += candidates.forget(page);
        rt.hotWaits.leftOn(page, 'written');
        generation.set(page, (generation.get(page) ?? 0) + 1);
        // Only a write that cost a region counts towards volatility: the
        // loader placing an image writes a page many times before anything
        // on it is hot, and that is not a page that mixes code with data.
        if (cost === 0)
        {
            return going;
        }
        const at = nowMs();
        let record = dropped.get(page);
        if (record === undefined)
        {
            record = { times: 0, since: at, left: 0, costs: 0 };
            dropped.set(page, record);
        }
        record.costs++;
        if (at - record.since > settings.volatileWindowMs)
        {
            record.times = 0;
            record.since = at;
        }
        record.times++;
        if (record.times === settings.volatileAfter && !volatileUntil.has(page))
        {
            codePages.set(page, PageFlag.VOLATILE);
            volatileUntil.set(page, at + settings.volatileHoldMs * 2 ** Math.min(record.left, 5));
            leftEntries.set(page, new Map(going.map(one=>[one.entry, one.entryTop])));
            record.left++;
            counts.volatilePages++;
            return [];
        }
        return going;
    };

    /**
     * Whether a byte of `sources` in `[address, end)` reads otherwise now.
     * @param {{ start: number, bytes: Uint8Array }[]} sources @param {number} address
     * @param {number} end
     */
    const sourcesChanged = (sources, address, end)=>{
        for (const { start, bytes } of sources)
        {
            const from = Math.max(start, address);
            const to = Math.min(start + bytes.length, end);
            const now = from < to ? guestBytes(from, to) : null;
            if (now !== null)
            {
                for (let k = 0, at = from - start; k < now.length; k++, at++)
                {
                    if (now[k] !== bytes[at])
                    {
                        return true;
                    }
                }
                continue;
            }
            for (let at = from; at < to; at++)
            {
                if (read(at) !== bytes[at - start])
                {
                    return true;
                }
            }
        }
        return false;
    };
    /** Whether a region formed and not published reads otherwise now: by all forming read, kept
     * or hashed, else by the hash of its code.
     * @param {import('./summary.js').SummedRegion} region */
    const regionWritten = region=>{
        if (region.sources !== undefined)
        {
            return sourcesChanged(region.sources, 0, 0x100000000);
        }
        if (region.summary !== undefined && region.looked !== undefined)
        {
            return hashOfSources(readsHere(), region.summary) !== region.looked;
        }
        // Formed here, with nothing told of it.
        return /** @type {NonNullable<typeof rt.former>} */ (rt.former).hashRegion(read, region)
            !== region.hash;
    };
    /** What forming read of a region, as it is now, for its record to keep.
     * @param {import('./summary.js').SummedRegion} region */
    const sourcesNow = region=>region.sources ?? (region.summary === undefined ? undefined
        : readBySummary(region.summary, bytesAt));

    /**
     * Whether `sources` hold a byte of `[address, end)`.
     * @param {{ start: number, bytes: Uint8Array }[]} sources @param {number} address
     * @param {number} end
     */
    const sourcesMet = (sources, address, end)=>sources.some(({ start, bytes })=>
        start < end && address < start + bytes.length);

    /**
     * The bytes of each page a store into code has met, as the last store
     * there left them: what a store into none of the page's regions is judged
     * by. Only a choice of speed rides on it -- whether the page stays code --
     * since every region's own bytes are judged by its copy (`sources`).
     *
     * @type {Map<number, Uint8Array>}
     */
    const pageBytes = new Map();

    /**
     * Whether the store over `[address, end)` changed a byte of `page` from
     * what the page's copy holds, the copy taken up to date. A page met for
     * the first time has no copy to judge by: changed.
     *
     * @param {number} page @param {number} address @param {number} end
     */
    const pageChanged = (page, address, end)=>{
        const base = page * 4096;
        const copy = pageBytes.get(page);
        if (!copy)
        {
            const whole = guestBytes(base, base + 4096);
            if (whole !== null)
            {
                pageBytes.set(page, whole.slice());
                return true;
            }
            const made = new Uint8Array(4096);
            for (let at = 0; at < 4096; at++)
            {
                made[at] = read(base + at);
            }
            pageBytes.set(page, made);
            return true;
        }
        let changed = false;
        const to = Math.min(end, base + 4096);
        const from = Math.max(address, base);
        const current = from < to ? guestBytes(from, to) : null;
        if (current !== null)
        {
            for (let k = 0, at = from - base; k < current.length; k++, at++)
            {
                if (copy[at] !== current[k])
                {
                    copy[at] = current[k];
                    changed = true;
                }
            }
            return changed;
        }
        for (let at = from; at < to; at++)
        {
            const now = read(at);
            if (copy[at - base] !== now)
            {
                copy[at - base] = now;
                changed = true;
            }
        }
        return changed;
    };

    /** @param {any} record */
    const sourcesOf = record=>
        /** @type {{ start: number, bytes: Uint8Array }[]} */ (record.sources);
    /**
     * Of `records`, those a byte they were made from differs in. Its closure is here and not
     * in `storedInto`: a variable a closure holds costs a context at every host write.
     * @param {any[]} records @param {number} address @param {number} end
     */
    const changedOf = (records, address, end)=>
        records.filter(record=>sourcesChanged(sourcesOf(record), address, end));

    /**
     * Bytes at `[address, address + size)` were written while code stood on
     * their pages. A region goes when a byte it was made from now differs:
     * a program that writes its code over with the bytes already there -- a
     * mixer setting every voice's patch on each call, most of them as they
     * were -- keeps its translations, and one that changes a byte loses the
     * regions made of that byte and no other on the page. A page with a region
     * that kept no copy of its bytes goes whole, as every page did before its
     * first such store; the regions formed on it again keep theirs.
     *
     * The page's generation moves either way, so a region in flight from it
     * is checked again at its publication rather than trusted.
     *
     * @param {number} address @param {number} size
     * @param {boolean} [own]  the program's own store, whose dropped code is asked for again
     *     at once; a host's write (a file read, a loader) places bytes nothing has run yet,
     *     which run first where cold code runs
     */
    const storedInto = (address, size, own = true)=>{
        counts.codeStores++;
        if (size <= 0)
        {
            return;
        }
        const end = address + size;
        const last = (end - 1) >>> 12;
        for (let page = address >>> 12; page <= last; page++)
        {
            // No region and no candidate on the page: nothing a store there can
            // make wrong. Nearly every host write is an answer into a stack or
            // a buffer, and judging it would keep a copy of every page the host
            // ever wrote -- a game's files read, page for page -- to compare
            // the next write against.
            if (!watched(page))
            {
                continue;
            }
            const on = byPage.get(page);
            if (granules !== null && on !== undefined && on.size > 0)
            {
                noteCode(page, on);
                noteDrop(on);
            }
            // With other executors beside this one a page goes whole, as before:
            // their stores reach this one's regions only when it next looks
            // (`takeCodeWrites`), and keeping regions across that gap is not
            // yet judged by the executors' gate.
            // Walked rather than copied: every host write into a watched page
            // comes here, the arguments of every call into the guest among
            // them, and a copy of the page's regions per write was garbage.
            let whole = codeShared !== null || on === undefined || on.size === 0;
            if (!whole && on !== undefined)
            {
                for (const record of on)
                {
                    if (record.sources === undefined)
                    {
                        whole = true;
                        break;
                    }
                }
            }
            /** @type {any[] | undefined} */
            let met;
            if (!whole && on !== undefined)
            {
                met = [];
                for (const record of on)
                {
                    if (sourcesMet(sourcesOf(record), address, end))
                    {
                        met.push(record);
                    }
                }
            }
            // Into none of the page's regions' bytes: no translation is wrong
            // for it, and what is left to decide is whether the page stays
            // code. A store that changed what was there is data beside the
            // code -- a variable between two functions, written on every turn
            // of a loop -- and kept as code the page would send every such
            // store to the interpreter, ten times the loop's cost in the
            // measured case; it goes whole, as before any store was judged by
            // its bytes, and nothing is asked for again. One that wrote the
            // bytes already there is a patch set again over code no region
            // took in, and the page stays.
            if (met !== undefined && met.length === 0 && pageChanged(page, address, end))
            {
                invalidatePage(page);
                continue;
            }
            if (whole && codeShared === null)
            {
                // Only a single executor compares later stores with these bytes.
                pageChanged(page, address, end);
            }
            if (met !== undefined && met.length > 0 && pageBytes.has(page))
            {
                // Kept up to date for the next store into none of them.
                pageChanged(page, address, end);
            }
            const changed = met && changedOf(met, address, end);
            if (changed === undefined || changed.length > 0)
            {
                // Code hot enough to have been translated runs on as it is now,
                // on the interpreter, whose counts of it are long saturated: it
                // is asked for again at once, so the bytes written are what is
                // translated next.
                for (const one of invalidatePage(page, changed))
                {
                    if (own && codeShared === null)
                    {
                        rt.runtimeApi?.noteHot(one.entry, one.entryTop, 256);
                    }
                }
                continue;
            }
            counts.storesKept++;
            generation.set(page, (generation.get(page) ?? 0) + 1);
        }
    };
    /**
     * Host addresses and journal entries are absolute. Intersect the range
     * with this code block before converting either endpoint to page indices.
     * @param {number} address @param {number} size
     * @param {(offset: number, length: number, own: boolean) => void} apply
     * @param {boolean} own
     */
    const inBlock = (address, size, apply, own)=>{
        if (layout.space === undefined)
        {
            apply(address >>> 0, size, own);
            return;
        }
        const offset = address - codeBase;
        const start = Math.max(0, offset);
        const end = Math.min(2 ** 32, offset + size);
        if (start < end)
        {
            apply(start, end - start, own);
        }
    };
    /** @param {number} address @param {number} size @param {boolean} [own] */
    const storeIntoBlock = (address, size, own = true)=>inBlock(address, size, storedInto, own);

    /** @param {number} address */
    const translatable = address=>(codePages.get(address >>> 12)
        & (PageFlag.VOLATILE | PageFlag.INACCESSIBLE | PageFlag.NO_EXECUTE)) === 0
        // A diagnostic: a range left to the interpreter, to find which code a
        // translation goes wrong in by halving it.
        && !(settings.interpretRange && address >= settings.interpretRange[0]
            && address < settings.interpretRange[1]);
    /** @param {number} page */
    const stubPage = page=>(dropped.get(page)?.costs ?? 0) >= STUB_WRITES;
    /** Whether the region at an entry may form on an address (`formableFrom`).
     * @param {number} address @param {number} entry */
    const formableAt = (address, entry)=>{
        const home = entry >>> 12;
        return translatable(address) && (address >>> 12 === home
            || !stubPage(home) && !stubPage(address >>> 12) && bringsIn(entry, address));
    };
    /**
     * What a region formed from `entry` may form on: a page of stubs (`STUB_WRITES`) holds
     * only regions entered there, which stay on it, so a write to a stub drops the stub's
     * own small region and none that ran into it from elsewhere.
     *
     * @param {number} entry
     * @returns {(address: number) => boolean}
     */
    const formableFrom = entry=>address=>formableAt(address, entry);
    /**
     * `[address, address + size)` was written over code: the regions made of
     * a byte it changed go (`storedInto`).
     *
     * @param {number} address @param {number} size
     * @param {boolean} [own]  a store of the program's own, met by the host's
     *     interpreter, rather than the host's write
     */
    const stored = (address, size, own = false)=>{
        pages.markWrittenRange(address, size);
        storeIntoBlock(address, size, own);
    };
    /** The pages of a store into code, already made, marked for the process's other executors.
     * @param {number} address @param {number} size */
    const tellOthers = (address, size)=>{
        if (codeShared === null)
        {
            return;
        }
        // Not by `inBlock`: an offset past 2^30 given to another function is an object made in
        // V8, a page's number is not.
        let first = address >>> 12, at = address & 4095, length = size;
        if (layout.space !== undefined)
        {
            const offset = address - codeBase;
            const start = Math.max(0, offset);
            length = Math.min(2 ** 32, offset + size) - start;
            first = Math.floor(start / 4096);
            at = start % 4096;
        }
        if (length > 0)
        {
            codeShared.mark(first, first + Math.floor((at + length - 1) / 4096));
            granules?.store(first, at, length);
        }
    };
    /**
     * A store this executor met reached code: `stored` as the program's own,
     * and the other executors of the process are told their translations of
     * the pages go too.
     *
     * @param {number} address @param {number} size
     */
    const codeWritten = (address, size)=>{
        if (size <= 0)
        {
            return;
        }
        stored(address, size, true);
        tellOthers(address, size);
    };
    const codePage = codeBase / GUEST_PAGE;
    /** Whether code on a page of the space is translated or asked for: a host's store there is one
     * to judge (`storedInto`), the page's flag telling of the translated alone.
     * @param {number} page */
    const pageAsked = page=>page >= codePage && page - codePage < BLOCK_PAGES
        && watched(page - codePage);
    const pageLimit = (layout.space ?? 2 ** 32) / GUEST_PAGE;
    const lastPage = pageOf(pageLimit * GUEST_PAGE - 1);
    /**
     * The pages from `first` to `last` written since they were
     * armed, or never armed, each armed from now: a store finds an armed
     * page by the flag its page check already reads (`PageFlag.WATCH`),
     * and only its first store after the arming does more than any store
     * does. A page on a thread's stack is always among them while stores
     * through esp go untested (`looseStacks`): no store there would mark
     * it. A store another executor tested before this call and makes after
     * it lands unmarked, and arming a page wipes its mark for every caller:
     * the host's write watch (`write-clock.js` in the cpu layer) answers both.
     *
     * The pages go into `written` from its start and the answer is how many: the list
     * keeps its room, as emptying it (length 0) dropped its store at each clean look.
     *
     * @param {number} first @param {number} last  pages: an address past 2^30 is an object to V8
     * @param {number[]} written  filled from its start; past the count it is stale
     * @param {(page: number, last: number) => number} [untested]  the first page of a range
     *     whose stores go untested in any runtime sharing the flags (`untestedFrom`)
     * @returns {number}  how many pages
     */
    const takeWrites = (first, last, written, untested)=>{
        const stacks = untested ?? untestedFrom;
        // An unaddressable tail cannot be armed. Always report it as changed.
        const end = Math.min(last, lastPage);
        let count = 0;
        for (let from = first; from <= end;)
        {
            const stack = stacks(from, end);
            // Most pages are clean, and passed over without a call each.
            for (let page = pages.writtenFrom(from, stack - 1); page < stack;
                page = pages.writtenFrom(page + 1, stack - 1))
            {
                if (pages.takeWritten(page))
                {
                    written[count++] = page;
                }
            }
            if (stack <= end)
            {
                written[count++] = stack;
            }
            from = stack + 1;
        }
        for (let page = Math.max(first, end + 1); page <= last; page++)
        {
            written[count++] = page;
        }
        return count;
    };
    /**
     * Bytes another thread wrote into guest memory in place, outside every
     * path a write takes here: the armed pages they reach are marked.
     *
     * @param {number} address @param {number} length
     */
    const markWritten = (address, length)=>{
        pages.markWrittenRange(address, length);
    };
    /** A page of the block another executor wrote, or closed: nothing made of a closed one runs
     * again, though its bytes are as they were. @param {number} page */
    const pageWritten = page=>{
        if ((codePages.get(page) & PageFlag.INACCESSIBLE) !== 0)
        {
            invalidatePage(page);
            return;
        }
        if (!watched(page))
        {
            // As `storedInto` passes it over, its address no object made for that.
            counts.codeStores++;
            return;
        }
        storedInto(page * 4096, 4096);
    };
    /** The program closed a page of the block, its flag saying so already: here and on the
     * process's other executors nothing made of it runs again. @param {number} page */
    const pageClosed = page=>{
        invalidatePage(page);
        codeShared?.mark(page, page);
    };
    /** The switches as last taken (`takeCodeWrites`). */
    let switchesTaken = 0;
    /**
     * The stores into code the process's other executors met since this
     * one last looked: its translations of those pages go. Asked before
     * each slice.
     */
    const takeCodeWrites = ()=>{
        // A switch another executor flipped is this one's too.
        const raised = codeShared?.switches() ?? 0;
        switchesTaken = raised;
        if ((raised & SharedSwitch.STACKS_TESTED) !== 0)
        {
            stackCodeSeen('stackCode', 'told by another executor');
        }
        if ((raised & SharedSwitch.STACK_ASTRAY) !== 0)
        {
            rt.stackAstray('told by another executor');
        }
        if ((raised & SharedSwitch.PAST_RUN) !== 0)
        {
            rt.runPassed();
        }
        if ((raised & SharedSwitch.READS_CHECKED) !== 0)
        {
            readsFaulted();
        }
        if ((raised & SharedSwitch.FRAMES_MAPPED) !== 0)
        {
            rt.framesMapped();
        }
        looking = true;
        try
        {
            return codeShared?.take(pageWritten) ?? 0;
        }
        finally
        {
            looking = false;
        }
    };
    /**
     * Unchecked stack stores target the low 4 GiB, regardless of where
     * the code runs. Only code in that same block can overlap them.
     * @param {number} base @param {number} size
     */
    const noteStack = (base, size)=>{
        const start = layout.space === undefined ? base >>> 0 : base;
        const end = Math.min(start + Math.max(1, size), 2 ** 32);
        if (start >= end)
        {
            return;
        }
        const first = pageOf(start);
        const last = pageOf(end - 1);
        codeShared ? codeShared.noteStack(first, last) : stackPages.add(first, last);
        if (codeBase !== 0)
        {
            return;
        }
        for (let page = first; page <= last; page++)
        {
            if ((codePages.get(page) & PageFlag.HAS_CODE) !== 0)
            {
                stackCodeSeen('stackCode', `a stack laid over the code on page 0x${
                    (page * GUEST_PAGE).toString(16)}`);
            }
        }
    };
    return {
        dropped,
        STUB_WRITES,
        volatileUntil,
        liftVolatile,
        stamp,
        stampOf,
        regionWritten,
        sourcesNow,
        invalidatePage,
        sourcesChanged,
        pageBytes,
        storedInto,
        storeIntoBlock,
        translatable,
        stubPage,
        formableFrom,
        formableAt,
        stored,
        codeWritten,
        pageAsked,
        tellOthers,
        codeGranules: ()=>granules?.report(),
        codeDrops: ()=>(granules === null ? undefined : drops),
        takeWrites,
        markWritten,
        takeCodeWrites,
        pageClosed,
        // A switch too: a thread moved to another stack in a call goes on there at once.
        codeWaits: ()=>codeShared !== null && (codeShared.waits()
            || codeShared.switches() !== switchesTaken),
        /** The words another executor tells this one of a write into code by, and as they are to
         * read where nothing came: `codeWaits` for who reads memory alone. */
        codeWaitsAt: codeShared === null ? null : /** @type {[number, number]} */ (
            [codeShared.switchesAt, codeShared.marksAt]),
        switchesTaken: ()=>switchesTaken,
        noteStack,
    };
}
