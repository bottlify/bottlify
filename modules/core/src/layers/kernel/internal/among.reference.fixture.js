/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which thread goes to which executor (`among.js`) in JavaScript, which the product's Rust was made
 * from and is held to. Why each rule is as it is, `sched-rust/among.rs` says.
 */

import { ROW } from './sched-kernel.js';
import { ThreadState, absolutePriority } from './thread-state.js';

const HOST_BOUND = 1 / 30_000;
const VISIT_MS = 2;
const COUPLED = 0.5;
const COUPLED_HALF_MS = 1000;
const RECALL_MS = 0;
const IDLE_RECALL_MS = 20;
const HANDOFF_MS = 1000;
const { sinceWait: SINCE_WAIT, betweenWaits: BETWEEN_WAITS, crossRate: CROSS,
    wokeHereAt: WOKE_HERE, besideAt: BESIDE_AT } = ROW;
const [NO_ONE, A_TURN, ALL] = [0, 1, 2];
const ALONE = { open: ()=>[], processors: ()=>1, canOpen: ()=>false, wall: ()=>0, byNeed: false };

/** @param {any[]} list @param {number} at */
const removeAt = (list, at)=>list.splice(at, 1)[0];
/** @param {any[]} remotes @param {number} index */
const isOpen = (remotes, index)=>remotes.some(one=>one.index === index);

/** @param {any} how  as `createAmong`'s, with the reference's `queue` and `choice`, and every
 *     thread that joined
 * @returns {import('./among.js').Among} */
