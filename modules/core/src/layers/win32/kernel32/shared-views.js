/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Views of one page-file section that see each other's writes, across the
 * processes of a run on the engine's thread and within one of them.
 *
 * With Cellar, complete common anonymous frames in the same RAM
 * use one physical mapping. Their readers see stores immediately. Only one
 * representative of the group participates in synchronization with other
 * ranges. Separate memories and partial frames still need the sparse path.
 *
 * On the sparse path processes take turns, so the views are made to
 * agree at the edges of a turn. As a turn begins, every other process's view
 * of a shared section is compared with what it held when last looked at, and
 * the bytes that changed go to the section's own copy -- read out of the
 * other process's memory, which is current whatever that process is doing,
 * since a turn of one may begin while another waits inside its own (a parent
 * waiting in CreateProcess while its child runs). Then this process's views
 * whose section moved on are brought up to date. As a turn ends, its own
 * writes go to the section the same way. A reader in one process sees a write
 * of another from its next turn on. Two views of a section in one process
 * agree from one turn to the next on this path.
 *
 * A turn compares only frames with multiple independent views.
 */

import { copyOnWrite, writtenCopy } from './view-rights.js';
import { createFileViews } from './file-views.js';
import { RoomRefused } from '@bottlify/cellar';
import { createSectionStore } from '@bottlify/cellar/advanced';

/** @typedef {ReturnType<ReturnType<typeof createSectionStore>['index']>} PageIndex */

/**
 * @typedef {ReturnType<typeof import('@bottlify/cellar').openFrames>['share']} Share
 * @typedef {NonNullable<ReturnType<Share>>} Binding
 * @typedef {ReturnType<typeof import('@bottlify/cellar').openFrames>['takeResident']} Take
 *
 * One process's window onto a section.
 *
 * @typedef {Object} SharedView
 * @property {SharedView[]} [parts]
 * @property {Share} [share]
 * @property {Take} [take]
 * @property {boolean} [external]  Mapping has its own backing or write watch.
 * @property {Binding} [binding]
 * @property {SharedView[]} [peers]  The first is the group's representative.
 * @property {number} process  Whose turns it agrees at.
 * @property {import('../../../system/port.js').FoldRuns} foldRuns
 * @property {(address: number, bytes: Uint8Array) => void} write
 * @property {(address: number, length: number) => void} zero
 * @property {number} address  Where the view is in that process.
 * @property {number} offset   Where it starts in the section.
 * @property {number} length
 * @property {PageIndex} [seen]  Immutable pages at the last agreement.
 * @property {number} [version]      The section's version they were.
 * @property {any} [section]
 * @property {import('./heap.js').ViewRegion} [region]
 * @property {boolean} [cow]  This view has had private protection.
 */

/**
 * @typedef {Object} SharedSection
 * @property {PageIndex} pages  Only pages written at least once.
 * @property {Map<number, SharedSection>} frames  The parent mapping's frame directory.
 * @property {boolean} closed
 * @property {number} size
 * @property {number} version     Moved on by every turn that changed it.
 * @property {Set<SharedView>} views
 */

const PAGE = 4096;
const FRAME = 65536;

/**
 * How many of `count` bytes of `source` from `from` agree with the sparse page from `start`.
 *
 * @param {Uint8Array} source @param {number} from @param {number} count
 * @param {Uint8Array | undefined} page @param {number} start
 */
function matching(source, from, count, page, start){
    let i = 0;
    while (i < count && source[from + i] === (page?.[start + i] ?? 0))
    {
        i++;
    }
    return i;
}

/**
 * How many bytes from `done` of a view lie in one page of the section and one of its memory.
 *
 * @param {SharedView} view @param {number} done @param {number} most
 */
const pieceAt = (view, done, most)=>Math.min(most, PAGE - (view.offset + done) % PAGE,
    PAGE - (view.address + done) % PAGE);

