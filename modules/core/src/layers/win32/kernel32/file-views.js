/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Views of files that agree with their file, the one copy Windows keeps of its pages. A
 * view's written pages go to it as they are flushed, unmapped or read by a handle, and at
 * the edges of a turn where another view of the file stands; what is written to it goes
 * into every view (`roadmap/decisions.md` A303). Promised to the processes of one engine
 * thread, from the next turn on. Not promised: agreement within a turn, nor of processes in
 * workers of their own before one flushes, unmaps or maps anew (`roadmap/file-frames.md`).
 */

import { copyOnWrite, writtenCopy } from './view-rights.js';
import { guestPut, roomAgain, viewsOver } from './vfs.js';

const PAGE = 4096;
/** The most of a view compared with its file at once. */
const PIECE = 65536;

/**
 * The watch over a view whose writes reach the file: null where the engine cannot say
 * which pages were written, and undefined where none do.
 *
 * @typedef {{ take: (address: number, length: number) => number[] } | null | undefined} Writes
 */

/**
 * `node` is the file, open until `release`; `length` what of it the file backs from
 * `offset`; `process` whose turns the view agrees at; `letGo` ends what its frames are
 * filled from.
 *
 * @typedef {{ node: any, offset: number, length: number, address: number, process: number,
 *     guest: import('../common/guest.js').Guest, region: import('./heap.js').ViewRegion,
 *     whenHere: <T>(action: (files: FilesHere) => T) => T | Promise<T>, writes?: Writes,
 *     release: () => void, letGo?: () => void, lost: (detail: string) => void }} FileView
 */

/** @typedef {import('./vfs.js').FilesHere} FilesHere */
/** @typedef {ReturnType<typeof createFileViews>} FileViews */

