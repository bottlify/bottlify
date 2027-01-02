/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { oneExecutorCpu } from './cpu.fixture.js';
import { NEED_RULE } from './executor-need.js';
import { createSwitcher } from './switch.js';
import { ThreadState } from './thread-state.js';

/** Relative priorities a program sets, the two pinned ones among them. */
const PRIORITIES = [-15, -2, -1, 0, 0, 0, 1, 2, 15];
const MASKS = [undefined, 1, 2, 3, 4, 6];

/**
 * A seeded program of threads made, ended, blocked, woken, suspended, held in host calls, given
 * priorities and processors, both in their slices and between them, on a virtual clock.
 *
 * @param {(options: any) => any} schedule  makes the scheduler
 * @param {() => number} draw  numbers from 0 to 1, by a seed
 * @param {{ executors: number, ends: boolean, timed: boolean, turns?: number, byNeed?: boolean,
 *     calls?: boolean, pins?: boolean, holds?: number }} how  `byNeed`: an executor more is opened
 *     by need, as in a run; `calls`: threads call the host each at a rate of its own, work for
 *     long stretches, and the executors open as they are asked for and are let go; `pins`: threads
 *     of one priority, some for the first processor or one that does not open; `holds`: how long,
 *     in ms, one let go on keeps its executor while another waits; `ends`: threads end; `timed`:
 *     quanta are host time, as in a run, not instructions alone
 * @returns {{ picks: string[], did: Record<string, number>, sched: any }}  whose slice each was,
 *     where, how many could run at it, and each stop; and how often each thing was done
 */
