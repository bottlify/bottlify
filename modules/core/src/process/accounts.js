/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What every process of a run made its processor do (`app.debug.accounts`, `report().processes`):
 * those standing and those that ended, each with its image and its own translators' counts, and
 * what they come to together. Each thread's app answers for the processes standing on it and those
 * that ended there; a process in a worker is asked the same and says it once more as it ends.
 *
 * cold: made when asked and once as a process ends, never for a frame.
 */

import { NOT_MEASURED } from '../memory-zones.js';
import { numbersOf } from '../events.js';
import { executorsOut } from './figures.js';

/** The ended processes told one by one; those before them are in the sum alone. */
export const ENDED_KEPT = 64;
/** How long the executors of a process are waited for, and between two looks at them. */
const ANSWER_MS = 1000;
const LOOK_MS = 5;
/** What a process still standing in a worker has to answer in. */
const ACROSS_MS = 5000;
/** How deep a translator's counts go: `emitters.left.why.<the reason>`. */
const DEPTH = 5;
/** A translator's counts that add up over translators; the rest are what each stands at. */
const ADDED = ['allRetired', 'retired', 'regions', 'modules', 'moduleBytes', 'translateMs',
    'cacheHits', 'cacheMisses', 'emitters', 'emitFailures', 'refused', 'refusedWhy',
    'untranslatedBy', 'exits'];
/** And an executor's own, what it waited for the process among them. */
const ADDED_SPENT = ['traps', 'answerWaitMs', 'heldWaitMs', 'faultWaitMs'];

/**
 * @typedef {{ index: number, cork?: any, spent?: any, answeredMsAgo?: number, why?: string }}
 *     ExecutorAccount  an executor past the process's own; `why` where it said nothing
 */
/** @typedef {object} ProcessAccount
 * @property {number} id @property {string} image
 * @property {'standing' | 'ended'} state
 * @property {number} [code]  what it ended with
 * @property {number} [instructions]  retired on every executor
 * @property {any} [cork]  its own executor's translator
 * @property {ExecutorAccount[]} [executors]
 * @property {any} [sum]  of both, what adds up
 * @property {string} [why]  `not measured` and the reason, where none of these is known
 */
/**
 * @typedef {{ processes: ProcessAccount[], earlier: number, sumEarlier: any,
 *     sum: any }} RunAccount
 *     `earlier`: processes that ended before those listed, `sumEarlier` what they come to; `sum`:
 *     of all of them
 */

/** `more` added into `sum`, a count or an object of them. @param {any} sum @param {any} more */
function add(sum, more){
    for (const [key, held] of Object.entries(more))
    {
        if (typeof held === 'number')
        {
            sum[key] = (sum[key] ?? 0) + held;
        }
        else if (held !== null && typeof held === 'object')
        {
            sum[key] = add(sum[key] ?? {}, held);
        }
    }
    return sum;
}

/** @param {any} from @param {readonly string[]} names */
const picked = (from, names)=>Object.fromEntries(names.filter(name=>from?.[name] !== undefined)
    .map(name=>[name, from[name]]));

/** @param {number} id @param {string} image @param {'standing' | 'ended'} state
 * @param {string} why @returns {ProcessAccount} */
const unknown = (id, image, state, why)=>({ id, image, state, why: `${NOT_MEASURED}: ${why}` });

/**
 * One process's account of its cpu table.
 *
 * @param {number} id @param {string} image @param {'standing' | 'ended'} state
 * @param {any[] | null | undefined} tables
 * @returns {ProcessAccount}
 */
export function accountOf(id, image, state, tables){
    const metrics = tables?.find(table=>table.name === 'cpu')?.metrics;
    if (!metrics?.cork)
    {
        return unknown(id, image, state, 'its cpu layer had no translator to ask');
    }
    const cork = numbersOf(metrics.cork, DEPTH);
    /** @type {ExecutorAccount[]} */
    const executors = [...metrics.executors ?? [], ...metrics.executorsGone ?? []].map(row=>
        (row.cork ? { index: row.index, cork: numbersOf(row.cork, DEPTH),
            spent: numbersOf(row.cork.spent ?? {}, DEPTH), answeredMsAgo: row.answeredMsAgo }
            : { index: row.index, why: `${NOT_MEASURED}: ${row.answer ?? row.unanswered
                ?? 'it was gone before it said anything'}` }));
    const sum = [{ cork, spent: undefined }, ...executors].reduce((/** @type {any} */ all, one)=>
        add(add(all, picked(one.cork, ADDED)), picked(one.spent, ADDED_SPENT)), {});
    return { id, image, state, instructions: metrics.instructions, cork, executors, sum };
}

/**
 * A process on this thread, once its executors answered: at once where it has none.
 * @param {Here} process  `look`: its cpu table as it is, its executors asked again by the look
 */
