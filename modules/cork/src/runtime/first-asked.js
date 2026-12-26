/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-asked - regions the engine's thread has a translator form (`first-batch.js`): what it
 * tells of them and of the runtime, and what it takes the answer for. A region comes back as
 * a stored one does, its summary standing for it, and only of the bytes that are there then.
 */

import { bufferNow } from './buffer-now.js';
import { eachKey } from './first-batch.js';
import { FirstReader, beginJobs, endJobs, putJob } from './first-rows.js';
import { keyOf } from './entries.js';
import { heldTables, sameTables } from './held-reader.js';
import { moveRow, rowMessage, rowOk } from './batch-rows.js';
import { relinkPages } from './emit-jobs.js';
import { createClaims, ticketOf } from './claims.js';
import { PAGE_WORDS, createPagedWords } from './paged-words.js';
import { AGAIN_MS } from './table-room.js';
import { usedAgain } from './used-again.js';

/** Of one not formed yet. @type {ReadonlySet<number>} */
const NO_PAGES = new Set();

/** How many addresses are kept that a translator found nothing at. */
const NOTHING_CAP = 1 << 12;
/** One asked for with all it will be told of, written over as it is asked, formed and published:
 * a field put past those an object is made with has it made longer, some at a time. */
class FirstCandidate {
    constructor(){
        /** What is known of it until it is formed. */
        this.asked = { entry: 0, entries: [0], pages: NO_PAGES };
        /** Its region once formed, written over by the next one's. @type {any} */
        this.stands = null;
        this.clear();
    }

    /** As it is before anything is known, naming nothing. */
    clear(){
        this.first = true;
        this.entryTop = 0;
        /** @type {any} */
        this.cached = null;
        this.waited = true;
        this.stamp = 0;
        /** @type {any} */
        this.region = this.asked;
        this.stands?.clear();
        /** @type {(number | null)[] | undefined} */
        this.registers = undefined;
        this.wide = this.narrow = this.floats = false;
        this.frameFallback = 0;
        this.ownWindows = this.loose = this.wrapped = this.flat = this.checked = false;
        /** Of one that runs and is formed again (`formedAnew`). @type {any} */
        this.again = undefined;
        /** @type {any} */
        this.replaces = undefined;
        /** @type {any} */
        this.targets = undefined;
        /** @type {boolean | undefined} */
        this.copies = undefined;
        /** @type {boolean | undefined} */
        this.copying = undefined;
        /** @type {number[] | undefined} */
        this.sites = undefined;
        /** @type {number | undefined} */
        this.quiet = undefined;
        /** @type {string | undefined} */
        this.moduleKey = undefined;
    }
}

