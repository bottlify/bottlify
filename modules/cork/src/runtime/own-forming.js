/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * own-forming - regions formed on the thread that runs the program, by the forming in JavaScript:
 * where no translator can, and what is asked of a region's instructions. A runtime whose thread
 * loads none of it (`index-rust.js`) has a translator form each (`first-asked.js`).
 */

import { FRAME_SEAM, frameBits } from '@bottlify/cellar';
import { decode } from '../decode/decoder.js';
import { hashRegion, formRegion, formShared, instructionCount, recorded, releaseBlocks,
    withRecords } from '../region.js';
import { formedWith } from '../region-told.js';
import { stopKinds } from './block-profile.js';
import { copiesOf } from './copies.js';
import { keyOf } from './entries.js';
import { formAgain, formFirst } from './first-form.js';
import { frameTableOf } from './layout.js';
import { observedBytes } from './live-bytes.js';
import { NO_FACTS } from './region-facts.js';
import { seamStop } from './seam.js';
import { ownSpan } from './translated-once.js';

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createOwnForming(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { entries, formHere, layout, memory, profiling, read, settings, view
    } = /** @type {import('./state.js').Base} */ (state);
    const { counts, formableFrom, stubPage } = rt;
    /** The runs a batch's bytes are observed in. @type {Int16Array[]} */
    const batchRuns = [];
    /** Those of a region formed alone, which may be while a batch is. @type {Int16Array[]} */
    const loneRuns = [];
    /** What the regions of one batch are formed over: the bytes as first read, and what forming
     * found in them. @param {Int16Array[]} [runs] */
    const formTogether = (runs = batchRuns)=>({ bytes: observedBytes(read, runs),
        shared: formShared() });
    /**
     * The one way a region is formed on this thread, as a record, job or shape says it was:
     * over bytes read once, as another executor may write them meanwhile.
     * @param {number} eip @param {Parameters<typeof formedWith>[0]} told
     * @param {ReturnType<typeof formTogether>} [together]  with the batch's others
     * @param {(reg: number) => number | null} [baseOf]  where told no bases, the registers'
     * @returns {import('../region.js').Region}
     */
    const formAt = (eip, told, together = formTogether(loneRuns), baseOf = undefined)=>{
        const formable = formableFrom(eip);
        // What forming finds shared between the regions of a call is found under their
        // own pages: a region entered on a page of stubs may form on less than the others.
        const sharing = stubPage(eip >>> 12) ? undefined : together.shared;
        return formRegion(together.bytes.stable, eip, { ...formHere, translatable: formable,
            shared: sharing, ...baseOf === undefined ? {} : { baseOf }, ...formedWith(told) });
    };
    /**
     * A long-mode register's value as the guest holds it now, below 4 GiB, else null: the
     * base of a switch's table set before the loop the region is entered in, which the
     * region does not see (an interpreter's dispatch); a guess the dispatch checks, its case
     * taken only where the jump goes there. Asked only of a region formed for the first time
     * here, where its code runs; its record keeps what it found (`Region.bases`).
     * @param {number} reg
     */
    const registerBase = reg=>{
        const at = layout.regs + reg * 8;
        return view().getUint32(at + 4, true) === 0 ? view().getUint32(at, true) : null;
    };
    const liveBase = formHere.mode?.bits === 64 ? registerBase : undefined;
    /** A profiling run's regions formed with stops of code that never ran: the span of
     * their own function (`ownSpan`), and those stops (`formedPast` in forming.js), what lies
     * past each and which lie in the function's span before it was stopped (`stopRows`).
     * @type {{ entry: number, from: number, to: number, stops: Map<number, string>,
     *     own: Set<number> }[]} */
    const unrunHulls = [];
    /** A profiling run's block starts past those stops, as forming at each reaches them
     * before the region that stopped (`formedPast`). @type {Set<number>} */
    const pastStops = new Set();
    /**
     * A region formed for the first time: stopped where other regions hold its code, unless
     * `translateOnce` is off, and where its code never ran (`first-form.js`).
     *
     * @param {number} eip @param {number} entryTop
     * @param {ReturnType<typeof formTogether>} [together]
     * @returns {import('../region.js').Region}
     */
    const formNew = (eip, entryTop, together)=>{
        /** @type {ReturnType<typeof stopKinds> | null} */
        let stoppedAt = null;
        let whole = [0, 0];
        const seam = rt.seamStops.get(keyOf(eip, entryTop));
        const { region: stopped, unrun, held } = rt.stoppedBy(eip, known=>formFirst({
            known,
            form: (told, first)=>formAt(eip, told, together, first ? liveBase : undefined),
            seen: rt.seen,
            running: settings.translateOnce === false ? null
                : { holderAt: entries.holderAt, holds: rt.facts.holds,
                    switchOnce: settings.switchOnce === true },
            note(region, stops){
                counts.formedBlocks += region.blocks.length;
                for (const block of region.blocks)
                {
                    if (block.start !== eip
                        && entries.holderAt(block.start, entryTop) !== NO_FACTS)
                    {
                        counts.formedHeld++;
                    }
                }
                if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && profiling && stops.length > 0)
                {
                    // What lies past them is seen in the region formed without them alone.
                    const everything = formAt(eip, { stops: seam === undefined ? [] : [seam] },
                        together, liveBase);
                    stoppedAt = stopKinds(everything, stops);
                    whole = ownSpan(everything);
                }
            },
        }, entryTop, seam));
        counts.onceStops += held.length;
        counts.unrunStops += unrun.length;
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && stoppedAt !== null)
        {
            const [from, to] = ownSpan(stopped);
            unrunHulls.push({ entry: eip, from, to, stops: stoppedAt,
                own: new Set(unrun.filter(at=>at >= whole[0] && at < whole[1])) });
            // The code each stop leads to before it comes back into the region: what a
            // region formed there would hold.
            for (const stop of unrun)
            {
                for (const at of formAt(stop, { stops: stopped.entries }).entries)
                {
                    if (at !== stop)
                    {
                        pastStops.add(at);
                    }
                }
            }
        }
        return stopped;
    };
    /**
     * A running region formed again for the callees its calls were seen to go to.
     * @param {number} entry @param {import('./first-form.js').Again} again
     */
    const anew = (entry, again)=>formAgain(told=>formAt(entry, told), again);
    /** Whether nothing is to be translated at an address. @param {number} entry */
    const nothingAt = entry=>{
        const region = formAt(entry, {});
        const own = region.blocks.find(block=>block.start === entry);
        const nothing = own === undefined || instructionCount(own) === 0;
        releaseBlocks(region);
        return nothing;
    };
    /** The registers and the frames as they are, for `seamStop`. */
    const atSeams = ()=>{
        const long = layout.bits === 64;
        const table = frameTableOf(memory, layout);
        return { word: /** @type {4 | 8} */ (long ? 8 : 4),
            reg: (/** @type {number} */ index)=>(long
                ? Number(view().getBigInt64(layout.regs + index * 8, true))
                : view().getUint32(layout.regs + index * 4, true)),
            seam: (/** @type {number} */ frame)=>frame >= 0 && frame < table.length
                && (frameBits(table, frame) & FRAME_SEAM) !== 0 };
    };
    /**
     * Where a region that runs is to stop for a seam its entry's window spans (`seamStop`), or -1.
     * @param {import('./state.js').RegionRecord} record
     */
    const seamOf = record=>{
        const region = formAt(record.entry, record);
        // Its entry block's records, decoded again: formed here, the region has none.
        const block = recorded(region).blocks.find(one=>one.start === record.entry);
        return !block || region.hash !== record.hash ? -1 : seamStop(block, atSeams());
    };
    return { formAt, formNew, formTogether, unrunHulls, pastStops, anew, nothingAt, seamOf,
        copiesOf, decode, hashRegion, instructionCount, releaseBlocks, withRecords,
        /** A running region as it would be formed now, by `read`.
         * @param {import('./state.js').RegionRecord} record @param {boolean} [records] */
        formedNow: (record, records = false)=>formRegion(read, record.entry, { ...formHere,
            ...records ? { records } : {}, translatable: formableFrom(record.entry),
            ...formedWith(record) }) };
}