/** @param {Parameters<typeof createSectionStore>[0]} run */
export function createSharedViews(run){
    const store = createSectionStore(run);
    const files = createFileViews();
    // Shared only for reading. Install a private index before the first merge.
    const emptyPages = store.index();
    /** Sections by the object a mapping is. @type {WeakMap<object, Map<number, SharedSection>>} */
    const sections = new WeakMap();
    /** Those with two views or more: the only ones a turn looks at. @type {Set<SharedSection>} */
    const active = new Set();
    const counts = { flushed: 0, refreshed: 0, compared: 0, direct: 0, joins: 0,
        noTransfer: 0, noExclusiveFrame: 0 };
    // Attempts, including retries. Count per mapping without a transfer
    // hook, per part with one. Only the longest run can be transferred.
    const unavailable = { external: 0, missing: 0 };
    const excluded = { closed: 0, peers: 0, views: 0, cow: 0, pages: 0, partial: 0, otherRun: 0 };
    /** Previous readers can still hold a translation. @type {Set<Binding>} */
    const retiring = new Set();
    /** @type {Set<SharedView>} */
    const survivors = new Set();
    /** @param {SharedView} view */
    const takeBack = view=>{
        if (!view.peers && view.binding)
        {
            if (!view.binding.takeBack())
            {
                survivors.add(view);
                return;
            }
            view.binding = undefined;
        }
        survivors.delete(view);
    };
    /** @param {Binding} binding */
    const retire = binding=>{
        if (binding.release())
        {
            retiring.delete(binding);
        }
    };
    const drain = ()=>{
        survivors.forEach(takeBack);
        retiring.forEach(retire);
    };
    /** @param {SharedView} view */
    const release = view=>{
        survivors.delete(view);
        if (view.binding && !view.binding.release())
        {
            retiring.add(view.binding);
        }
        view.binding = undefined;
    };

    // No work on a turn for a single view. On process exit even that
    // view must give back its last writes before its memory disappears.
    /** @type {Set<SharedSection>} */
    const single = new Set();

    /**
     * The view a turn's edge is looking at, for `gather` and `compare`: one record for them
     * all, as one look never runs inside another, since a closure for each made garbage at
     * every turn. `finished` lets go of what it names.
     */
    const look = {
        section: /** @type {SharedSection} */ (/** @type {unknown} */ (null)),
        view: /** @type {SharedView} */ (/** @type {unknown} */ (null)),
        /** The view's history as the look began. @type {PageIndex | undefined} */
        seen: undefined,
        /** The history it leaves with, null where the view keeps none. @type {PageIndex | null} */
        next: null,
        changed: false,
        /** Where in the view the bytes folded began. */
        done: 0,
        /** For `compare`: how many of them agree with the section. */
        same: 0,
    };
    /** @param {SharedSection} section @param {SharedView} view */
    const started = (section, view)=>{
        if (look.view)
        {
            throw new Error('shared views: a look begun inside another');
        }
        look.section = section;
        look.view = view;
    };
    const finished = ()=>{
        look.section = /** @type {any} */ (null);
        look.view = /** @type {any} */ (null);
        look.seen = undefined;
        look.next = null;
    };

    /**
     * Takes what differs of one page's piece of a view into the section. A merge can change
     * the page and its history, so they are looked up for every piece.
     *
     * @param {number} done  Where in the view it lies.
     * @param {Uint8Array} source @param {number} from @param {number} count
     */
    const gatherPiece = (done, source, from, count)=>{
        const { section, view, seen } = look;
        const region = view.cow ? view.region : null;
        const copies = region?.copies;
        const key = Math.floor((view.offset + done) / PAGE);
        const start = (view.offset + done) % PAGE;
        const address = view.address + done;
        const base = address - address % PAGE;
        if (copies?.copied?.has(base))
        {
            return;
        }
        const page = section.pages.get(key);
        if (matching(source, from, count, seen ? seen.get(key) : page, start) < count)
        {
            const protection = region?.pages?.get(base) ?? region?.protect ?? 0;
            if (copies && copyOnWrite(protection))
            {
                (copies.copied ??= new Set()).add(base);
                region?.pages?.set(base, writtenCopy(protection));
                return;
            }
            if (look.next === emptyPages)
            {
                view.seen = look.next = store.index();
            }
            if (!seen)
            {
                look.next?.observe(key, section.pages);
            }
            if (section.pages === emptyPages)
            {
                section.pages = store.index();
            }
            section.pages.merge(key, start, source.subarray(from, from + count),
                look.next ?? undefined);
            if (!section.pages.size)
            {
                section.pages = emptyPages;
            }
            if (!look.changed)
            {
                // A later merge may fail after this page became visible.
                section.version++;
                counts.flushed++;
                look.changed = true;
            }
        }
        else if (!seen && page && look.next)
        {
            if (look.next === emptyPages)
            {
                view.seen = look.next = store.index();
            }
            look.next.observe(key, section.pages);
        }
    };

    /**
     * @param {null} seed @param {number} offset @param {Uint8Array} source
     * @param {number} [first] @param {number} [length]  where in the bytes the piece lies
     */
    const gather = (seed, offset, source, first = 0, length = source.length)=>{
        for (let at = 0; at < length;)
        {
            const done = look.done + offset + at;
            const count = pieceAt(look.view, done, length - at);
            gatherPiece(done, source, first + at, count);
            at += count;
        }
        return seed;
    };

    /**
     * Up to the first byte that differs.
     *
     * @param {null} seed @param {number} offset @param {Uint8Array} source
     * @param {number} [first] @param {number} [length]  where in the bytes the piece lies
     */
    const compare = (seed, offset, source, first = 0, length = source.length)=>{
        const { section, view } = look;
        for (let at = 0; at < length && look.same === offset + at;)
        {
            const done = look.done + offset + at;
            const count = pieceAt(view, done, length - at);
            const page = section.pages.get(Math.floor((view.offset + done) / PAGE));
            // A page nobody wrote is what a new view has already.
            look.same += !page && view.version === undefined ? count
                : matching(source, first + at, count, page, (view.offset + done) % PAGE);
            at += count;
        }
        return seed;
    };

    /**
     * A view's history of the pages in [`done`, `end`) of it, which it shows now.
     *
     * @param {SharedSection} section @param {SharedView} view
     * @param {number} done @param {number} end
     */
    const observe = (section, view, done, end)=>{
        for (; done < end; done += pieceAt(view, done, end - done))
        {
            const key = Math.floor((view.offset + done) / PAGE);
            const page = section.pages.get(key);
            if (page && view.seen === emptyPages)
            {
                view.seen = store.index();
            }
            if (view.seen && view.seen !== emptyPages && (page || view.version !== undefined))
            {
                view.seen.observe(key, section.pages);
            }
        }
    };

    /**
     * A view borrows the section's immutable pages until it writes. Absent
     * pages are zeros. Preserve sibling edits even in the same word.
     *
     * @param {SharedSection} section @param {SharedView} view
     * @param {boolean} [sharing]  a second view is about to join
     */
    const flush = (section, view, sharing = false)=>{
        const region = view.cow ? view.region : null;
        const copies = region?.copies;
        // A store of the existing value also breaks sharing. If available,
        // use the same write watch VirtualQuery uses.
        if (copies?.watch)
        {
            for (const number of copies.watch.take(view.address, view.length))
            {
                const at = number * PAGE;
                const protection = region?.pages?.get(at) ?? region?.protect ?? 0;
                if (copyOnWrite(protection))
                {
                    (copies.copied ??= new Set()).add(at);
                    region?.pages?.set(at, writtenCopy(protection));
                }
            }
        }
        const current = view.version === section.version;
        const length = Math.max(0, Math.min(view.length, section.size - view.offset));
        started(section, view);
        look.seen = view.seen;
        look.next = view.seen ?? (sharing ? emptyPages : null);
        look.changed = false;
        if (look.next)
        {
            view.seen = look.next;
        }
        try
        {
            for (let done = 0; done < length;)
            {
                // At once what lies together. A page at a time where
                // some are the process's own copies, not to be read for nothing.
                const count = copies ? pieceAt(view, done, length - done) : length - done;
                if (!copies?.copied?.has(view.address + done - (view.address + done) % PAGE))
                {
                    look.done = done;
                    view.foldRuns(view.address + done, count, gather, null);
                }
                done += count;
            }
            if (look.next && !look.next.size)
            {
                view.seen = emptyPages;
            }
        }
        finally
        {
            finished();
        }
        counts.compared += length;
        if (current)
        {
            view.version = section.version;
        }
    };

    /**
     * Copy only pages changed since this view last agreed.
     *
     * @param {SharedSection} section @param {SharedView} view
     */
    const refresh = (section, view)=>{
        const length = Math.min(section.size - view.offset, view.length);
        const copies = view.cow ? view.region?.copies : null;
        started(section, view);
        try
        {
            for (let done = 0; done < length;)
            {
                const address = view.address + done;
                const count = copies ? pieceAt(view, done, length - done) : length - done;
                if (copies?.copied?.has(address - address % PAGE))
                {
                    done += count;
                    continue;
                }
                // A stale view is refreshed in full, even if the guest edited
                // it outside its turn. Compare before issuing an unchanged write.
                look.done = done;
                look.same = 0;
                // End the borrow before the first guest write.
                view.foldRuns(address, count, compare, null);
                const { same } = look;
                if (same < count)
                {
                    // The rest of the page that differs, and on from there.
                    const at = done + same;
                    const rest = pieceAt(view, at, count - same);
                    const start = (view.offset + at) % PAGE;
                    const page = section.pages.get(Math.floor((view.offset + at) / PAGE));
                    if (page)
                    {
                        view.write(view.address + at, page.subarray(start, start + rest));
                    }
                    else
                    {
                        view.zero(view.address + at, rest);
                    }
                    // Synchronization itself is not a private guest store.
                    copies?.watch?.take(address, same + rest);
                    observe(section, view, done, at + rest);
                    done = at + rest;
                    continue;
                }
                observe(section, view, done, done + count);
                done += count;
            }
        }
        finally
        {
            finished();
        }
        view.version = section.version;
        if (view.seen && !view.seen.size)
        {
            view.seen = emptyPages;
        }
        counts.refreshed++;
    };

    /**
     * With only one mapping, the guest owns all fully covered pages. The
     * next attach, unmap or exit flushes them before anyone can need them.
     * Keep boundary pages containing bytes outside the view.
     *
     * @param {SharedSection} section @param {SharedView} view
     */
    const retainSingle = (section, view)=>{
        if (view.cow)
        {
            // Private bytes cannot be the section's only copy.
            single.add(section);
            return;
        }
        view.seen?.clear();
        view.seen = undefined;
        single.add(section);
        if (section.pages === emptyPages)
        {
            return;
        }
        const end = view.offset + view.length;
        if (view.offset === 0 && end >= section.size)
        {
            section.pages.clear();
        }
        else
        {
            for (const key of section.pages.keys())
            {
                if (key * PAGE >= view.offset && Math.min((key + 1) * PAGE, section.size) <= end)
                {
                    section.pages.delete(key);
                }
            }
        }
        if (!section.pages.size)
        {
            section.pages = emptyPages;
        }
    };

    /** @param {SharedView} part */
    const exclusion = part=>{
        const section = /** @type {SharedSection | undefined} */ (part.section);
        if (!section || section.closed)
        {
            return 'closed';
        }
        if (part.cow)
        {
            return 'cow';
        }
        if (part.peers || part.binding)
        {
            return 'peers';
        }
        if (section.views.size !== 1)
        {
            return 'views';
        }
        if (section.pages.size || part.seen)
        {
            return 'pages';
        }
        return part.length === FRAME && !(part.offset % FRAME) && !(part.address % FRAME)
            && part.offset + FRAME <= section.size ? null : 'partial';
    };

    // Keep every frame attached until all guest accesses and Cellar merges
    // succeed. A failed unmap leaves the original range writable for retry.
    /** @param {SharedView} view */
    const save = view=>{
        const section = /** @type {SharedSection | undefined} */ (view.section);
        if (!section || view.peers || (section.closed && section.views.size === 1))
        {
            return;
        }
        flush(section, view);
        if (section.views.size === 2)
        {
            for (const other of section.views)
            {
                // A current, non-private survivor owns its edits in guest memory.
                if (other !== view && (other.cow || other.version !== section.version))
                {
                    flush(section, other);
                    if (other.version !== section.version)
                    {
                        refresh(section, other);
                    }
                }
            }
        }
    };

    /** @param {SharedView} view */
    const discardSnapshot = view=>{
        const section = /** @type {SharedSection | undefined} */ (view.section);
        if (section?.views.size === 1 && !view.peers)
        {
            retainSingle(section, view);
        }
    };

    /** @param {SharedView} view @param {number} process */
    const includes = (view, process)=>{
        const { peers } = view;
        if (peers)
        {
            for (let k = 0; k < peers.length; k++)
            {
                if (peers[k].process === process)
                {
                    return true;
                }
            }
        }
        return view.process === process;
    };

    // What a turn's edge does with each view, as the walks of a turn call it: a set's own
    // `forEach` makes no iterator, and these no closure of the turn's.
    let turn = 0;
    /** @param {SharedView} view */
    const takeOthers = view=>{
        if (view.peers || view.process !== turn)
        {
            flush(/** @type {SharedSection} */ (view.section), view);
        }
    };
    /** @param {SharedView} view */
    const takeOwn = view=>{
        if (includes(view, turn))
        {
            flush(/** @type {SharedSection} */ (view.section), view);
        }
    };
    /** @param {SharedView} view */
    const bringUp = view=>{
        const section = /** @type {SharedSection} */ (view.section);
        if (view.version !== section.version && includes(view, turn))
        {
            refresh(section, view);
        }
    };
    /** @param {SharedSection} section */
    const begin = section=>{
        section.views.forEach(takeOthers);
        section.views.forEach(bringUp);
    };
    /** @param {SharedSection} section */
    const end = section=>section.views.forEach(takeOwn);

    /** @param {SharedSection} section @param {SharedView} view */
    const join = (section, view)=>{
        if (!view.share || view.cow || view.address % FRAME || view.offset % FRAME
            || view.length % FRAME || view.offset + view.length > section.size)
        {
            return false;
        }
        for (const other of section.views)
        {
            if (!other.share || other.cow || other.offset !== view.offset
                || other.length !== view.length || other.address % FRAME)
            {
                continue;
            }
            const original = other.binding ?? other.share(other.address, other.length);
            if (!original)
            {
                continue;
            }
            other.binding = original;
            let binding;
            try
            {
                binding = view.share(view.address, view.length, original);
            }
            catch (e){
                takeBack(other);
                throw e;
            }
            if (binding)
            {
                survivors.delete(other);
                view.binding = binding;
                view.peers = other.peers ??= [other];
                view.peers.push(view);
                counts.direct++;
                counts.joins++;
                return true;
            }
            takeBack(other);
        }
        return false;
    };

    /**
     * Keep the shared history on one remaining mapping. No memory read is
     * needed when the representative exits before its peers.
     *
     * @param {SharedSection} section @param {SharedView} view
     */
    const unlink = (section, view)=>{
        const peers = view.peers;
        if (!peers)
        {
            return false;
        }
        peers.splice(peers.indexOf(view), 1);
        view.peers = undefined;
        const [next] = peers;
        if (section.views.delete(view))
        {
            next.seen = view.seen;
            next.version = view.version;
            section.views.add(next);
        }
        if (peers.length === 1)
        {
            next.peers = undefined;
            takeBack(next);
        }
        counts.direct--;
        return true;
    };

    /** @param {SharedView} view */
    const remove = view=>{
        const section = /** @type {SharedSection | undefined} */ (view.section);
        if (!section)
        {
            return;
        }
        if (view.peers)
        {
            release(view);
            unlink(section, view);
        }
        else
        {
            if (section.closed && section.views.size === 1)
            {
                section.pages.clear();
            }
            view.seen?.clear();
            section.views.delete(view);
            if (section.views.size < 2)
            {
                active.delete(section);
                if (!section.views.size)
                {
                    single.delete(section);
                }
                for (const other of section.views)
                {
                    retainSingle(section, other);
                }
            }
            if (!section.views.size && !section.pages.size)
            {
                section.frames.delete(Math.floor(view.offset / FRAME));
            }
            release(view);
        }
        view.seen = undefined;
        view.section = undefined;
    };

    // Only one transfer may commit. Save all other parts first, including
    // both short edges. A refused transfer leaves that run intact for save.
    /** @param {SharedView} view @param {number} count */
    const saveMapping = (view, count)=>{
        const parts = view.parts;
        let first = 0;
        let length = 0;
        if (view.take)
        {
            let runLength = 0;
            let eligible = 0;
            for (let i = 0; i < count; i++)
            {
                const reason = exclusion(parts?.[i] ?? view);
                if (reason)
                {
                    excluded[reason]++;
                    runLength = 0;
                    continue;
                }
                eligible++;
                runLength++;
                if (runLength > length)
                {
                    first = i + 1 - runLength;
                    length = runLength;
                }
            }
            excluded.otherRun += eligible - length;
            if (!length)
            {
                counts.noExclusiveFrame++;
            }
        }
        else
        {
            counts.noTransfer++;
            unavailable[view.external ? 'external' : 'missing']++;
        }
        for (let i = 0; i < count; i++)
        {
            if (i < first || i >= first + length)
            {
                save(parts?.[i] ?? view);
            }
        }
        if (length && view.take)
        {
            const start = parts?.[first] ?? view;
            const pages = store.capture(view.take, start.address, length * FRAME, start.offset);
            for (let i = 0; i < length; i++)
            {
                const part = parts?.[first + i] ?? view;
                if (!pages)
                {
                    save(part);
                }
                else if (pages[i].size)
                {
                    const section = /** @type {SharedSection} */ (part.section);
                    section.pages = pages[i];
                    section.version++;
                    counts.flushed++;
                }
            }
        }
    };

    /** @param {SharedView} view */
    const detach = view=>{
        const parts = view.parts;
        const count = parts?.length ?? 1;
        try
        {
            saveMapping(view, count);
        }
        catch (e){
            for (let i = 0; i < count; i++)
            {
                discardSnapshot(parts?.[i] ?? view);
            }
            throw e;
        }
        for (let i = 0; i < count; i++)
        {
            remove(parts?.[i] ?? view);
        }
        view.parts = undefined;
    };

    /** @param {SharedSection} section @param {number} process */
    const ownedBy = (section, process)=>{
        for (const view of section.views)
        {
            if (view.process !== process)
            {
                return false;
            }
            if (view.peers)
            {
                for (const peer of view.peers)
                {
                    if (peer.process !== process)
                    {
                        return false;
                    }
                }
            }
        }
        return true;
    };

    /** @param {Set<SharedSection>} list @param {number} process */
    const forgetIn = (list, process)=>{
        for (const section of list)
        {
            // With no remaining handle or outside reader the bytes die here.
            const drop = section.closed && ownedBy(section, process) ? remove : detach;
            for (const view of section.views)
            {
                if (view.peers)
                {
                    // A copy: one dropped leaves the group.
                    for (const peer of [...view.peers])
                    {
                        if (peer.process === process)
                        {
                            drop(peer);
                        }
                    }
                }
                else if (view.process === process)
                {
                    drop(view);
                }
            }
        }
    };

    // Key by section frame, not by a view's length. A short tail never
    // prevents its complete neighbours from aliasing. Offsets stay absolute.
    /** @param {Map<number, SharedSection>} frames @param {number} size
     * @param {SharedView} view */
    const prepare = (frames, size, view)=>{
        const key = Math.floor(view.offset / FRAME);
        let section = frames.get(key);
        if (!section)
        {
            section = { size, frames, closed: false, pages: emptyPages, version: 0,
                views: new Set() };
            frames.set(key, section);
        }
        view.section = section;
        view.version = undefined;
        if (join(section, view))
        {
            return;
        }
        for (const other of section.views)
        {
            flush(section, other, true);
        }
        view.seen = section.views.size ? emptyPages : undefined;
        // A section nobody has written into yet is the zeroes the view
        // already has.
        if (section.version > 0)
        {
            refresh(section, view);
        }
        else
        {
            view.version = 0;
        }
    };

    // Do not discard a stored frame until the entire mapping has succeeded.
    /** @param {SharedView} view */
    const publish = view=>{
        const section = /** @type {SharedSection} */ (view.section);
        section.closed = false;
        if (view.peers)
        {
            return;
        }
        section.views.add(view);
        if (section.views.size > 1)
        {
            single.delete(section);
            active.add(section);
        }
        else
        {
            retainSingle(section, view);
        }
    };

    // Never flush an unpublished view. Its bytes may only be partly filled.
    /** @param {SharedView} view */
    const cancel = view=>{
        const section = /** @type {SharedSection | undefined} */ (view.section);
        if (!section)
        {
            return;
        }
        if (view.peers)
        {
            release(view);
            unlink(section, view);
        }
        else
        {
            view.seen?.clear();
            if (section.views.size === 1)
            {
                for (const other of section.views)
                {
                    retainSingle(section, other);
                }
            }
            else if (!section.views.size && !section.pages.size)
            {
                section.frames.delete(Math.floor(view.offset / FRAME));
            }
        }
        view.seen = undefined;
        view.section = undefined;
        view.version = undefined;
    };

    // Finish all reads and page allocations before breaking a physical alias.
    /** @param {SharedView} view */
    const stageCopy = view=>{
        const section = /** @type {SharedSection | undefined} */ (view.section);
        if (!section)
        {
            return;
        }
        takeBack(view);
        if (!view.peers)
        {
            flush(section, view, true);
            return;
        }
        let representative;
        for (const other of section.views)
        {
            flush(section, other, true);
            if (other.peers === view.peers)
            {
                representative = other;
            }
        }
        if (representative && representative.version !== section.version)
        {
            refresh(section, representative);
        }
    };

    /** @param {SharedView} view @param {boolean} ready */
    const finishCopy = (view, ready)=>{
        const section = /** @type {SharedSection | undefined} */ (view.section);
        if (!section)
        {
            return;
        }
        if (!ready)
        {
            if (section.views.size === 1)
            {
                for (const owner of section.views)
                {
                    retainSingle(section, owner);
                }
            }
            return;
        }
        if (view.binding)
        {
            release(view);
            if (unlink(section, view))
            {
                // Cellar separated exactly the frame the representative saw.
                // Borrow its history without a second guest read or byte copy.
                view.seen = section.pages.size ? store.index() : emptyPages;
                for (const key of section.pages.keys())
                {
                    view.seen.observe(key, section.pages);
                }
                view.version = section.version;
                section.views.add(view);
                single.delete(section);
                active.add(section);
            }
        }
        view.cow = true;
    };

    return {
        /** The views of files, which agree with their file at the same edges. */
        files,

        /** @param {object} mapping @param {number} size @param {SharedView} view */
        attach(mapping, size, view){
            let frames = sections.get(mapping);
            if (!frames)
            {
                frames = new Map();
                sections.set(mapping, frames);
            }
            if (view.offset % FRAME + view.length <= FRAME)
            {
                try
                {
                    prepare(frames, size, view);
                }
                catch (e){
                    cancel(view);
                    throw e;
                }
                publish(view);
                return;
            }
            const parts = view.parts = /** @type {SharedView[]} */ ([]);
            try
            {
                for (let done = 0; done < view.length;)
                {
                    const offset = view.offset + done;
                    const length = Math.min(FRAME - offset % FRAME, view.length - done);
                    const part = { ...view, parts: undefined, address: view.address + done,
                        offset, length };
                    parts.push(part);
                    prepare(frames, size, part);
                    done += length;
                }
            }
            catch (e){
                for (const part of parts)
                {
                    cancel(part);
                }
                view.parts = undefined;
                throw e;
            }
            for (const part of parts)
            {
                publish(part);
            }
        },

        /** @param {SharedView} view @param {number} [from] @param {number} [to] */
        prepareCopy(view, from = view.address, to = view.address + view.length){
            const parts = view.parts;
            const count = parts?.length ?? 1;
            let ready = false;
            let first;
            /** @type {Binding[] | undefined} */
            let batch;
            try
            {
                for (let i = 0; i < count; i++)
                {
                    const part = parts?.[i] ?? view;
                    if (part.address >= to || part.address + part.length <= from)
                    {
                        continue;
                    }
                    stageCopy(part);
                    if (part.binding)
                    {
                        if (first)
                        {
                            (batch ??= [first]).push(part.binding);
                        }
                        else
                        {
                            first = part.binding;
                        }
                    }
                }
                ready = !first || (batch ? first.makePrivateTogether?.(batch) === true
                    : first.makePrivate());
                return ready;
            }
            catch (e){
                if (e instanceof RoomRefused)
                {
                    return false;
                }
                throw e;
            }
            finally
            {
                for (let i = 0; i < count; i++)
                {
                    const part = parts?.[i] ?? view;
                    if (part.address < to && part.address + part.length > from)
                    {
                        finishCopy(part, ready);
                    }
                }
            }
        },

        detach,

        /** Last handle closed. Existing views remain valid. @param {object} mapping */
        close(mapping){
            const frames = sections.get(mapping);
            if (!frames)
            {
                return;
            }
            for (const [key, section] of frames)
            {
                section.closed = true;
                if (!section.views.size)
                {
                    section.pages.clear();
                    frames.delete(key);
                }
            }
        },

        /** A process's turn begins. @param {number} process */
        enter(process){
            files.agree(process, false);
            turn = process;
            active.forEach(begin);
        },

        /** A process's turn ends. @param {number} process */
        leave(process){
            files.agree(process, true);
            drain();
            turn = process;
            active.forEach(end);
        },

        /**
         * A process ended: its views go, after its last turn has flushed them
         * -- its memory is let go or reused, and read later it would be taken
         * for writes.
         *
         * @param {number} process
         */
        forget(process){
            files.forget(process);
            forgetIn(single, process);
            forgetIn(active, process);
            drain();
        },

        /** How much agreeing there was, for the diagnostics. */
        diagnostics(){
            const { storedBytes, reservedBytes, ...capture } = store.figures();
            return { sections: active.size, retiring: retiring.size,
                pending: survivors.size, capture,
                unavailable: { ...unavailable }, excluded: { ...excluded },
                storedBytes, reservedBytes, ...counts };
        },
    };
}
