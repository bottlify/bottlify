/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's pool of translation workers. A process is lent its first worker at
 * its start, whatever the run holds: one left waiting for a lend interprets
 * nearly all it runs (a 3DMark06 CPU test thread on an executor the pool had no
 * worker for ran at 59 M instructions a second, against 1182 M with one). More
 * join it while its translation lags and leave when it subsides, as the driver
 * decides (`driver.js`), while the run has fewer than `capacity` (the host's
 * cores): those only speed translation up, and the cores are shared among
 * however many processes there are, as Windows shares its processors. A
 * process whose workers sat idle for `restAfterMs` -- one waiting on a pipe, a
 * service between requests -- gives back its first too, and translates on its
 * own thread until it is lent one again: when it says it emitted there
 * (`PoolProcess.demand`). A process that cannot say keeps its first to its exit. A
 * worker works for one process at a time, over a port of its own: the pool
 * hands one end to the worker and the other to the process, whose runtime takes
 * it as a translator (`attachTranslator`) and gives it back when asked
 * (`detachTranslator`). A worker that works for no process sleeps in the pool,
 * holding nothing of any process -- what translation keeps is the process's
 * arena, not the worker's -- and one sleeper is kept for a while: the others go at
 * once, each a heap of its own (some 55 MB in a browser, and 101 in WebKit after a
 * load), and the last once it has slept `closeAfterMs`. Its heap and its compiled code
 * go with it, with no collector asked, and opening another costs a tenth to a third of a
 * second, in which the process translates on its own thread as at its start. A run that
 * wants one back within that time waits twice as long before it closes the next.
 *
 * Each worker adds the microseconds it works to a cell of shared memory, so the
 * driver reads how busy each was over a window without asking. Every decision
 * is kept in the pool's journal.
 */

import { createDriverState, decide } from './driver.js';
import { openWords } from '@bottlify/cellar';
import { placeWords } from '../../system/placed-words.js';

/**
 * @typedef {Object} PoolWorker  A worker the pool opened.
 * @property {(message: any, transfer: any[]) => void} post
 * @property {() => void | Promise<number>} terminate
 */

/**
 * @typedef {Object} PoolProcess  How the pool reaches one process.
 * @property {(port: MessagePort, token: number) => void} lend  the port is the
 *     process's end of a worker's; the token names it when it is asked back
 * @property {(token: number) => void} recall  the worker named by the token is
 *     asked back: the runtime takes no batch through it from then on
 * @property {() => number} [demand]  the milliseconds it has emitted on its own
 *     thread, ever: a rise while it has no worker asks for one. Without it the
 *     process keeps its first worker to its exit.
 */

/**
 * One Cellar place per outstanding port. A translator can still be finishing
 * a process's last batch when lent to another. Its time and its release must
 * both belong to the borrower that sent the batch.
 *
 * @typedef {{id: number, at: number, words: ReturnType<typeof openWords>}} Loan
 */
const WORKED = 0, REGIONS = 1, BEGAN = 2, STATE = 3;
const SERVING = 1, FORGET = 0, RETURNED = -1;

/**
 * @typedef {Object} PoolEntry
 * @property {PoolWorker} worker
 * @property {Loan | null} active
 * @property {Set<Loan>} loans
 * @property {number} seen  the microseconds when the driver last read them, the batch under
 *     way counted as far as it had gone
 * @property {number} emitted  the regions when the driver last read them
 * @property {number} share  its busy share of the last window
 * @property {number} token
 * @property {boolean} promised  taken for a process and not lent yet
 * @property {number | null} sleptAt  since when it sleeps, null while it does not
 */

/** @typedef {import('@bottlify/cellar').MemoryHandle} RunMemory */

/**
 * @param {{ open: () => Promise<PoolWorker>, perProcess: number, capacity?: number,
 *     windowMs?: number, restAfterMs?: number, closeAfterMs?: number, now?: () => number,
 *     journalSize?: number,
 *     driver?: Partial<import('./driver.js').DriverSettings>, run: RunMemory }} options
 *     open: a new translation worker; run: where each worker's busy cell lies; perProcess:
 *     workers at most for one process (the host's concurrency); capacity: workers the run
 *     holds at most before one joins a process (perProcess when not given), a process's first
 *     lent past it; windowMs: how often the driver reads the workers; restAfterMs: how long
 *     a process's workers sit idle before it gives back its first; closeAfterMs: how long the
 *     last sleeper is kept, Infinity for good
 */