export function createReferenceAmong({ executors = ALONE, queue, choice, numbers, joined }){
    const { byNeed } = executors;
    const concentrated = executors.placement === 'concentrate';
    const allBeside = executors.placement === 'beside';
    /** @type {number[]} */
    const played = [];
    /** Those out on each executor. @type {{ index: number, thread: any }[]} */
    const placed = [];
    const asks = [0, 0];
    const plan = { count: 0, remotes: /** @type {any[]} */ ([]), threads: /** @type {any[]} */ ([]),
        recall: false, goOn: NO_ONE };
    /** @type {any[]} */
    let remotes = [];
    /** @type {any} */
    let dweller = null;
    let dwellsOn = 0;
    let tradeWanted = -1;
    let askedFor = 0;
    let wanted = false;
    let isAwaiting = false;
    let idleSince = -1;
    let wallMs = 0;
    /** @type {any} */
    let staying = null;

    const tellBeside = ()=>{
        remotes = allBeside ? executors.open() : remotes;
    };
    /** @param {number} index */
    const playedBy = index=>played[index] ?? index;
    /** @param {any} thread @param {number} index */
    const allowedOn = (thread, index)=>{
        const mask = queue.mask(thread);
        return allBeside && mask === undefined && index === 0 ? !isOpen(remotes, 1)
            : mask === undefined || (mask >>> playedBy(index) & 1) === 1;
    };
    /** @param {any[]} free @param {any} thread */
    const freeFor = (free, thread)=>{
        for (let at = 0; at < free.length; at++)
        {
            if (allowedOn(thread, free[at].index))
            {
                return at;
            }
        }
        return -1;
    };
    /** @param {any} thread @param {any[]} open @param {boolean} [pinned] */
    const askFor = (thread, open, pinned = false)=>{
        if (byNeed && !pinned && !wanted)
        {
            return false;
        }
        const count = executors.processors();
        for (let index = 1; index < count; index++)
        {
            if ((askedFor >>> index & 1) === 0 && allowedOn(thread, index)
                && !isOpen(open, index) && executors.canOpen(index))
            {
                askedFor |= 1 << index;
                asks[pinned ? 1 : 0] |= 1 << index;
                wanted &&= pinned;
                return true;
            }
        }
        return false;
    };
    /** @param {any} thread @param {any[]} open */
    const waitsForExecutor = (thread, open)=>{
        if (queue.mask(thread) === undefined || allowedOn(thread, 0)
            || freeFor(open, thread) >= 0)
        {
            return false;
        }
        askedFor = 0;
        return askFor(thread, open, true);
    };
    /** @param {any} thread */
    const coupledNow = thread=>(thread.coupled === 0 ? 0
        : thread.coupled * 0.5 ** ((wallMs - thread.coupledAt) / COUPLED_HALF_MS));
    /** @param {any} thread */
    const isLive = thread=>thread.state !== ThreadState.TERMINATED;
    /** Whether one away can come here: not one asleep by itself. @param {any} thread */
    const comes = thread=>isLive(thread) && !placed.some(on=>on.thread === thread
        && remotes.find(one=>one.index === on.index)?.asleep?.() === true);
    /** @param {any} thread */
    const keptHere = thread=>isLive(thread) && allowedOn(thread, 0) && (concentrated
        || coupledNow(thread) > COUPLED
        || thread !== dweller && thread.crossSeen === true && numbers(thread)[CROSS] > HOST_BOUND);
    /** @param {any} thread */
    const homeOf = thread=>{
        if (allBeside && isOpen(remotes, 1) && allowedOn(thread, 1))
        {
            return 1;
        }
        if (dweller !== null && isOpen(remotes, dwellsOn))
        {
            if (thread === dweller)
            {
                return dwellsOn;
            }
            if (thread.home === dwellsOn && allowedOn(thread, 0))
            {
                return 0;
            }
        }
        if (thread.home !== null && allowedOn(thread, thread.home)
            && (thread.home === 0 || isOpen(remotes, thread.home)))
        {
            return thread.home;
        }
        if (waitsForExecutor(thread, remotes))
        {
            isAwaiting = true;
            return -1;
        }
        /** @type {Map<number, number>} */
        const homed = new Map();
        if (allowedOn(thread, 0))
        {
            homed.set(0, 1);
        }
        for (const remote of remotes)
        {
            if (allowedOn(thread, remote.index))
            {
                homed.set(remote.index, 0);
            }
        }
        if (homed.size === 0)
        {
            homed.set(0, 1);
        }
        let any = false;
        for (const other of joined)
        {
            if (other !== thread && other.home !== null
                && other.state !== ThreadState.TERMINATED && homed.has(other.home))
            {
                homed.set(other.home, /** @type {number} */ (homed.get(other.home)) + 1);
                any = true;
            }
        }
        let home = /** @type {number} */ (homed.keys().next().value);
        if (any)
        {
            for (const [index, count] of homed)
            {
                if (count < /** @type {number} */ (homed.get(home)))
                {
                    home = index;
                }
            }
        }
        thread.home = home;
        return home;
    };
    /** @param {any} thread @param {any} other */
    const runsShorter = (thread, other)=>{
        const mine = numbers(thread);
        const its = numbers(other);
        return mine[BETWEEN_WAITS] < 0 !== its[BETWEEN_WAITS] < 0 ? its[BETWEEN_WAITS] < 0
            : Math.max(mine[BETWEEN_WAITS], mine[SINCE_WAIT])
                < Math.max(its[BETWEEN_WAITS], its[SINCE_WAIT]);
    };
    /** @param {any} thread @param {any} visitor */
    const waitsHere = (thread, visitor)=>{
        const row = numbers(visitor);
        if (staying !== null || thread === dweller || thread.home !== 0 && !thread.ranHere
            || !allowedOn(thread, 0) || thread.patience <= 0
            || row[BETWEEN_WAITS] < 0 || row[BETWEEN_WAITS] >= VISIT_MS
            || row[SINCE_WAIT] >= VISIT_MS)
        {
            return false;
        }
        staying = thread;
        return true;
    };
    /** @param {any} remote @param {any} thread */
    const send = (remote, thread)=>{
        plan.remotes[plan.count] = remote;
        plan.threads[plan.count++] = thread;
    };
    /** @param {any} thread */
    const isSent = thread=>{
        for (let at = 0; at < plan.count; at++)
        {
            if (plan.threads[at] === thread)
            {
                return true;
            }
        }
        return false;
    };
    /** @param {number} at */
    const awayAt = at=>(at < placed.length ? placed[at].thread : plan.threads[at - placed.length]);
    const placedMayRunHere = ()=>{
        for (let at = 0; at < placed.length + plan.count; at++)
        {
            if (comes(awayAt(at)) && awayAt(at) !== dweller && allowedOn(awayAt(at), 0))
            {
                return true;
            }
        }
        return false;
    };
    /** @param {any} thread */
    const placedElsewhere = thread=>queue.on(thread) !== 0;
    const runnable = ()=>{
        const taking = queue.taking();
        return Array.from({ length: taking.count }, (_, at)=>taking.items[at])
            .filter(thread=>queue.isReady(thread) && !placedElsewhere(thread));
    };
    const alone = ()=>{
        const candidates = runnable();
        /** @type {any[]} */
        const here = [];
        for (let at = 0; at < candidates.length; at++)
        {
            if (!waitsForExecutor(candidates[at], []))
            {
                here.push(candidates[at]);
            }
        }
        isAwaiting = here.length < candidates.length;
        askedFor = 0;
        let stays = false;
        for (let at = 0; here.length > 1 && at < here.length - (stays ? 0 : 1); at++)
        {
            stays = keptHere(here[at]) || !askFor(here[at], []) || stays;
        }
        return here.length === 0 ? null : choice.pick(here);
    };
    const decide = ()=>{
        plan.count = 0;
        isAwaiting = false;
        staying = null;
        const candidates = runnable();
        /** @type {any[]} */
        const free = [];
        for (let at = 0; at < remotes.length; at++)
        {
            if (!remotes[at].busy() && remotes[at].index !== tradeWanted)
            {
                free.push(remotes[at]);
            }
        }
        /** @type {any} */
        let here = null;
        /** @type {any[]} */
        const waiting = [];
        /** @type {any[]} */
        const goingThreads = [];
        /** @type {any[]} */
        const goingRemotes = [];
        while (candidates.length > 0 && (here === null || free.length > 0))
        {
            const next = choice.pick(candidates);
            removeAt(candidates, candidates.indexOf(next));
            const home = keptHere(next) ? 0 : homeOf(next);
            let remoteAt = -1;
            for (let at = 0; at < free.length; at++)
            {
                if (free[at].index === home)
                {
                    remoteAt = at;
                    break;
                }
            }
            const staysHere = next.ranHere && allowedOn(next, 0);
            if (here === null && (home === 0 || staysHere))
            {
                here = next;
            }
            else if (remoteAt >= 0 && !staysHere)
            {
                goingRemotes.push(free[remoteAt]);
                goingThreads.push(next);
                removeAt(free, remoteAt);
            }
            else
            {
                waiting.push(next);
            }
        }
        if (here === null && waiting.length === 0)
        {
            for (let at = 0; at < goingThreads.length; at++)
            {
                if (goingThreads[at] !== dweller && allowedOn(goingThreads[at], 0))
                {
                    here = goingThreads[at];
                    free.push(goingRemotes[at]);
                    removeAt(goingThreads, at);
                    removeAt(goingRemotes, at);
                    break;
                }
            }
        }
        for (let at = 0; at < goingThreads.length; at++)
        {
            send(goingRemotes[at], goingThreads[at]);
        }
        for (let waited = 0; waited < waiting.length; waited++)
        {
            const next = waiting[waited];
            if (here === null && allowedOn(next, 0))
            {
                here = next;
                continue;
            }
            if (here !== null && !keptHere(here) && allowedOn(next, 0)
                && absolutePriority(next.priority) > absolutePriority(here.priority))
            {
                const at = waitsHere(here, next) ? -1 : freeFor(free, here);
                if (at >= 0)
                {
                    send(removeAt(free, at), here);
                }
                here = next;
                continue;
            }
            if (keptHere(next))
            {
                const at = here === null || keptHere(here) ? -1 : freeFor(free, here);
                if (at >= 0)
                {
                    send(removeAt(free, at), here);
                    here = next;
                }
                continue;
            }
            if (here !== null && waitsHere(next, here))
            {
                continue;
            }
            if (here !== null && next.ranHere && allowedOn(next, 0) && !keptHere(here)
                && runsShorter(here, next))
            {
                const goes = freeFor(free, here);
                if (goes >= 0)
                {
                    send(removeAt(free, goes), here);
                    here = next;
                    continue;
                }
            }
            const at = freeFor(free, next);
            if (at >= 0)
            {
                send(removeAt(free, at), next);
                continue;
            }
            const there = here === null || keptHere(here) || !allowedOn(next, 0) ? -1
                : freeFor(free, here);
            if (there >= 0)
            {
                send(removeAt(free, there), here);
                here = next;
            }
            else if (here !== null && free.length === 0)
            {
                break;
            }
        }
        askedFor = 0;
        let left = false;
        for (let at = 0; at < candidates.length; at++)
        {
            if (!keptHere(candidates[at]))
            {
                askFor(candidates[at], remotes);
                left = true;
            }
        }
        for (let at = 0; at < waiting.length; at++)
        {
            const thread = waiting[at];
            if (thread !== here && thread !== staying && !keptHere(thread)
                && thread.state === ThreadState.READY && !isSent(thread))
            {
                left = true;
                if (!placedElsewhere(thread))
                {
                    askFor(thread, remotes);
                }
            }
        }
        let recall = false;
        if (here === null && placedMayRunHere())
        {
            idleSince = idleSince < 0 ? wallMs : idleSince;
            let handsOff = false;
            for (let at = 0; at < placed.length + plan.count; at++)
            {
                const row = numbers(awayAt(at));
                handsOff ||= comes(awayAt(at)) && wallMs - row[WOKE_HERE] < HANDOFF_MS
                    && wallMs - row[BESIDE_AT] >= HANDOFF_MS;
            }
            recall = wallMs - idleSince >= (handsOff ? RECALL_MS : IDLE_RECALL_MS);
        }
        else
        {
            idleSince = -1;
        }
        let isWanted = recall || tradeWanted >= 0;
        for (let at = 0; at < placed.length; at++)
        {
            const on = placed[at];
            isWanted ||= on.thread.state !== ThreadState.RUNNING || on.thread.suspendCount > 0
                || keptHere(on.thread);
        }
        for (let at = 0; at < plan.count; at++)
        {
            isWanted ||= keptHere(plan.threads[at]);
        }
        plan.recall = recall;
        plan.goOn = isWanted ? NO_ONE : left ? A_TURN : ALL;
        return here;
    };

    return {
        tell(open, wants){
            remotes = open;
            wallMs = executors.wall();
            wanted = wants;
        },
        decide, alone,
        sent: ()=>plan.count,
        sentTo: at=>plan.remotes[at].index,
        sentWho: at=>plan.threads[at],
        recalls: ()=>plan.recall,
        goOn: ()=>plan.goOn,
        isAwaiting: ()=>isAwaiting,
        begins(){
            isAwaiting = false;
        },
        asks(pinned){
            const asked = asks[pinned ? 1 : 0];
            asks[pinned ? 1 : 0] = 0;
            return asked;
        },
        allowed(thread, index){
            tellBeside();
            return allowedOn(thread, index);
        },
        kept(thread){
            tellBeside();
            wallMs = executors.wall();
            return keptHere(thread);
        },
        waitsHere(thread, visitor){
            tellBeside();
            return waitsHere(thread, visitor);
        },
        stays: ()=>staying?.seat?.place ?? 0,
        staying: ()=>staying,
        nobodyStays(){
            staying = null;
        },
        startsOn(thread){
            const home = homeOf(thread);
            const free = remotes.filter(remote=>home !== -1 && !remote.busy()
                && remote.index !== tradeWanted && allowedOn(thread, remote.index));
            return (free.find(remote=>remote.index === home) ?? free[0])?.index ?? 0;
        },
        tookTurns(thread, turns){
            wallMs = executors.wall();
            thread.coupled = coupledNow(thread) * 0.75 + (turns ? 0.25 : 0);
            thread.coupledAt = wallMs;
        },
        playedBy,
        plays(index, processor){
            played[index] = processor;
        },
        trades(index){
            tradeWanted = index;
        },
        lives(thread, index){
            dweller = thread;
            dwellsOn = index;
        },
        isOut(index, thread){
            const at = placed.findIndex(one=>one.index === index);
            at >= 0 && removeAt(placed, at);
            thread !== null && placed.push({ index, thread });
        },
        leaves(){},
        close(){},
    };
}
