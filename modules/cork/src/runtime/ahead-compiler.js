/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ahead-compiler - the functions a first call of would be felt, compiled on a worker first. The
 * machine code is the module's, whichever thread compiled it, and a thread holds every module it
 * was handed, code and all, until it collects: a translator, which makes nearly no garbage, held
 * those the engine had let go for minutes (Call of Duty 4: 90 MB more at the end of a battle).
 * So the worker is one of its own that does nothing else, and it ENDS: after so many modules,
 * another taking its place, or once it has had none for a while. With the thread goes all it
 * held; a module the engine still runs keeps its code.
 */

/** Modules a worker is handed before another takes its place, and from which of them on that one
 * is opened, to be there by then. */
export const MODULES = 64, OPENS_NEXT = 48;
/** Milliseconds with none after which none is kept. */
export const IDLE_MS = 1000;
/** Workers lost in a row after which none is opened again. */
const LOST_MOST = 3;

/** @typedef {import('./translator.js').WorkerAdapter} WorkerAdapter */
/** What became of an ask; null where its worker could not be opened, or went.
 * @typedef {{ compiledAhead: number, aheadError: string } | null} Compiled */
/** @typedef {{ module: WebAssembly.Module, ahead: string[], at: number,
 *     done: (compiled: Compiled) => void }} Asked */
/** A worker: the modules it was handed, and what it has not answered yet.
 * @typedef {{ adapter: WorkerAdapter, handed: number, asked: Map<number, Asked> }} Hand */

/**
 * @param {() => Promise<WorkerAdapter | null>} open
 * @param {{ memory: WebAssembly.Memory, layout: object, doorbell: unknown }} setup  a worker's
 * @param {{ silentMs: number, idleMs?: number }} times  `silentMs`: after which an ask with no
 *     answer is given up, its worker with it
 */
export function createAheadCompiler(open, setup, { silentMs, idleMs = IDLE_MS }){
    const lookMs = Math.min(idleMs, silentMs) / 4;
    /** @type {Asked[]} */
    const waiting = [];
    /** Every worker there is: one that gave its place away answers what it has yet.
     * @type {Set<Hand>} */
    const hands = new Set();
    /** @type {Hand | null} */
    let now = null;
    /** @type {Hand | null} */
    let next = null;
    let opening = false, closed = false, lost = 0, ids = 0, opened = 0;
    let busyAt = 0, openingAt = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let looks = null;

    /** @param {Hand} hand */
    const end = hand=>{
        hands.delete(hand);
        hand.adapter.terminate();
        now = now === hand ? null : now;
        next = next === hand ? null : next;
        const owed = [...hand.asked.values()];
        hand.asked.clear();
        owed.forEach(({ done })=>done(null));
    };
    const refuseAll = ()=>waiting.splice(0).forEach(({ done })=>done(null));
    /** @param {number} at */
    const late = at=>performance.now() - at > silentMs;
    /** Looked again while there is a worker or an ask, seldom: no timer an ask. */
    const look = ()=>{
        looks = null;
        for (const hand of hands)
        {
            const [oldest] = hand.asked.values();
            if (oldest !== undefined && late(oldest.at))
            {
                lost++;
                end(hand);
            }
        }
        opening && late(openingAt) && refuseAll();
        const idle = waiting.length === 0 && performance.now() - busyAt >= idleMs;
        for (const hand of hands)
        {
            idle && hand.asked.size === 0 && end(hand);
        }
        pump();
        watch();
    };
    const watch = ()=>{
        if (!closed && looks === null && (hands.size > 0 || waiting.length > 0))
        {
            looks = setTimeout(look, lookMs);
        }
    };
    /** @param {Hand} hand @param {any} data */
    const answered = (hand, data)=>{
        const one = hand.asked.get(data.compile);
        if (one === undefined)
        {
            return;
        }
        hand.asked.delete(data.compile);
        lost = 0;
        busyAt = performance.now();
        // Its place was another's from the last it was handed on.
        hand !== now && hand.asked.size === 0 && end(hand);
        one.done(data);
    };
    /** @param {WorkerAdapter} adapter */
    const take = adapter=>{
        opened++;
        /** @type {Hand} */
        const hand = { adapter, handed: 0, asked: new Map() };
        hands.add(hand);
        adapter.onMessage(data=>answered(hand, data));
        adapter.onLost(()=>{
            if (hands.has(hand))
            {
                lost++;
                end(hand);
                pump();
            }
        });
        adapter.post(setup, []);
        next = hand;
        busyAt = performance.now();
        pump();
        watch();
    };
    /** @param {WorkerAdapter | null} adapter */
    const come = adapter=>{
        opening = false;
        if (closed)
        {
            adapter?.terminate();
            return;
        }
        if (adapter === null)
        {
            lost = LOST_MOST;
            refuseAll();
            return;
        }
        take(adapter);
    };
    const openNext = ()=>{
        if (!opening && next === null)
        {
            opening = true;
            openingAt = performance.now();
            open().then(come, ()=>come(null));
        }
    };
    const pump = ()=>{
        while (waiting.length > 0)
        {
            if (lost >= LOST_MOST)
            {
                refuseAll();
                return;
            }
            if (now === null)
            {
                if (next === null)
                {
                    openNext();
                    return;
                }
                now = next;
                next = null;
            }
            const one = /** @type {Asked} */ (waiting.shift()), id = ++ids;
            one.at = performance.now();
            now.asked.set(id, one);
            now.adapter.post({ compile: id, module: one.module, ahead: one.ahead }, []);
            now.handed++;
            now.handed >= OPENS_NEXT && openNext();
            // Ended as it answers the last of what it has.
            now = now.handed >= MODULES ? null : now;
        }
    };
    return {
        /** Resolves once the functions exported as `ahead` are compiled, or are not to be.
         * @param {WebAssembly.Module} module @param {string[]} ahead
         * @returns {Promise<Compiled>} */
        compile: (module, ahead)=>new Promise(resolve=>{
            if (closed)
            {
                resolve(null);
                return;
            }
            waiting.push({ module, ahead, at: 0, done: resolve });
            pump();
            watch();
        }),
        /** Workers opened so far, and those there are. */
        workers: ()=>({ opened, now: hands.size }),
        close(){
            closed = true;
            looks !== null && clearTimeout(looks);
            hands.forEach(end);
            refuseAll();
        },
    };
}