export function runProgram(schedule, draw, { executors, ends, timed, turns = 400,
    byNeed = false, calls: busy = false, pins = false, holds = 5 })
{
    const below = (/** @type {number} */ n)=>Math.floor(draw() * n);
    let wall = 0;
    /** @type {string[]} */
    const picks = [];
    /** @type {Record<string, number>} */
    const did = {};
    /** @type {any[]} */
    const made = [];
    /** Each other executor's slice: until when, and whose. */
    const slices = Array.from({ length: executors - 1 }, ()=>({ end: Infinity, from: 0,
        thread: /** @type {any} */ (null) }));
    const remotes = slices.map((slice, at)=>({ index: at + 1, busy: ()=>slice.end !== Infinity,
        ending: ()=>false, retiredSoFar: ()=>0,
        start: ()=>{
            slice.from = wall;
            slice.end = wall + 0.25 * (1 + below(6));
            slice.thread = made.find(thread=>thread.state === ThreadState.RUNNING
                && thread !== sched.current() && !slices.some(other=>other !== slice
                    && other.end !== Infinity && other.thread === thread));
            picks.push(`e${at + 1} ${slice.thread.name}`);
        },
        step: (/** @type {(reply: () => void) => void} */ answering)=>{
            if (wall < slice.end)
            {
                // A call of its thread's, which may wake one of this executor's.
                if (busy && answering !== undefined && below(16) === 0)
                {
                    answering(()=>act(slice.thread));
                }
                // A look takes time: a turn that only looks comes to the slice's end.
                wall += 1 / 64;
                return null;
            }
            // One let go on keeps its thread, for a turn or until somebody wants it.
            if (busy && (goes === 'goOn true' || goes === 'hold' && wall - slice.from < holds)
                && slice.thread.state === ThreadState.RUNNING && below(64) !== 0)
            {
                slice.end = wall + 0.25 * (1 + below(6));
                slice.thread.crossings += rateOf(slice.thread);
                return null;
            }
            slice.end = Infinity;
            slice.thread.crossings += busy ? rateOf(slice.thread) : 0;
            return { instructions: 1 + below(5000), fault: null };
        } }));
    /** How often each thread calls the host, by a millisecond. @param {any} thread */
    const rateOf = thread=>[0, 1, 40, 4000][made.indexOf(thread) % 4];
    /** The executors open now, and when each asked for will be. */
    const open = busy ? [] : pins ? remotes.slice(0, -1) : [...remotes];
    /** @type {Map<number, number>} */
    const opening = new Map();
    const openNow = ()=>{
        for (const [index, at] of opening)
        {
            if (wall >= at)
            {
                opening.delete(index);
                open.push(remotes[index - 1]);
                open.sort((one, other)=>one.index - other.index);
                picks.push(`open ${index}`);
            }
        }
        return open;
    };
    /** Who is let go on past its slice, said where it changes. */
    let goes = '';
    const says = (/** @type {string} */ what)=>{
        what !== goes && picks.push(what);
        goes = what;
    };
    const bell = { rung: ()=>0, goOn: (/** @type {boolean} */ on)=>says(`goOn ${on}`),
        hold: ()=>says('hold'),
        wait: (/** @type {number} */ seen, /** @type {number} */ ms)=>{
            wall = Math.min(wall + ms, ...slices.map(slice=>slice.end));
        } };
    const make = ()=>{
        const thread = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000,
            name: `t${made.length}` });
        made.push(thread);
        return thread;
    };
    /** Something done to a thread, by the program or by the host. @param {any} self  who runs */
    const act = self=>{
        const live = made.filter(thread=>thread.state !== ThreadState.TERMINATED);
        const thread = below(3) === 0 && self ? self : live[below(live.length)];
        // In a quiet stretch nobody is woken but by a deadline, and who computes goes on.
        const quiet = busy && Math.floor(wall / 200) % 2 === 1;
        const what = quiet ? ['block', 'priority', 'answer', 'resume', 'wake'][below(5)]
            : ['block', 'block', 'wake', 'wake', 'wake', 'suspend', 'resume', 'resume',
                'priority', 'mask', 'host', 'answer', 'answer', 'end', 'make', 'freeze', 'thaw',
            ][below(17)];
        const draws = [below(PRIORITIES.length), below(MASKS.length), below(4), below(8)];
        if (thread === undefined)
        {
            make();
            return;
        }
        // A thread waits by its own call alone; one that is held or stopped makes none.
        const calls = thread === self && thread.state === ThreadState.RUNNING;
        did[what] = (did[what] ?? 0) + 1;
        const fills = busy && made.indexOf(thread) === 2;
        if (what === 'block' && calls && !thread.awaitingHost && !fills)
        {
            sched.block(thread, 'a wait', draws[2] === 0 ? undefined
                : { deadline: wall + draws[3] / 2, yields: draws[2] === 1 });
        }
        else if (what === 'wake')
        {
            sched.wake(thread);
        }
        else if (what === 'suspend' || what === 'resume' || what === 'freeze' || what === 'thaw')
        {
            sched[what](thread);
        }
        else if (what === 'priority')
        {
            thread.priority = pins ? 0 : PRIORITIES[draws[0]];
        }
        else if (what === 'mask' && executors > 1)
        {
            // The first processor or the last, whose executor does not open.
            thread.affinityMask = pins ? [undefined, 1 | 1 << executors - 1][draws[1] % 2]
                : MASKS[draws[1]];
        }
        else if (what === 'host' && calls)
        {
            thread.awaitingHost = true;
        }
        else if (what === 'answer')
        {
            thread.awaitingHost = false;
        }
        else if (what === 'end' && ends && live.length > 3)
        {
            sched.terminate(thread, 0);
        }
        else if (what === 'make' && live.length < 12)
        {
            make();
        }
    };
    /** Told of each call into the host, as the scheduler asked to be (`beforeTrap`), and once it
     * is answered. */
    let crossing = /** @type {(() => void) | null} */ (null);
    let crossed = /** @type {(() => void) | null} */ (null);
    const slice = { stopped: false };
    const noteCrossing = (/** @type {() => void} */ told, /** @type {() => void} */ after)=>{
        crossing = told;
        crossed = after;
    };
    const stop = ()=>{
        slice.stopped = true;
        picks.push('stopped');
    };
    /** @type {any} */
    const cpu = { ...oneExecutorCpu, beforeTrap: noteCrossing, stop,
        captureContext: ()=>({ saved: true }), restoreContext(){},
        newContext: (/** @type {any} */ { entry, stackTop })=>({ eip: entry, esp: stackTop }),
        processors: ()=>executors, executorsByNeed: ()=>byNeed,
        runSlice: (/** @type {number} */ asked)=>{
            const self = sched.current();
            picks.push(`e0 ${self.name} of ${sched.readyCount()} ${sched.threadReady()}`);
            slice.stopped = false;
            // Calls into the host, some long: the scheduler ends the slice at one of them.
            for (let calls = below(3) * 200; calls > 0 && !slice.stopped; calls--)
            {
                wall += 1 / 512;
                crossing?.();
                crossed?.();
            }
            // Some of its slices are long, as a game's of one thread ready are.
            wall += 0.125 * (1 + below(16)) * (busy && below(4) === 0 ? 16 : 1);
            self.crossings += busy ? rateOf(self) : 0;
            for (let acts = below(4); acts > 0 && sched.current() === self; acts--)
            {
                act(self);
                crossed?.();
            }
            return 1 + below(asked);
        },
        ...busy && { canOpen: (/** @type {number} */ index)=>index < executors, wantExecutor: (/** @type {number} */ index)=>{
            if (index >= executors)
            {
                return false;
            }
            picks.push(`asks ${index}`);
            opening.has(index) || opening.set(index, wall + 2);
            return true;
        },
        releaseExecutor: (/** @type {number} */ index)=>{
            const at = open.findIndex(one=>one.index === index);
            picks.push(`lets ${index} go`);
            return at >= 0 && open.splice(at, 1).length > 0;
        } },
        ...executors > 1 && { executors: openNow, executorBell: ()=>bell,
            onExecutor: (/** @type {number} */ index, /** @type {() => void} */ run)=>run() } };
    const sched = schedule({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        starvation: 12, wall: ()=>wall, now: ()=>wall, readyChanged(){},
        ...busy && { needRule: { ...NEED_RULE, windowMs: 40 } },
        ...timed && { turnMs: 0.25, quantumMs: 3, leadMs: 5, boostMs: 4 },
        skipTo: (/** @type {number} */ deadline)=>{
            const skipped = Math.max(0, deadline - wall);
            wall += skipped;
            return skipped > 0;
        } });
    for (let at = 0; at < 6; at++)
    {
        make();
    }
    for (let turn = 0; turn < turns; turn++)
    {
        const { ran } = sched.runOnce();
        picks.push(`turn ${ran?.name ?? '-'}`);
        for (let acts = ran === null ? 3 : below(2); acts > 0; acts--)
        {
            act(null);
        }
        wall += 0.125;
    }
    return { picks, did, sched };
}