/** @param {any} state */
export function createFirstAsked(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { codeShared, emitLayout, entries, facts, layout, leaveOut, memory,
        profiling, ramOf, settings, view
    } = /** @type {import('./state.js').Base} */ (state);
    const { barrenAdd, counts, dropped, freeTranslator, candidates,
        precisionInto, precisionNow, refused, seamStops, stackPages, stampOf } = rt;
    const registers = layout.bits === 64 ? 16 : 0;
    const claimed = createPagedWords(settings.run);
    /** @type {ReturnType<typeof createClaims> | null} */
    let claims = null;
    let astray = false;
    /** Where a translator found nothing, once. @type {Set<number>} */
    const foundNothing = new Set();
    /** How the job being put is compiled. */
    const asOf = {};
    /** The batches asked of translators so far. */
    let asked = 0;
    /** Where the translators' claims lie, from the first batch asked of one; null where the
     * run has no page for them, and one asked for twice may be made twice. */
    const claimsPlace = ()=>{
        claimed.reach(PAGE_WORDS);
        const [{ buffer, byteOffset: at, length }] = claimed.pages;
        if (buffer instanceof ArrayBuffer)
        {
            return null;
        }
        claims ??= createClaims(new Int32Array(buffer, at, length));
        /** @type {number[]} */
        const before = [];
        for (let k = 0; k < rt.translators.length; k++)
        {
            const { pending } = rt.translators[k];
            const ticket = pending?.first?.request.around.claimed?.ticket;
            ticket !== undefined && before.push(ticket);
        }
        return { buffer, at, length, ticket: ticketOf(asked++), before };
    };

    /** The tables' places as last told, and whether a translator sees every page of them: they
     * only grow, a page at a time, and each batch asks twice.
     * @type {import('./held-reader.js').HeldTables | null} */
    let held = null;
    let allSeen = false;
    let homeTried = -Infinity;
    /** @param {import('./held-reader.js').HeldTables} tables */
    const seesAll = ({ keys, rows, facts: words })=>!keys.includes(-1) && !rows.includes(-1)
        && !words.includes(-1);
    /** Where the tables a translator reads lie; null where some are this thread's alone. */
    const tables = ()=>{
        const { run } = settings;
        if (!run)
        {
            return null;
        }
        const { buffer } = run.memory;
        if (held !== null)
        {
            // Grown, the memory has another: a page of a table lies where it did.
            held.buffer = buffer;
        }
        if (held === null || !sameTables(held, entries, facts))
        {
            held = heldTables(entries, facts, buffer);
            allSeen = seesAll(held);
        }
        if (!allSeen && homeTried <= performance.now() - AGAIN_MS)
        {
            // A page the run had no room for once is this thread's alone, and where it forms
            // nothing itself that is the end of its translating.
            homeTried = performance.now();
            if (entries.tablesHome() && facts.wordsHome())
            {
                held = heldTables(entries, facts, buffer);
                allSeen = seesAll(held);
            }
            else
            {
                rt.lookWithRoom();
            }
        }
        return allSeen ? held : null;
    };
    /**
     * Whether what no store holds is formed on the translator free now: one that reads this
     * run's memory. A run that profiles or bounds its forming forms here, where it is watched.
     */
    const asksFirst = ()=>settings.formsApart !== false && !profiling && leaveOut.size === 0
        && !settings.interpretRange && freeTranslator()?.words !== undefined
        && typeof SharedArrayBuffer === 'function' && ramOf.buffer instanceof SharedArrayBuffer
        && (rt.seen === null || rt.seenPlace !== null)
        && (settings.translateOnce === false || tables() !== null);

    /** The registers as the program has them, by number: a switch's table may be named by one
     * (`Region.bases`). */
    const registersNow = ()=>Array.from({ length: registers }, (_, reg)=>{
        const at = layout.regs + reg * 8;
        return view().getUint32(at + 4, true) === 0 ? view().getUint32(at, true) : null;
    });

    /** Says of one how a region made at an address now is compiled, the x87 parts for one that
     * has some. @param {any} one @param {number} eip @param {number} entryTop */
    const compileAsNow = (one, eip, entryTop)=>{
        precisionNow(eip, entryTop, one);
        one.loose = rt.loose;
        one.wrapped = !rt.readsChecked;
        one.flat = !rt.mapped;
        one.checked = !settings.x87Shapes || rt.checkedKeys.has(keyOf(eip, entryTop));
        return one;
    };

    /** A candidate as the batch carries it until it is formed; one that runs and is formed
     * again carries what for (`again`).
     * @param {number} eip @param {number} entryTop */
    const firstOf = (eip, entryTop)=>{
        const one = candidatesUsed.take();
        one.asked.entry = one.asked.entries[0] = eip;
        one.entryTop = entryTop;
        one.registers = registers === 0 ? undefined : registersNow();
        return one;
    };
    const candidatesUsed = usedAgain(()=>new FirstCandidate(), one=>one.clear(),
        one=>(one.stands === null ? [one, one.asked] : [one, one.asked, one.stands]));
    /** A region published names what it was asked by no more. @param {any} one */
    const firstDone = one=>{
        one instanceof FirstCandidate && candidatesUsed.give(one);
    };

    /** @param {any[]} metas  as `firstOf` made them @returns {import('./state.js').FirstAsk} */
    const askOf = metas=>{
        /** @type {number[]} */
        const stubs = [];
        for (const page of dropped.keys())
        {
            if (rt.stubPage(page))
            {
                stubs.push(page);
            }
        }
        const fresh = compileAsNow({}, -1, 0);
        beginJobs();
        for (let i = 0; i < metas.length; i++)
        {
            const one = metas[i];
            const { entry } = one.region;
            compileAsNow(one, entry, one.entryTop);
            if (one.again !== undefined)
            {
                one.checked ||= one.replaces.checked === true;
            }
            putJob(entry, one.entryTop, one.checked, precisionInto(one, asOf), one,
                seamStops.get(keyOf(entry, one.entryTop)));
        }
        return { fresh, request: {
            jobs: endJobs(), count: metas.length,
            ram: relinkPages(bufferNow(ramOf), layout, []),
            around: { buffer: memory.buffer,
                held: settings.translateOnce === false ? null : tables(),
                switchOnce: settings.switchOnce === true,
                seen: rt.seen === null ? null : rt.seenPlace,
                stacks: !rt.loose || (emitLayout.codeBase ?? 0) !== 0 ? null
                    : codeShared === null ? { runs: stackPages.bounds }
                        : { at: codeShared.stacksAt },
                stubs, claimed: claimsPlace(),
                fresh: precisionInto(fresh, { checked: fresh.checked }),
                most: settings.maxBatchRegions } } };
    };

    /** No room to ask in: once there is. @param {number} entry @param {number} entryTop */
    const notSaid = (entry, entryTop)=>{
        rt.askWithRoom(entry, entryTop);
        return false;
    };
    /** Whether nothing is to be translated at an address, asked again here: its page may have
     * been shut, or half written, only as the translator read it.
     * @param {number} entry @param {number} entryTop */
    const nothingAt = (entry, entryTop)=>{
        if (rt.former !== null)
        {
            return rt.withTables(rt.former.nothingAt, notSaid, entry, entryTop);
        }
        // Asked of a translator again, and taken at its word the second time.
        const key = keyOf(entry, entryTop);
        if (foundNothing.delete(key))
        {
            return true;
        }
        foundNothing.size >= NOTHING_CAP && foundNothing.clear();
        foundNothing.add(key);
        rt.askAgain({ region: { entry }, entryTop });
        return false;
    };

    /**
     * The answer as a batch of regions formed here would have it: what was formed and is there
     * still, with its results. The rest are candidates again, or never one.
     * @param {any[]} metas  the batch's regions formed here, then those asked for
     * @param {any} fresh  how a callee it brought is compiled @param {any} store
     * @param {import('./emit-jobs.js').BuiltBatch} batch
     * @param {{ rows: import('./first-rows.js').FirstRows,
     *     stops: import('./first-batch.js').Formed['stops'] }} formed
     * @returns {{ metas: any[], batch: import('./emit-jobs.js').BuiltBatch }}
     */
    const formedApart = (metas, fresh, store, batch, { rows: firsts, stops })=>{
        const kept = [];
        for (let i = 0; i < metas.length; i++)
        {
            metas[i].first !== true && kept.push(metas[i]);
        }
        const known = kept.length;
        const { rows } = batch;
        let made = known;
        counts.onceStops += stops.held;
        counts.unrunStops += stops.unrun;
        const first = new FirstReader(firsts);
        /** @param {number} at */
        const take = at=>{
            first.next();
            const { entry, entryTop, none, hash, x87, summary, stops: given, bases } = first;
            const row = none !== '' ? -1 : made++;
            const ok = row >= 0 && rowOk(rows, row);
            const meta = metas[known + at];
            const replaces = meta?.replaces;
            if (replaces !== undefined)
            {
                rt.noteUnformed(replaces, first.missed);
                if (!ok
                    || !rt.regions.has(replaces))
                {
                    // It runs on as it was, or is gone since.
                    counts.predictNotFormed += Number(none !== '');
                    return;
                }
                rt.noteFormedAnew(meta);
                counts.reformsApart++;
            }
            candidates.land(entry, entryTop);
            counts.firstsApart += Number(replaces === undefined);
            if (none !== '')
            {
                if (none === 'nothing')
                {
                    counts.firstsGone++;
                    if (nothingAt(entry, entryTop))
                    {
                        barrenAdd(entry, entryTop, 'formed nothing');
                    }
                }
                else if (none === 'room')
                {
                    counts.emitters.again++;
                    counts.noTables++;
                    rt.askWithRoom(entry, entryTop);
                }
                return;
            }
            first.addRefused(refused);
            if (meta === undefined && rt.unrun.has(entry))
            {
                eachKey(first, key=>claims?.release(key));
                return;
            }
            // A callee the translator brought that the store holds is taken from there, next.
            const stored = meta === undefined && rt.recordThere(store, entry, entryTop);
            // Written since, or another batch's region answers for the address by now.
            const region = stored || !ok && rowMessage(rows, row) === 'changed'
                || replaces === undefined && entries.entryOf(entry, entryTop) >= 0 ? null
                : rt.standing(entry, hash, summary, given, bases, meta?.targets,
                    meta?.stands ?? undefined);
            if (region === null)
            {
                counts.firstsGone++;
                eachKey(first, key=>claims?.release(key));
                rt.askAgain({ region: { entry }, entryTop });
                return;
            }
            if (meta === undefined)
            {
                rt.missedInStore(store);
            }
            // What was asked for is what was formed from here on.
            const one = meta ?? { ...fresh };
            compiledFlags(one, x87);
            one.first = one.waited = false;
            one.region = region;
            if (one instanceof FirstCandidate)
            {
                one.stands = region;
            }
            one.entryTop = entryTop;
            one.cached = null;
            one.stamp = stampOf(region);
            kept.push(one);
            moveRow(rows, row, kept.length - 1);
        };
        for (let at = 0; at < firsts.count; at++)
        {
            take(at);
        }
        rows.count = kept.length;
        return { metas: kept, batch };
    };
    /** Of a region with no x87 code nothing is said of how that was compiled.
     * @param {any} one @param {boolean} x87 */
    const compiledFlags = (one, x87)=>{
        one.wide = x87 && one.wide === true;
        one.narrow = x87 && one.narrow === true;
        one.floats = x87 && one.floats === true;
        one.checked = x87 && one.checked === true;
    };
    return { asksFirst,
        /** Whether a translator does not see the tables for want of room (`tables`). */
        tablesAway: ()=>held !== null && !allSeen, firstOf, firstDone, askOf,
        formedApart,
        /** A key no region formed and unpublished covers any more. @param {number} key */
        unclaim: key=>claims?.release(key),
        /** No batch is out and none waits: nothing is claimed. */
        unclaimAll: ()=>claims?.clear(),
        /** A translator given up on such a batch may write its claims yet. */
        claimsAstray(){
            astray = true;
        },
        /** The runtime ends. The page stays taken while a translator may write it. */
        releaseClaims(){
            claims = null;
            if (!astray && !rt.translators.some(one=>one.pending?.first !== undefined))
            {
                claimed.release();
            }
        } };
}