export function createTranslatorPool({ open, perProcess, capacity, windowMs = 500,
    restAfterMs = 5000, closeAfterMs = 10_000, now = ()=>performance.now(), journalSize = 256,
    driver = {}, run })
{
    /** @param {Loan} loan */
    const forget = loan=>{
        if (loan.words.cmpxchg(STATE, SERVING, FORGET) === SERVING)
        {
            loan.words.wake(STATE);
        }
    };
    /** A returned place is never touched by the worker again. @param {PoolEntry} entry */
    const reap = entry=>{
        for (const loan of entry.loans)
        {
            if (loan.words.load(STATE) !== RETURNED)
            {
                continue;
            }
            if (entry.active === loan)
            {
                // A runtime can drop its own translator without a recall.
                entry.active = null;
                const at = processes.get(loan.id);
                if (at)
                {
                    at.workers = at.workers.filter(one=>one !== entry);
                    at.wanting = at.workers.length === 0;
                }
            }
            entry.loans.delete(loan);
            run.give(loan.at);
        }
    };
    /** Node workers can still be writing when terminate returns. @type {Set<Promise<void>>} */
    const closing = new Set();
    /** A failed stop retains its places. A later disposal can retry the stop.
     * @type {Map<PoolEntry, unknown>} */
    const failedStops = new Map();
    /** @param {PoolEntry} entry */
    const stop = async entry=>{
        for (const loan of entry.loans)
        {
            forget(loan);
        }
        await entry.worker.terminate();
        for (const loan of entry.loans)
        {
            run.give(loan.at);
            entry.loans.delete(loan);
        }
    };
    /** @param {PoolEntry} entry */
    const closeEntry = entry=>{
        // Trimming runs on a timer. Observe a rejection immediately, and
        // report it on disposal after every other worker has stopped.
        const closed = stop(entry).catch(error=>{
            failedStops.set(entry, error);
        }).finally(()=>{
            closing.delete(closed);
        });
        closing.add(closed);
    };
    const most = Math.max(1, capacity ?? perProcess);
    /** A share this low is a worker with nothing to do, as the driver counts it. */
    const idleShare = driver.idleBelow ?? 0.02;
    /** @type {PoolEntry[]} */
    const entries = [];
    /**
     * By process: how it is reached, its workers (its first first), the
     * workers opening for it, since when all of them were idle, whether it
     * waits for one, and its demand as last read.
     *
     * @typedef {{ reach: PoolProcess, workers: PoolEntry[], joining: number,
     *     idleSince: number | null, wanting: boolean, demandSeen: number,
     *     started: boolean }} Borrower
     */
    /** @type {Map<number, Borrower>} */
    const processes = new Map();
    const state = createDriverState();
    /** @type {{ at: number, kind: string, process: number, workers: number }[]} */
    const journal = [];
    const counts = { opened: 0, joins: 0, leaves: 0, lent: 0, rests: 0, closed: 0,
        refused: 0 };
    let tokens = 0;
    let disposed = false;
    /** How long the last sleeper is kept now, and when one was closed for its sleep. */
    let sleepMost = closeAfterMs;
    /** @type {number | null} */
    let sleeperGone = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    let timer = null;
    let lastAt = now();
    /** Milliseconds on the shared clock, modulo 2^32 like the worker's start word. */
    const clock = ()=>Math.floor(performance.timeOrigin + performance.now());
    /** @param {Loan} loan */
    const workedOf = loan=>{
        const done = loan.words.load(WORKED) * 100;
        const began = loan.words.load(BEGAN);
        return done + (began === 0 ? 0 : Math.max(0, (clock() - began) | 0) * 1000);
    };

    /** @param {string} kind @param {number} process */
    const note = (kind, process)=>{
        journal.push({ at: Math.round(now()), kind, process,
            workers: processes.get(process)?.workers.length ?? 0 });
        if (journal.length > journalSize)
        {
            journal.shift();
        }
    };

    /** Workers opening, counted against the run's capacity before they are there. */
    /** @type {Set<Promise<PoolWorker>>} */
    const opening = new Set();
    /**
     * A worker no process has, or a new one: for a process's first always, for
     * one joining while the run has fewer than its capacity; null when it has
     * them all at work.
     *
     * @param {boolean} first
     * @returns {Promise<PoolEntry | null>}
     */
    const take = async first=>{
        const idle = entries.find(entry=>entry.active === null && !entry.promised);
        if (idle !== undefined)
        {
            idle.promised = true;
            idle.sleptAt = null;
            return idle;
        }
        if (!first && entries.length + opening.size >= most)
        {
            counts.refused++;
            return null;
        }
        if (sleeperGone !== null)
        {
            sleepMost *= now() - sleeperGone < sleepMost ? 2 : 1;
            sleeperGone = null;
        }
        const pending = open();
        opening.add(pending);
        let worker;
        try
        {
            worker = await pending;
        }
        finally
        {
            opening.delete(pending);
        }
        /** @type {PoolEntry} */
        const entry = { worker, active: null, loans: new Set(), seen: 0, emitted: 0,
            share: 0, token: 0, promised: true, sleptAt: null };
        if (disposed)
        {
            closeEntry(entry);
            return null;
        }
        entries.push(entry);
        counts.opened++;
        return entry;
    };

    /** @param {PoolEntry} entry @param {number} id @param {Borrower} at */
    const lend = (entry, id, at)=>{
        entry.promised = false;
        if (processes.get(id) !== at || disposed)
        {
            trim();
            return false;
        }
        reap(entry);
        let channel;
        let place;
        let loan;
        let sent = false;
        try
        {
            channel = new MessageChannel();
            // The fifth word is the job number the borrower watches for progress.
            place = placeWords(run, 5);
            loan = { id, at: place.at, words: openWords(place) };
            loan.words.store(STATE, SERVING);
            entry.loans.add(loan);
            entry.worker.post({ type: 'translator-port', port: channel.port1, place },
                [channel.port1]);
            sent = true;
            entry.token = ++tokens;
            at.reach.lend(channel.port2, entry.token);
        }
        catch {
            channel?.port1.close();
            channel?.port2.close();
            if (loan && sent)
            {
                forget(loan);
            }
            else if (place)
            {
                if (loan)
                {
                    entry.loans.delete(loan);
                    // The worker refused the port. Do not retry on a failed worker.
                    entries.splice(entries.indexOf(entry), 1);
                    closeEntry(entry);
                    counts.closed++;
                }
                run.give(place.at);
            }
            counts.refused++;
            note('refused', id);
            trim();
            return false;
        }
        at.wanting = false;
        at.idleSince = null;
        entry.active = loan;
        entry.seen = 0;
        entry.emitted = 0;
        entry.share = 0;
        at.workers.push(entry);
        counts.lent++;
        return true;
    };

    /** @param {PoolEntry} entry */
    const giveBack = entry=>{
        const loan = entry.active;
        if (loan === null)
        {
            return;
        }
        entry.active = null;
        const at = processes.get(loan.id);
        if (at !== undefined)
        {
            at.workers = at.workers.filter(one=>one !== entry);
            at.reach.recall(entry.token);
        }
        reap(entry);
    };

    /** @param {PoolEntry} entry */
    const draining = entry=>{
        for (const loan of entry.loans)
        {
            if (loan.words.load(STATE) === SERVING)
            {
                return true;
            }
        }
        return false;
    };

    /** Sleeping workers past one go, and that one once it has slept its time: leave a recalled
     * port its last batch. */
    const trim = ()=>{
        let kept = 0;
        for (let i = 0; i < entries.length; i++)
        {
            if (entries[i].active !== null || entries[i].promised)
            {
                continue;
            }
            if (draining(entries[i]))
            {
                continue;
            }
            if (kept === 0)
            {
                kept++;
                const { sleptAt } = entries[i];
                entries[i].sleptAt ??= now();
                if (sleptAt === null || now() - sleptAt < sleepMost)
                {
                    continue;
                }
                sleeperGone = now();
                note('close', -1);
            }
            closeEntry(entries[i]);
            entries.splice(i, 1);
            i--;
            counts.closed++;
        }
    };

    /**
     * A worker for a process with none: a free one, or one opened for it.
     *
     * @param {number} id
     */
    const lendFirst = id=>{
        const at = processes.get(id);
        if (at === undefined || at.joining > 0)
        {
            return Promise.resolve();
        }
        at.joining++;
        at.wanting = true;
        return take(true).then(entry=>{
            at.joining--;
            if (entry === null)
            {
                return;
            }
            if (lend(entry, id, at))
            {
                note(at.started ? 'lend' : 'start', id);
                at.started = true;
            }
        }, ()=>{
            at.joining--;
        });
    };

    /** One window: how busy each process's workers were, and what the driver decides. */
    const tick = ()=>{
        for (const entry of entries)
        {
            reap(entry);
        }
        const ended = now();
        const span = Math.max(1, ended - lastAt);
        lastAt = ended;
        /** @type {import('./driver.js').ProcessSample[]} */
        const samples = [];
        for (const [id, { workers, joining }] of processes)
        {
            let emitted = 0;
            const shares = workers.map(entry=>{
                // A batch that ended between the two reads is counted the next
                // window; the count never goes back.
                const loan = /** @type {Loan} */ (entry.active);
                const value = Math.max(entry.seen, workedOf(loan));
                const worked = value - entry.seen;
                entry.seen = value;
                entry.share = Math.min(1, worked / 1000 / span);
                const regions = loan.words.load(REGIONS);
                emitted += (regions - entry.emitted) | 0;
                entry.emitted = regions;
                return entry.share;
            });
            // A worker still opening for it has not worked yet: the process is
            // sampled again once it is there. One with none is not the driver's.
            if (joining === 0 && shares.length > 0)
            {
                samples.push({ id, shares, rate: emitted / span * 1000 });
            }
        }
        // Rests and wants: a process whose workers all sat idle long enough
        // gives back its first too; one with none that emitted on its own
        // since the last look asks for one.
        for (const [id, at] of processes)
        {
            const demand = at.reach.demand;
            if (demand === undefined)
            {
                if (at.workers.length === 0 && at.joining === 0)
                {
                    at.wanting = true;
                }
                continue;
            }
            if (at.workers.length === 0)
            {
                const value = demand();
                if (value > at.demandSeen)
                {
                    at.wanting = true;
                }
                at.demandSeen = value;
                continue;
            }
            if (at.joining > 0 || at.workers.some(entry=>entry.share >= idleShare))
            {
                at.idleSince = null;
                continue;
            }
            at.idleSince ??= ended;
            if (ended - at.idleSince >= restAfterMs)
            {
                for (const entry of [...at.workers])
                {
                    giveBack(entry);
                }
                at.idleSince = null;
                at.demandSeen = demand();
                counts.rests++;
                note('rest', id);
            }
        }
        for (const decision of decide(state, samples, ended,
            { perProcess, capacity: most, ...driver }))
        {
            const id = decision.process;
            const at = processes.get(id);
            if (at === undefined)
            {
                continue;
            }
            if (decision.kind === 'join')
            {
                counts.joins++;
                at.joining++;
                take(false).then(entry=>{
                    at.joining--;
                    if (entry !== null && lend(entry, id, at))
                    {
                        note('join', id);
                    }
                }, ()=>{
                    at.joining--;
                });
                continue;
            }
            // The least busy of those that joined; never its first.
            const leaving = at.workers.slice(1).sort((a, b)=>a.share - b.share)[0];
            if (leaving !== undefined)
            {
                counts.leaves++;
                giveBack(leaving);
                note('leave', id);
            }
        }
        for (const [id, at] of processes)
        {
            if (at.wanting && at.workers.length === 0)
            {
                lendFirst(id);
            }
        }
        trim();
    };

    return {
        /**
         * A process starts: it is lent its first worker, and the driver reads
         * its workers from now on.
         * @param {number} id @param {PoolProcess} reach
         */
        async addProcess(id, reach){
            if (disposed || processes.has(id))
            {
                return;
            }
            processes.set(id, { reach, workers: [], joining: 0, idleSince: null, wanting: true,
                demandSeen: 0, started: false });
            timer ??= setInterval(tick, windowMs);
            /** @type {any} */ (timer).unref?.();
            await lendFirst(id);
        },
        /**
         * A process is over: its workers go back to the pool, and those past
         * the pool's lower ceiling go.
         * @param {number} id
         */
        removeProcess(id){
            const at = processes.get(id);
            if (at === undefined)
            {
                return;
            }
            for (const entry of entries)
            {
                if (entry.active?.id === id)
                {
                    entry.active = null;
                }
                // A previously recalled port can still be draining a batch.
                for (const loan of entry.loans)
                {
                    if (loan.id === id)
                    {
                        forget(loan);
                    }
                }
                reap(entry);
            }
            processes.delete(id);
            // A worker it gave back goes to one that waits for it.
            for (const [other, each] of processes)
            {
                if (each.wanting && each.workers.length === 0)
                {
                    lendFirst(other);
                }
            }
            state.lowSince.delete(id);
            note('exit', id);
            trim();
            if (processes.size === 0 && timer !== null)
            {
                clearInterval(timer);
                timer = null;
            }
        },
        /** One window now, for a test that drives the clock. */
        tick,
        diagnostics(){
            return {
                workers: entries.length,
                capacity: most,
                failedStops: failedStops.size,
                idle: entries.filter(entry=>entry.active === null).length,
                waiting: [...processes.values()].filter(at=>at.workers.length === 0).length,
                byProcess: Object.fromEntries([...processes].map(([id, { workers }])=>
                    [id, workers.length])),
                ...counts,
                journal: journal.slice(-32),
            };
        },
        async dispose(){
            disposed = true;
            if (timer !== null)
            {
                clearInterval(timer);
                timer = null;
            }
            for (const entry of failedStops.keys())
            {
                failedStops.delete(entry);
                closeEntry(entry);
            }
            for (const entry of entries)
            {
                closeEntry(entry);
            }
            entries.length = 0;
            processes.clear();
            await Promise.allSettled(opening);
            await Promise.all(closing);
            if (failedStops.size)
            {
                throw new AggregateError(failedStops.values(),
                    'translation pool could not release every worker');
            }
        },
    };
}

export { portTranslator } from '../../system/translator-loans.js';