async function accountHere({ id, image, state, look }){
    try
    {
        const began = performance.now();
        let tables = look();
        if (tables.some(table=>table.metrics?.executors?.length > 0))
        {
            let waited = 0;
            do {
                await new Promise(done=>setTimeout(done, LOOK_MS));
                tables = look();
                waited = performance.now() - began;
            }
            while (waited < ANSWER_MS && executorsOut(tables, waited) > 0);
        }
        return accountOf(id, image, state, tables);
    }
    catch (e){
        return unknown(id, image, state, e instanceof Error ? e.message : String(e));
    }
}

/**
 * @typedef {{ id: number, image: string, state: 'standing' | 'ended', look: () => any[],
 *     gone: () => any[] }} Here  `gone`: its executors' last rows, once it is taken down
 * @typedef {{ id: number, image: string, ask: () => Promise<RunAccount | null> }} Across
 */

/** What a process about to be taken down made: read now, its executors as it is asked for.
 * @param {Here} process @returns {() => ProcessAccount} */
function leaving({ id, image, look, gone }){
    try
    {
        const cpu = look().find(table=>table.name === 'cpu');
        return ()=>accountOf(id, image, 'ended', cpu && [{ name: 'cpu',
            metrics: { ...cpu.metrics, executors: [], executorsGone: gone() } }]);
    }
    catch (e){
        const why = e instanceof Error ? e.message : String(e);
        return ()=>unknown(id, image, 'ended', why);
    }
}

/** The accounts of one thread's processes, and of those in workers it started. */
export function createAccounts(){
    /** @type {ProcessAccount[]} */
    const ended = [];
    let earlier = 0;
    const before = { instructions: 0 };
    /** @param {ProcessAccount} one */
    const keep = one=>{
        ended.push(one);
        while (ended.length > ENDED_KEPT)
        {
            const { instructions = 0, sum } = /** @type {ProcessAccount} */ (ended.shift());
            add(before, { instructions, ...sum });
            earlier++;
        }
    };
    /** @param {(Partial<RunAccount> & { processes: ProcessAccount[] })[]} asked
     * @returns {RunAccount} */
    const summed = asked=>{
        // One that went as it was asked is told as it ended.
        const gone = new Set(ended.map(one=>one.id));
        const processes = [...asked.flatMap(one=>one.processes)
            .filter(one=>one.why === undefined || !gone.has(one.id)), ...ended];
        const sumEarlier = asked.reduce((all, one)=>add(all, one.sumEarlier ?? {}),
            add({}, before));
        return { processes,
            earlier: asked.reduce((all, one)=>all + (one.earlier ?? 0), earlier), sumEarlier,
            sum: processes.reduce((all, { instructions = 0, sum })=>
                add(all, { instructions, ...sum }), add({}, sumEarlier)) };
    };
    return {
        /**
         * A process of this thread is over: read at once, and again once its machine is taken
         * down, by when each executor has said its last (`executorsGone`). Nothing waits for it.
         *
         * @param {Here} process @param {number} code
         * @returns {() => void}  told of its machine taken down
         */
        ends(process, code){
            const last = leaving(process);
            return ()=>keep({ ...last(), code });
        },
        /**
         * The processes of a thread that ends with them, told once they are taken down.
         * @param {Here[]} here @returns {() => RunAccount}
         */
        leave(here){
            const last = here.map(leaving);
            return ()=>summed([{ processes: last.map(one=>one()) }]);
        },
        /**
         * One in a worker of its own is over, with what it said of itself last.
         * @param {number} id @param {string} image @param {number} code
         * @param {RunAccount | undefined} said @param {string} [why]  it said nothing
         */
        endedAcross(id, image, code, said, why = 'its worker went without a word'){
            const own = said?.processes.find(one=>one.id === id)
                ?? unknown(id, image, 'ended', why);
            // Those it ran beside itself are over with it.
            [...(said?.processes ?? []).filter(one=>one.id !== id), { ...own, code }]
                .forEach(one=>keep({ ...one, state: 'ended' }));
            if (said && said.earlier > 0)
            {
                earlier += said.earlier;
                add(before, said.sumEarlier);
            }
        },
        /** @param {Here[]} here @param {Across[]} across @returns {Promise<RunAccount>} */
        async read(here, across){
            /** @type {(Partial<RunAccount> & { processes: ProcessAccount[] })[]} */
            const asked = await Promise.all([
                ...here.map(async one=>({ processes: [await accountHere(one)] })),
                ...across.map(({ id, image, ask })=>askedOf(id, image, ask))]);
            return summed(asked);
        },
    };
}

/**
 * @param {number} id @param {string} image @param {Across['ask']} ask
 * @returns {Promise<Partial<RunAccount> & { processes: ProcessAccount[] }>}
 */
async function askedOf(id, image, ask){
    /** @type {any} */
    let timer;
    const late = new Promise(resolve=>{
        timer = setTimeout(()=>resolve(`no answer in ${ACROSS_MS / 1000} s`), ACROSS_MS);
    });
    const said = await Promise.race([late, ask().catch(e=>String(e?.message ?? e))]);
    clearTimeout(timer);
    return said !== null && typeof said === 'object' ? said
        : { processes: [unknown(id, image, 'standing', said ?? 'it is only starting')] };
}