/** The views of files of a run's processes on this thread. */
export function createFileViews(){
    /** @type {Map<FileView, Set<number>>} The pages of each written and not in its file yet. */
    const views = new Map();
    /**
     * Those whose writes reach a file another view shows too: the only ones a turn looks at.
     * Kept as views come and go, never changed in place where one goes.
     *
     * @type {FileView[]}
     */
    let shared = [];
    /** Whether the volume is being given a view's bytes: `store` shows them itself. */
    let storing = false;

    /** @param {any} one @param {any} other */
    const sameFile = (one, other)=>one === other
        || (one.tree !== undefined && one.tree === other.tree && one.key === other.key);

    /** Whether another view shows the file a view does. @param {FileView} view */
    const crowded = view=>{
        for (const other of views.keys())
        {
            if (other !== view && sameFile(other.node, view.node))
            {
                return true;
            }
        }
        return false;
    };

    /** @param {FileView} view  one another shows the file of */
    const share = view=>{
        if (view.writes !== undefined && !shared.includes(view))
        {
            shared.push(view);
        }
    };

    /** @param {FileView} view */
    const drop = view=>{
        views.delete(view);
        shared = shared.filter(one=>one !== view && crowded(one));
    };

    /**
     * Marks the pages of a view written since the last look as the process's own copies
     * where they were copy-on-write, so nothing of the file's goes over them.
     *
     * @param {FileView} view @param {number} from @param {number} to
     */
    const settleCopies = (view, from, to)=>{
        const { copies, pages, protect = 0 } = view.region;
        if (!copies?.watch)
        {
            return;
        }
        for (const number of copies.watch.take(from, to - from))
        {
            const at = number * PAGE;
            const now = pages?.get(at) ?? protect;
            if (copyOnWrite(now))
            {
                (copies.copied ??= new Set()).add(at);
                pages?.set(at, writtenCopy(now));
            }
        }
    };

    /**
     * Shows [offset, end) of a file, written by now, in its views but `source`, which had
     * it, past the pages of one that are its process's own copies. Each reads it by its own
     * process's node: another's names nothing there.
     *
     * @param {any} node @param {number} offset @param {number} end
     * @param {FileView | null} [source]
     */
    const show = (node, offset, end, source = null)=>{
        for (const view of views.keys())
        {
            // Where the file's first byte would lie in this view's addresses.
            const base = view.address - view.offset;
            const from = base + Math.max(offset, view.offset);
            const to = base + Math.min(end, view.offset + view.length);
            if (view === source || from >= to || !sameFile(view.node, node))
            {
                continue;
            }
            settleCopies(view, from, to);
            const { copies } = view.region;
            const own = (/** @type {number} */ at)=>copies?.copied?.has(at - at % PAGE);
            for (let at = from, next; at < to; at = next)
            {
                next = at;
                while (next < to && !own(next))
                {
                    next = Math.min(to, next - next % PAGE + PAGE);
                }
                if (next > at)
                {
                    const [start, length] = [at, next - at];
                    view.whenHere(files=>files.readInto(view.node, start - base, length,
                        guestPut(view.guest, start)));
                }
                else
                {
                    next = at - at % PAGE + PAGE;
                }
            }
            // Showing the file is no write of the program's to its copy.
            copies?.watch?.take(from, to - from);
        }
    };

    /**
     * One piece of a view to its file: what differs of it, as the rest may be another's,
     * and that to the file's other views. False where the volume took less.
     *
     * @param {FileView} view @param {FilesHere} files @param {number} from @param {number} count
     */
    const store = (view, files, from, count)=>{
        const at = view.offset + from - view.address;
        /** @type {[number, number][]} */
        const runs = [];
        /** @param {number} first @param {number} end */
        const differs = (first, end)=>{
            const last = runs.at(-1);
            if (last?.[1] === first)
            {
                last[1] = end;
            }
            else
            {
                runs.push([first, end]);
            }
        };
        const there = files.readInto(view.node, at, count, (filed, to)=>{
            view.guest.foldBytes(from + to, filed.length, (seed, offset, viewed)=>{
                for (let k = 0; k < viewed.length; k++)
                {
                    if (viewed[k] !== filed[offset + k])
                    {
                        differs(to + offset + k, to + offset + k + 1);
                    }
                }
                return seed;
            }, null);
        });
        if (there < count)
        {
            differs(there, count);
        }
        if (runs.length === 0)
        {
            return true;
        }
        const [first] = runs[0];
        const [, end] = runs[runs.length - 1];
        storing = true;
        try
        {
            // The bytes between the runs are the file's own.
            if (!view.guest.foldBytes(from + first, end - first, (whole, offset, viewed)=>whole
                && files.write(view.node, at + first + offset, viewed) === viewed.length, true))
            {
                return false;
            }
        }
        finally
        {
            storing = false;
        }
        if (crowded(view))
        {
            for (const [low, high] of runs)
            {
                show(view.node, at + low, at + high, view);
            }
        }
        return true;
    };

    /**
     * The written pages of [from, to) of a view to its file: false where the volume has no
     * room for them, and they are kept for another try; a promise where the file's blocks
     * have to come first.
     *
     * @param {FileView} view @param {number} [from] @param {number} [to]
     * @returns {boolean | Promise<boolean>}
     */
    const flush = (view, from = view.address, to = view.address + view.length)=>{
        const dirty = views.get(view);
        const end = Math.min(to, view.address + view.length);
        if (view.writes === undefined || !dirty || end <= from)
        {
            return true;
        }
        settleCopies(view, from, end);
        if (view.writes === null)
        {
            for (let page = Math.floor(from / PAGE); page * PAGE < end; page++)
            {
                dirty.add(page);
            }
        }
        else
        {
            const written = view.writes.take(from, end - from);
            for (let k = 0; k < written.length; k++)
            {
                dirty.add(written[k]);
            }
        }
        return dirty.size === 0 || put(view, dirty, from, end);
    };

    /**
     * The pages `dirty` of a view, written since its file had them, to it (`flush`).
     *
     * @param {FileView} view @param {Set<number>} dirty @param {number} from @param {number} end
     * @returns {boolean | Promise<boolean>}
     */
    const put = (view, dirty, from, end)=>{
        const pages = [...dirty].filter(page=>(page + 1) * PAGE > from && page * PAGE < end)
            .sort((a, b)=>a - b);
        const copied = view.region.copies?.copied;
        let next = 0;
        return pages.length === 0 || view.whenHere(files=>{
            // Goes on from the piece that missed a block, once it is here.
            while (next < pages.length)
            {
                const first = pages[next];
                if (copied?.has(first * PAGE))
                {
                    dirty.delete(first);
                    next++;
                    continue;
                }
                let count = 1;
                while (count < PIECE / PAGE && pages[next + count] === first + count
                    && !copied?.has((first + count) * PAGE))
                {
                    count++;
                }
                const start = Math.max(first * PAGE, from);
                const stop = Math.min((first + count) * PAGE, end);
                // Its frames let go of between two tries: room is made of them.
                for (let asked = 1; !store(view, files, start, stop - start); asked++)
                {
                    if (!roomAgain(files, view.node, asked))
                    {
                        return false;
                    }
                }
                for (let page = first; page < first + count; page++)
                {
                    // One the range cuts has more to write.
                    if (page * PAGE >= start && (page + 1) * PAGE <= stop
                        || from === view.address && end === view.address + view.length)
                    {
                        dirty.delete(page);
                    }
                }
                next += count;
            }
            return true;
        });
    };

    /** @param {FileView} view @param {any} e */
    const failed = (view, e)=>{
        view.lost(`${view.length} bytes at ${view.offset} not written back: `
            + `${e?.message ?? e}`);
    };

    /** @param {FileView} view @param {boolean} done */
    const told = (view, done)=>{
        if (!done)
        {
            failed(view, 'no room on the volume');
        }
    };

    /** The end of a flush that waits. @param {FileView} view @param {Promise<boolean>} answer */
    const later = (view, answer)=>answer.then(done=>told(view, done), e=>failed(view, e));

    /** A flush nobody can be told of: a failure is a loss. @param {FileView} view
     * @param {number} [from] @param {number} [to] */
    const flushed = (view, from, to)=>{
        try
        {
            const answer = flush(view, from, to);
            return typeof answer === 'boolean' ? told(view, answer) : later(view, answer);
        }
        catch (e){
            return failed(view, e);
        }
    };

    /**
     * What views wrote and the file has not, written to it: `among` them all, a promise
     * where one waits for blocks, null where none does.
     *
     * @param {(view: FileView) => boolean} among
     * @param {(view: FileView) => [number, number]} range
     * @returns {Promise<void> | null}
     */
    const settle = (among, range)=>{
        /** @type {Promise<any>[]} */
        const waits = [];
        for (const view of views.keys())
        {
            const wait = view.writes !== undefined && among(view)
                ? flushed(view, ...range(view)) : undefined;
            if (wait)
            {
                waits.push(wait);
            }
        }
        return waits.length === 0 ? null : Promise.all(waits).then(()=>{});
    };

    /** `settle` of the views over [offset, offset + length) of a file, there being views at all.
     * @param {any} node @param {number} offset @param {number} length */
    const settleRange = (node, offset, length)=>settle(view=>sameFile(view.node, node)
        && offset < view.offset + view.length && offset + length > view.offset, view=>[
        view.address + Math.max(0, offset - view.offset),
        view.address + Math.min(view.length, offset + length - view.offset)]);

    /** What `writable` asks after, kept for the next. */
    const asked = { node: /** @type {any} */ (null), writable: false };
    /** @param {any} _with @param {FileView} view */
    const askWritable = (_with, view)=>{
        asked.writable ||= view.writes !== undefined && sameFile(view.node, asked.node);
    };

    return {
        /** @param {FileView} view */
        attach(view){
            for (const other of views.keys())
            {
                if (sameFile(other.node, view.node))
                {
                    share(other);
                    share(view);
                }
            }
            views.set(view, new Set());
            if (view.node.tree)
            {
                viewsOver.set(view.node.tree, this);
            }
        },

        /** A view gone, its writes flushed before. @param {FileView} view */
        detach(view){
            drop(view);
            view.release();
        },

        flush,

        /**
         * Before a handle reads [offset, offset + length) of a file: what its views wrote
         * there is in it. A promise where that waits for blocks.
         *
         * @param {any} node @param {number} offset @param {number} length
         */
        settle: (node, offset, length)=>(views.size === 0 ? null
            : settleRange(node, offset, length)),

        /** Whether a view of a file is there whose writes reach it. @param {any} node */
        writable(node){
            asked.node = node;
            asked.writable = false;
            views.size > 0 && views.forEach(askWritable);
            asked.node = null;
            return asked.writable;
        },

        /**
         * After a handle wrote [offset, end) of a file: its views show it.
         *
         * @param {any} node @param {number} offset @param {number} end
         */
        wrote(node, offset, end){
            if (!storing)
            {
                show(node, offset, end);
            }
        },

        /**
         * A turn's edge: what views of one file wrote is in all of them, the process's own
         * as its turn ends, the others' as it begins.
         *
         * @param {number} process @param {boolean} own
         */
        agree(process, own){
            const among = shared;
            for (let k = 0; k < among.length; k++)
            {
                if ((among[k].process === process) === own)
                {
                    void flushed(among[k]);
                }
            }
        },

        /** A process ended: its views' writes to their files, as Windows writes them.
         * @param {number} process */
        forget(process){
            for (const view of [...views.keys()].filter(one=>one.process === process))
            {
                const writing = view.writes === undefined ? undefined : flushed(view);
                drop(view);
                const gone = ()=>{
                    view.release();
                    view.letGo?.();
                };
                void (writing ? writing.finally(gone) : gone());
            }
        },
    };
}
