/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from '../../../system/byte-run.fixture.js';
import {
    SCHEDULER_COUNTERS, SCHEDULER_COUNTING, SLOW_SLICE_COLUMNS, THREAD_COLUMNS, THREAD_STATES,
    ThreadState,
    absolutePriority, createScheduler,
} from './threads.js';
import { createMemory, createTableMemory, openTable } from '@bottlify/cellar';
import { createSwitcher } from './switch.js';
import { createSyncObjects } from './sync.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { random as drawn } from '../../../../../cork/src/testing/sequences.js';
import { oneExecutorCpu, scheduled, schedulerTables } from './cpu.fixture.js';

/**
 * A cpu whose slices retire a fixed number of instructions, so scheduling can
 * be tested without an engine. The switch primitive is the real one.
 *
 * @param {number} [perSlice]
 */
function fakeCpu(perSlice = 1000){
    /** @type {number[]} */
    const restored = [];
    return {
        ...oneExecutorCpu,
        restored,
        captureContext: ()=>({ saved: true }),
        /** @param {any} context @param {number} threadBase */
        restoreContext: (context, threadBase)=>restored.push(threadBase),
        /** @param {{ entry: number, stackTop: number }} options */
        newContext: ({ entry, stackTop })=>({ eip: entry, esp: stackTop }),
        /** @param {number} max */
        runSlice: max=>Math.min(max, perSlice),
    };
}

/** @param {number} [perSlice] */
function scheduler(perSlice){
    const cpu = fakeCpu(perSlice);
    const switcher = createSwitcher({ cpu });
    return { cpu, sched: scheduled({ cpu, switcher, quantum: 5000 }) };
}

test('the processor time asked for during a slice has the slice\'s own part in it', ()=>{
    // Wine's kernelbase process.c, test_QueryProcessCycleTime: two calls in a row, rising.
    let wall = 100;
    /** @type {[number, number, number][]} */
    const seen = [];
    const cpu = { ...fakeCpu(), runSlice: (/** @type {number} */ max)=>{
        for (let call = 0; call < 2; call++)
        {
            wall += 2;
            seen.push([sched.cpuMs(), sched.cpuMs(first), sched.cpuMs(second)]);
        }
        return Math.min(max, 1000);
    } };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        wall: ()=>wall });
    const [first, second] = [1, 2].map(entry=>sched.create(
        { entry, stackTop: 0x1000, tebAddress: 0xa000 }));
    sched.runOnce();
    sched.runOnce();
    assert.deepEqual(seen, [[2, 2, 0], [4, 4, 0], [6, 4, 2], [8, 4, 4]]);
    assert.deepEqual([sched.cpuMs(), sched.cpuMs(first), sched.cpuMs(second)], [8, 4, 4]);
});

test('the host time told is of the thread that runs, and of none between turns', ()=>{
    /** @type {any} */
    let sched = null;
    const cpu = { ...fakeCpu(), runSlice: (/** @type {number} */ max)=>{
        sched.noteHostTime(sched.current().name === 'first' ? 3 : 5);
        return max;
    } };
    sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000 });
    const [first, second] = ['first', 'second'].map((name, at)=>sched.create(
        { entry: at + 1, stackTop: 2, tebAddress: 0xa000, name }));
    sched.noteHostTime(100);
    sched.runOnce();
    sched.runOnce();
    assert.deepEqual([first.hostTotal, second.hostTotal], [3, 5]);
    assert.match(sched.diagnostics().byThread, /first .* h3.*second .* h5/);
});

test('a thread woken by a call starts on an executor that idles as the call ends, not at the'
    + ' turn\'s end', ()=>{
    const { cpu, remote, wakes } = wakingTurn();
    const { sched, main, worker } = wakes();
    /** @type {number | null} */
    let there = null;
    cpu.runSlice = (/** @type {number} */ max)=>{
        cpu.call(()=>{
            sched.wake(worker);
            assert.equal(sched.processorOf(worker), 0, 'not amid the call');
        });
        there = sched.processorOf(worker);
        assert.equal(worker.state, ThreadState.RUNNING);
        assert.equal(main.state, ThreadState.RUNNING, 'and its waker runs on');
        assert.equal(sched.current(), main);
        return max;
    };
    assert.equal(sched.runOnce().ran, main);
    assert.equal(there, 1);
    assert.equal(remote.started, 1);
    assert.equal(cpu.stops, 0, 'in the same turn');
});

test('a thread started as a call ends is not told to the guest as one that waits to run', ()=>{
    /** @type {number[]} */
    const told = [];
    const { cpu, wakes } = wakingTurn({ readyChanged: (/** @type {number} */ count)=>
        told.push(count) });
    const { sched, worker } = wakes();
    cpu.runSlice = (/** @type {number} */ max)=>{
        cpu.call(()=>sched.wake(worker));
        assert.equal(told.at(-1), 0, 'the polls the waker makes next stay in the guest');
        return max;
    };
    sched.runOnce();
    assert.ok(told.includes(1), 'it was, till it started');
});

test('a turn ends for a thread its call stopped on another executor: the run loop looks', ()=>{
    // A program ended by a thread there: its other thread ran on here for a long turn, its handles
    // closed. One whose wait ended before its slice was taken goes on there at once instead.
    for (const [stopped, woken, stops] of [[true, false, 1], [true, true, 0], [false, false, 0]])
    {
        const { cpu, remote, wakes } = wakingTurn({ soloQuantum: 1_000_000 });
        const { sched, main, worker } = wakes();
        sched.wake(worker);
        sched.runOnce();
        assert.equal(sched.processorOf(worker), 1);
        remote.step = ()=>{
            if (remote.started !== 1)
            {
                return null;
            }
            remote.started = 0;
            worker.stoodWoken = woken;
            return { instructions: 1000, fault: null, stopped };
        };
        cpu.runSlice = (/** @type {number} */ max)=>{
            cpu.stops = 0;
            cpu.ring();
            cpu.call(()=>{});
            remote.step = ()=>null;
            assert.equal(cpu.stops, stops, `stopped ${stopped}, woken ${woken}`);
            assert.equal(sched.processorOf(worker), stops === 1 ? 0 : 1);
            assert.equal(sched.current(), main);
            return max;
        };
        sched.runOnce();
    }
});

test('a woken thread the turn would not send away is not sent as the call ends', ()=>{
    for (const [why, held] of /** @type {[string, (at: any) => void][]} */ ([
        ['kept here for its calls', ({ worker })=>Object.assign(worker,
            { crossSeen: true, instructions: 1e9, crossRate: 1 / 100 })],
        ['suspended', ({ sched, worker })=>sched.suspend(worker)],
        ['every other executor busy', ({ remote })=>{
            remote.started = 1;
        }]]))
    {
        const { cpu, remote, wakes } = wakingTurn();
        const { sched, worker } = wakes();
        held({ sched, worker, remote });
        const before = remote.started;
        cpu.runSlice = (/** @type {number} */ max)=>{
            cpu.call(()=>sched.wake(worker));
            assert.equal(sched.processorOf(worker), 0, why);
            assert.equal(remote.started, before, why);
            return max;
        };
        sched.runOnce();
    }
});

/**
 * A main thread that hands jobs to workers by its calls, on a virtual clock where a ms is 100 000
 * instructions: each worker sleeps until handed one, and takes them in turn. `atOnce` false: a
 * wake ends the turn instead, once the loop the main thread runs next is left, at its next call.
 * @param {() => number} draw @param {{ executors: number, workers: number, atOnce: boolean }} how
 */
function handingJobs(draw, { executors, workers, atOnce }){
    const PER_MS = 100_000;
    const JOBS = 236;
    let wall = 0;
    /** @type {(crossing: boolean) => void} */
    let before = ()=>{};
    let after = ()=>{};
    /** @type {any[]} */
    const slices = Array.from({ length: executors - 1 }, ()=>({ thread: null, end: Infinity }));
    /** Each worker's jobs: when each was given, and begun; the work left of the one it does. */
    const jobs = new Map();
    const begin = (/** @type {any} */ thread)=>{
        const own = jobs.get(thread);
        if (own.left === 0)
        {
            own.begun.push(wall);
            own.left = own.work[own.begun.length - 1];
        }
        return own;
    };
    /** `thread` worked `ms`, up to now; it sleeps when no job is left. */
    const worked = (/** @type {any} */ thread, /** @type {number} */ ms)=>{
        const own = jobs.get(thread);
        own.left = Math.max(0, own.left - ms);
        if (own.left < 1e-9)
        {
            own.left = 0;
            if (own.begun.length === own.given.length)
            {
                sched.block(thread, 'a job');
            }
        }
    };
    const remotes = slices.map((slice, at)=>({ index: at + 1, busy: ()=>slice.thread !== null,
        ending: ()=>false, retiredSoFar: ()=>0,
        start: ()=>{
            slice.thread = [...jobs.keys()].find(thread=>thread.state === ThreadState.RUNNING
                && thread !== sched.current() && !slices.some(other=>other.thread === thread));
            slice.ms = Math.min(0.25, begin(slice.thread).left);
            slice.end = wall + slice.ms;
        },
        step: ()=>{
            if (wall < slice.end)
            {
                return null;
            }
            ended++;
            worked(slice.thread, slice.ms);
            slice.thread = null;
            slice.end = Infinity;
            return { instructions: Math.round(slice.ms * PER_MS), fault: null };
        } }));
    /** Slices ended elsewhere: each rings, and is taken at this executor's next call. */
    let ended = 0;
    const rung = ()=>ended + slices.filter(({ end })=>end <= wall).length;
    const bell = { rung, goOn(){}, hold(){},
        wait: (/** @type {number} */ seen, /** @type {number} */ ms)=>{
            wall = Math.min(wall + ms, ...slices.map(slice=>slice.end));
        } };
    let mainMs = 0;
    let handed = 0;
    let mainLeft = 0;
    /** @type {any} */
    const cpu = { ...fakeCpu(Infinity), executors: ()=>remotes, executorBell: ()=>bell,
        processors: ()=>executors,
        onExecutor: (/** @type {number} */ index, /** @type {() => void} */ run)=>run(),
        beforeTrap: (/** @type {any} */ asked, /** @type {() => void} */ told)=>{
            before = asked;
            after = atOnce ? told : ()=>{
                slice.ends = true;
            };
        } };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 100_000,
        soloQuantum: 1_000_000, turnMs: 0.25, quantumMs: 5, boostMs: 62.5, wall: ()=>wall,
        now: ()=>wall });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    for (let at = 0; at < workers; at++)
    {
        const thread = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000 + at * 0x1000,
            name: `worker-${at}` });
        thread.priority = Math.floor(draw() * 3) - 1;
        jobs.set(thread, { given: [], begun: [], work: [], left: 0 });
        sched.block(thread, 'a job');
    }
    // The program, drawn whole before it runs: both ways have the same one.
    const plan = Array.from({ length: JOBS }, ()=>({ after: 0.02 + draw() * 0.6,
        to: Math.floor(draw() * workers), work: 0.01 + draw() * 0.3 }));
    const slice = { stopped: false, ends: false };
    cpu.stop = ()=>{
        slice.stopped = true;
    };
    cpu.runSlice = (/** @type {number} */ asked)=>{
        const thread = sched.current();
        const most = asked / PER_MS;
        const began = wall;
        slice.stopped = false;
        if (thread !== main)
        {
            const ms = Math.min(most, begin(thread).left);
            wall += ms;
            worked(thread, ms);
            return Math.round(ms * PER_MS);
        }
        while (!slice.stopped && wall - began < most - 1e-9 && handed < JOBS)
        {
            mainLeft ||= plan[handed].after;
            // An executor whose slice ends asks at once, at a back edge (`interruptProcess`).
            const next = Math.min(...slices.map(({ end })=>end)) - wall;
            const ms = Math.min(mainLeft, most - (wall - began), next > 0 ? next : Infinity);
            wall += ms;
            mainMs += ms;
            mainLeft = mainLeft - ms < 1e-9 ? 0 : mainLeft - ms;
            if (slices.some(({ end })=>end <= wall))
            {
                before(false);
                after();
            }
            if (mainLeft === 0 && slice.ends)
            {
                slice.ends = false;
                mainLeft = 1e-6;
                break;
            }
            if (mainLeft === 0)
            {
                const worker = [...jobs.keys()][plan[handed].to];
                const own = jobs.get(worker);
                own.work.push(plan[handed].work);
                own.given.push(wall);
                handed++;
                // Calls enough to stay on this executor (`HOST_BOUND`), as a renderer does.
                for (let calls = 0; calls < 10; calls++)
                {
                    before(true);
                }
                sched.wake(worker);
                after();
            }
        }
        if (handed === JOBS)
        {
            sched.block(main, 'the end');
        }
        return Math.max(1, Math.round((wall - began) * PER_MS));
    };
    const done = ()=>handed === JOBS && [...jobs.keys()].every(thread=>
        thread.state === ThreadState.BLOCKED);
    for (let turn = 0; !done(); turn++)
    {
        assert.ok(turn < 100_000, 'the jobs come to an end');
        sched.runOnce();
    }
    const stood = [...jobs.values()].flatMap(({ given, begun })=>
        given.map((/** @type {number} */ at, /** @type {number} */ job)=>begun[job] - at));
    return { stood, mainMs, wall, orders: [...jobs.values()].map(({ begun })=>begun.length) };
}

for (const executors of [2, 3])
{
    test(`threads started as the call that woke them ends do what they did at the turn's end, no`
        + ` later: ${executors} executors`, t=>{
        const all = { at: 0, turn: 0, jobs: 0, wall: 0 };
        for (let seed = 1; seed <= 40; seed++)
        {
            const workers = 1 + seed % 4;
            const atOnce = handingJobs(drawn(seed), { executors, workers, atOnce: true });
            const atTurn = handingJobs(drawn(seed), { executors, workers, atOnce: false });
            const sum = (/** @type {number[]} */ of)=>of.reduce((a, b)=>a + b, 0);
            assert.deepEqual(atOnce.orders, atTurn.orders, `seed ${seed}: every job done`);
            assert.ok(Math.abs(atOnce.mainMs - atTurn.mainMs) < 0.01, `seed ${seed}: main's work`);
            assert.ok(sum(atOnce.stood) <= sum(atTurn.stood) + 1e-6, `seed ${seed}: jobs stood ${
                sum(atOnce.stood)} ms for ${sum(atTurn.stood)}`);
            const longest = Math.max(...atOnce.stood);
            assert.ok(longest <= 2 && longest <= Math.max(...atTurn.stood) + 0.5, `seed ${
                seed}: one`
                + ` stood ${longest} ms for ${Math.max(...atTurn.stood)}`);
            all.wall += atOnce.wall - atTurn.wall;
            all.at += sum(atOnce.stood);
            all.turn += sum(atTurn.stood);
            all.jobs += atOnce.stood.length;
        }
        t.diagnostic(`a job stood ${(all.at * 1000 / all.jobs).toFixed(0)} us for ${
            (all.turn * 1000 / all.jobs).toFixed(0)}`);
        assert.ok(all.at < all.turn / 2, 'by far less');
        assert.ok(all.wall <= 0, `the programs took ${all.wall} ms more`);
    });
}

test('an executor a thread works on is not closed, though the process\'s own runs nobody', ()=>{
    for (const [ms, closed] of [[40, 0], [0.05, 1]])
    {
        const { cpu } = twoExecutors();
        const [remote] = cpu.executors();
        let wall = 0;
        let released = 0;
        cpu.releaseExecutor = ()=>{
            released++;
            return false;
        };
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            wall: ()=>wall, now: ()=>wall });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const sound = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'sound' });
        sound.home = 1;
        remote.step = ()=>{
            if (remote.started === 0)
            {
                return null;
            }
            remote.started = 0;
            wall += ms;
            sched.block(sound, 'a buffer');
            return { instructions: 1000, fault: null };
        };
        // Both wait nearly all the time: they are never busy at once, nor does one stand ready.
        for (let round = 0; round < 2000; round++)
        {
            sched.runOnce();
            sched.block(main, 'a frame');
            sched.wake(sound);
            sched.wake(main);
            sched.runOnce();
            sched.lookAtNeed();
            wall += 100;
        }
        assert.equal(Math.min(released, 1), closed, `${ms} ms of work a tenth of a second`);
    }
});

test('a woken thread\'s wait to run is counted where it ran, once a wake', ()=>{
    const { cpu } = twoExecutors();
    const [remote] = cpu.executors();
    remote.step = ()=>{
        if (remote.started === 0)
        {
            return null;
        }
        remote.started = 0;
        return { instructions: 1000, fault: null };
    };
    let clock = 0;
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        wall: ()=>clock });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    sched.block(worker, 'a job');
    sched.runOnce();
    assert.equal(sched.diagnostics().wakes.here.count, 0, 'a new thread is not a woken one');
    // Woken in main's slice, a fifth of a millisecond before its end: given away in the next turn.
    cpu.runSlice = (/** @type {number} */ max)=>{
        if (sched.current() === main && worker.state === ThreadState.BLOCKED)
        {
            sched.wake(worker);
            clock += 0.2;
        }
        return max;
    };
    sched.runOnce();
    assert.equal(remote.started, 0);
    sched.runOnce();
    const { wakes } = sched.diagnostics();
    assert.equal(wakes.here.count, 0);
    assert.equal(wakes.elsewhere.count, 1);
    assert.ok(Math.abs(wakes.elsewhere.ms - 0.2) < 1e-9);
    assert.equal(wakes.elsewhere.under[wakes.boundsUs.indexOf(250)], 1);
    sched.runOnce();
    assert.equal(sched.diagnostics().wakes.elsewhere.count, 1, 'its next slice is no wake');
});

test('a slice that calls the host in a loop moves the guest clock as it goes', ()=>{
    // A program waiting for its next frame reads the clock between calls into
    // the host; moved only between slices, the clock stood still for a whole
    // slice of them and the frame waited for the slice to end.
    /** @type {{ hook: ((crossing?: boolean) => boolean | void) | null }} */
    const trap = { hook: null };
    let refreshed = 0;
    const cpu = { ...fakeCpu(),
        beforeTrap: (/** @type {any} */ hook)=>{
            trap.hook = hook;
        },
        runSlice: (/** @type {number} */ max)=>{
            for (let call = 0; call < 640; call++)
            {
                trap.hook?.(true);
            }
            return max;
        } };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        refreshClock: ()=>refreshed++ });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    sched.runOnce();
    assert.equal(refreshed, 10, 'once every 64 crossings, inside the slice');
    trap.hook?.(false);
    assert.equal(refreshed, 10, 'an ask from another executor is no crossing of this thread');
});

test('another executor\'s thread calling the host in a loop moves the guest clock as it goes', ()=>{
    // Its asks keep this executor answering: no turn here ends, and the clock
    // moved only between turns stood still for the thread's whole slice.
    const { cpu } = twoExecutors();
    let refreshed = 0;
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        refreshClock: ()=>refreshed++ });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    const [remote] = cpu.executors();
    let calls = 0;
    remote.step = /** @type {any} */ ((/** @type {(reply: () => void) => void} */ around)=>{
        for (; calls < 640; calls++)
        {
            around(()=>{});
        }
        return null;
    });
    for (let turn = 0; turn < 4; turn++)
    {
        sched.runOnce();
    }
    assert.equal(calls, 640, 'the other executor\'s crossings were answered');
    assert.equal(refreshed, 10, 'once every 64 of them');
});

test('a created thread is ready but does not take the CPU', ()=>{
    const { cpu, sched } = scheduler();
    const thread = sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0x7000 });

    assert.equal(thread.state, ThreadState.READY);
    assert.equal(sched.current(), null, 'creating a thread does not switch to it');
    assert.deepEqual(cpu.restored, [], 'nothing was restored, so the CPU never moved');
});

test('threads take turns in order', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    const b = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });
    const c = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'c' });

    const order = [
        sched.runOnce().ran, sched.runOnce().ran, sched.runOnce().ran, sched.runOnce().ran,
    ];
    assert.deepEqual(order.map(t=>t.name), ['a', 'b', 'c', 'a'],
        'each turn goes to the thread that has waited longest');
    assert.equal(a.instructions, 2000, 'and each turn is charged to the thread that ran');
    assert.equal(b.instructions, 1000);
    assert.equal(c.instructions, 1000);
});

test('a slice that runs out inside an unbroken routine runs on to its end, on the same turn', ()=>{
    // The processor's EIP after each slice: the first ends inside the routine,
    // the next two still in it, the fourth past it; the next thread's slice
    // ends inside nothing.
    const cpu = fakeCpu(1000);
    const eips = [0x5010, 0x5020, 0x5030, 0x6000, 0x7000];
    /** @type {number[]} */
    const asked = [];
    const run = {
        ...cpu,
        eip: ()=>eips[Math.min(asked.length - 1, eips.length - 1)],
        /** @param {number} max */
        runSlice: max=>{
            asked.push(max);
            return Math.min(max, 1000);
        },
    };
    const sched = scheduled({ cpu: run, switcher: createSwitcher({ cpu: run }),
        quantum: 5000 });
    sched.atomicCode(0x9000, 0x10);
    sched.atomicCode(0x5000, 0x40);
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });

    assert.equal(sched.runOnce().ran?.name, 'a');
    assert.equal(asked.length, 4, 'the quantum, then three steps until EIP left the routine');
    assert.equal(asked[0], 5000);
    assert.ok(asked.slice(1).every(max=>max < 5000), 'each step a short one');
    assert.equal(a.instructions, 1000 + 3, 'and every step charged to the thread');
    assert.equal(sched.runOnce().ran?.name, 'b', 'then the next thread has its turn');
    assert.equal(asked.length, 5, 'whose slice ended outside any routine');
});

test('a thread that waits inside an unbroken routine is told from one between two calls', ()=>{
    // One that met a page of the program's not there stops inside, past the steps it is run on.
    let at = 0x5010;
    const cpu = { ...fakeCpu(), eip: ()=>at, captureContext: ()=>({ eip: at }) };
    const run = { ...cpu, runSlice: ()=>{
        at = sched.current()?.name === 'a' ? 0x5010 : 0x7000;
        return 1000;
    } };
    const sched = scheduled({ cpu: run, switcher: createSwitcher({ cpu: run }), quantum: 5000 });
    sched.atomicCode(0x5000, 0x40);
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });
    const outside = ()=>[0xa000, 0xb000].map(teb=>sched.standsOutside(teb));

    assert.equal(sched.runOnce().ran?.name, 'a');
    assert.equal(outside()[0], false, 'on the processor, inside');
    assert.equal(sched.runOnce().ran?.name, 'b');
    assert.deepEqual(outside(), [false, true], 'a put away inside, b on the processor outside');
});

test('every turn restores the incoming thread onto its own TEB', ()=>{
    const { cpu, sched } = scheduler();
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });

    sched.runOnce();
    sched.runOnce();
    sched.runOnce();

    assert.deepEqual(cpu.restored, [0xa000, 0xb000, 0xa000]);
});

test('a blocked thread does not get a turn until it is woken', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });

    sched.block(a, 'event 0x24');
    assert.equal(sched.runOnce().ran.name, 'b');
    assert.equal(sched.runOnce().ran.name, 'b', 'b keeps the CPU while a is blocked');

    assert.equal(sched.wake(a), true);
    assert.equal(sched.runOnce().ran.name, 'a');
    assert.equal(a.state, ThreadState.READY);
});

test('a resumed thread reports what it waited for and what it was answered', ()=>{
    // The call was logged as parked when it began, and its answer goes
    // straight into a register when the thread comes back; this is the one
    // place both are known.
    const cpu = { ...fakeCpu(), resumeContextAt: ()=>{} };
    /** @type {any[]} */
    const resumed = [];
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        onResume: (thread, reason, value)=>resumed.push([thread.name, reason, value]) });
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.block(a, 'any of event "#403c", event "#4040"');
    sched.wake(a);
    a.parkedReturn = 0x401000;
    a.waitResult = 1;
    sched.runOnce();
    assert.deepEqual(resumed, [['a', 'any of event "#403c", event "#4040"', 1]]);
});

test('what a parked call owes once its wait ends is done as the thread resumes, once', ()=>{
    // GetOverlappedResult's count: only the end of the wait knows it.
    const cpu = { ...fakeCpu(), resumeContextAt: ()=>{} };
    /** @type {number[]} */
    const resumes = [];
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        onResume: (thread, reason, value)=>resumes.push(value) });
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    let owed = 0;
    /** @type {number[]} */
    const answered = [];
    a.whenResumed = (/** @type {number} */ answer)=>{
        owed++;
        answered.push(answer);
        return 7;
    };
    sched.block(a, 'an event');
    sched.runOnce();
    assert.equal(owed, 0, 'not while it waits');
    sched.wake(a);
    a.parkedReturn = 0x401000;
    a.waitResult = 1;
    sched.runOnce();
    assert.equal(owed, 1, 'as it resumes');
    assert.deepEqual(answered, [1], 'given what the wait answered');
    assert.equal(resumes.at(-1), 7, 'and its answer is the call\'s');
    a.parkedReturn = 0x401000;
    sched.block(a, 'an event');
    sched.wake(a);
    sched.runOnce();
    assert.equal(owed, 1, 'and not at the next park');
});

test('waking a thread that is not blocked changes nothing', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000 });
    assert.equal(sched.wake(a), false);
});

test('an idle system is distinguishable from a busy one', ()=>{
    const { sched } = scheduler();
    const only = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000 });

    sched.block(only, 'a mutex nobody releases');
    const result = sched.runOnce();

    assert.equal(result.ran, null, 'no thread ran');
    assert.equal(result.instructions, 0);
    assert.deepEqual(sched.diagnostics().waiting, ['thread-1: a mutex nobody releases'],
        'and the snapshot says what everyone is waiting on, which is the shape of a deadlock');
});

test('a terminated thread stops being scheduled', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });

    sched.runOnce();
    sched.terminate(a, 0);

    assert.equal(sched.runOnce().ran.name, 'b');
    assert.equal(sched.runOnce().ran.name, 'b');
    assert.equal(a.exitCode, 0);
    assert.equal(sched.diagnostics().byState[ThreadState.TERMINATED], 1);
});

test('the quantum bounds a turn', ()=>{
    // A cpu that would happily run forever; the scheduler must ask for no more
    // than the quantum while another thread is ready, since that is the only
    // thing making turns fair.
    const { sched } = scheduler(1_000_000);
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000 });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000 });

    assert.equal(sched.runOnce().instructions, 5000, 'the slice is capped by the quantum');
});

test('a thread no other is ready beside gets a longer turn, until a deadline comes near', ()=>{
    let clock = 0;
    const cpu = fakeCpu(1_000_000);
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        soloQuantum: 40_000, now: ()=>clock });
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    const b = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });
    sched.block(b, 'an event nobody sets');

    assert.equal(sched.runOnce().instructions, 40_000, 'alone: the solo quantum');
    assert.equal(sched.runOnce().instructions, 40_000);
    sched.wake(b);
    assert.equal(sched.runOnce().instructions, 5000, 'b ready beside it: the quantum');
    assert.equal(sched.runOnce().instructions, 5000);

    // b waits with a deadline 10 ms off: a turn of a's keeps the quantum, so
    // the wait ends when it would have; 100 ms off, a's turn is a solo one.
    sched.block(b, 'a timed wait', { deadline: 10 });
    assert.equal(sched.runOnce().ran, a);
    assert.equal(sched.runOnce().instructions, 5000, 'a deadline near: the quantum');
    clock = 20;
    sched.runOnce();
    assert.equal(b.state, ThreadState.READY, 'the wait ended at its deadline');
    sched.block(b, 'a long timed wait', { deadline: 120 });
    sched.runOnce();
    assert.equal(sched.runOnce().instructions, 40_000, 'a deadline far off: the solo quantum');
    assert.equal(sched.diagnostics().overruns, 0, 'a solo turn is not an overrun');
});

test('among ready threads a turn lasts turnMs at the executor\'s rate: no less than a quantum,'
    + ' no more than a solo turn, and a quantum with a deadline near', ()=>{
    let wall = 0;
    let clock = 0;
    // Instructions the fake executor retires a host ms: fast code, then slow.
    let perMs = 3_000_000;
    const cpu = fakeCpu(Infinity);
    cpu.runSlice = max=>{
        wall += max / perMs;
        return max;
    };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        soloQuantum: 1_000_000, turnMs: 0.25, wall: ()=>wall, now: ()=>clock });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    const b = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });

    assert.equal(sched.runOnce().instructions, 5000, 'no rate yet: the quantum');
    assert.equal(sched.runOnce().instructions, 750_000, 'a quarter of a ms at 3 G a second');
    perMs = 10_000;
    for (let turn = 0; turn < 40; turn++)
    {
        sched.runOnce();
    }
    assert.equal(sched.runOnce().instructions, 5000, 'slow code: never below the quantum');
    perMs = 100_000_000;
    for (let turn = 0; turn < 40; turn++)
    {
        sched.runOnce();
    }
    assert.equal(sched.runOnce().instructions, 1_000_000, 'never above a solo turn');

    // b waits with a deadline half a ms off: the turns beside it keep the
    // quantum, so the wait ends when it would have.
    sched.block(b, 'a timed wait', { deadline: clock + 0.5 });
    assert.equal(sched.runOnce().instructions, 5000, 'a deadline near: the quantum');
});

/** Threads whose every turn is a quarter of a host ms, and a quantum of one. @param {any} [how] */
function quarters(how){
    let wall = 0;
    const cpu = fakeCpu(Infinity);
    /** What the running thread does in its turn. @type {(name: string) => void} */
    let during = ()=>{};
    /** @type {any} */
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000, turnMs: 0.25,
        quantumMs: 1, wall: ()=>wall, now: ()=>wall, ...how });
    cpu.runSlice = max=>{
        during(sched.current()?.name);
        wall += 0.25;
        return max;
    };
    const made = Object.fromEntries(['a', 'b', 'c', 'd'].map((name, at)=>[name,
        sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000 + at * 0x1000, name })]));
    return { sched, a: made.a, b: made.b, c: made.c, d: made.d, turns: (/** @type {number} */ count, act = during)=>{
        during = act;
        const ran = Array.from({ length: count }, ()=>sched.runOnce().ran.name).join('');
        during = ()=>{};
        return ran;
    } };
}

test('the time two threads could compute at once is counted, over the run and at its most', ()=>{
    const { sched, a, b, c, d, turns } = quarters();
    const said = ()=>sched.diagnostics().parallel;
    const ready = (/** @type {string} */ name)=>JSON.parse(sched.diagnostics().threadTimes)[name][2];
    sched.suspend(b);
    sched.block(c, 'an event');
    sched.block(d, 'an event');
    turns(4000);
    assert.deepEqual(said().ms, [1000, 0, 0, 0], 'a suspended thread asks for nothing');
    assert.equal(said().most, 0);
    // Two of them for two seconds, then alone again.
    sched.resume(b);
    turns(8000);
    assert.deepEqual(said().ms, [1000, 2000, 0, 0]);
    assert.equal(said().most, 2 / 5, 'two of five seconds');
    assert.equal(said().mostAt, 2, 'from the first slice');
    // The time is told 10 ms together, so a hundredth of a second may count to the next.
    const shares = (/** @type {string} */ what)=>{
        const each = said().shares.split(' ').map(Number);
        assert.equal(each.length, 3, what);
        [0, 100, 100].forEach((share, at)=>assert.ok(Math.abs(each[at] - share) <= 1,
            `${what}: ${each}`));
    };
    shares('second by second');
    assert.ok(Math.abs(ready('a') - 1000) <= 1 && Math.abs(ready('b') - 1000) <= 1,
        `each stood half of it: ${ready('a')}, ${ready('b')}`);
    sched.suspend(b);
    turns(40_000);
    assert.equal(said().most, 2 / 5, 'the most stays');
    shares('up to the last such second');
    // One that gives its turn away stands ready and asks for nothing.
    sched.wake(c);
    const before = said().ms[1];
    turns(400, name=>name === 'c' && sched.block(c, 'Sleep', { deadline: 0, yields: true }));
    assert.ok(said().ms[1] - before <= 1, `${said().ms[1] - before} ms beside a Sleep(0) loop`);
    assert.equal(a.state === ThreadState.TERMINATED, false);
});

test('one executor more is asked for by need, once it has lasted, or at once by a mask that names'
    + ' none open; and the report names it and a thread that spins', ()=>{
    /** @type {number[]} */
    const asked = [];
    /** @returns {number[]} */
    const all = ()=>asked;
    const withNeed = (/** @type {any} */ cpu)=>({ ...cpu, processors: ()=>3,
        executorsByNeed: ()=>true, canOpen: ()=>true, wantExecutor: (/** @type {number} */ index)=>{
            asked.push(index);
            return true;
        } });
    let wall = 0;
    const cpu = withNeed(fakeCpu(Infinity));
    cpu.runSlice = (/** @type {number} */ max)=>{
        wall += 0.25;
        return max;
    };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000, turnMs: 0.25,
        wall: ()=>wall, now: ()=>wall });
    const made = (/** @type {string} */ name)=>sched.create({ entry: 1, stackTop: 2,
        tebAddress: 0xa000, name });
    const run = (/** @type {number} */ ms)=>{
        for (let turn = 0; turn < ms * 4; turn++)
        {
            sched.runOnce();
        }
    };
    made('a');
    const b = made('b');
    run(100);
    assert.equal(asked.length, 0, 'two compute, for less than it takes');
    sched.block(b, 'an event');
    run(3000);
    sched.wake(b);
    run(100);
    assert.equal(asked.length, 0, 'counted afresh after a rest');
    run(400);
    assert.equal(asked.at(0), 1, 'within half a second');
    run(10_000);
    assert.ok(asked.every(index=>index === 1), 'no other while that one is on its way');
    const { changes, spun } = sched.diagnostics().executorNeed;
    assert.deepEqual(changes.map((/** @type {any} */ one)=>[one.index, one.opened]), [[1, true]]);
    assert.ok(changes[0].share >= 0.5 && changes[0].share <= 1, `${changes[0].share}`);
    assert.ok(changes[0].atMs > 3200 && changes[0].atMs < 3650, `${changes[0].atMs}`);
    assert.deepEqual(Object.keys(spun), ['a'], 'alone for whole windows, and never a call');
    // Bound to a processor whose executor is not open.
    const before = asked.length;
    const pinned = made('pinned');
    pinned.affinityMask = 4;
    run(1);
    assert.ok(all().slice(before).includes(2), `at once: ${asked.slice(before)}`);
});

test('a thread keeps its place among its equals until its quantum is used, however many turns'
    + ' that is', ()=>{
    const { sched, c, d, turns } = quarters();
    sched.block(c, 'an event');
    sched.block(d, 'an event');
    assert.equal(turns(12), 'aaaabbbbaaaa');
    const each = quarters({ quantumMs: undefined });
    assert.equal(each.turns(8), 'abcdabcd', 'with none, a turn is a whole quantum');
});

test('a thread back from a wait runs before its equals, those woken first before the later, and'
    + ' the one it passed goes on with the rest of its quantum', ()=>{
    const { sched, c, d, turns } = quarters();
    sched.block(c, 'an event');
    sched.block(d, 'an event');
    assert.equal(turns(1, ()=>{
        sched.wake(d);
        sched.wake(c);
    }), 'a');
    const waits = (/** @type {string} */ name)=>name === 'c' && sched.block(c, 'an event')
        || name === 'd' && sched.block(d, 'an event');
    assert.equal(turns(7, waits), 'dcaaabb', 'a had one turn of its four');
});

test('a quantum goes on through a wait, so a thread that waits often does not starve its equals',
    ()=>{
        const { sched, a, c, d, turns } = quarters();
        sched.block(c, 'an event');
        sched.block(d, 'an event');
        // a waits at the end of its every turn, for a time already come.
        assert.equal(turns(10, name=>{
            if (name === 'a')
            {
                sched.block(a, 'an event', { deadline: 0 });
            }
        }), 'aaaabbbbaa');
    });

test('a turn given away puts the thread behind its equals, its quantum whole again', ()=>{
    const { sched, a, d, turns } = quarters();
    sched.block(d, 'an event');
    assert.equal(turns(1, ()=>sched.block(a, 'Sleep', { deadline: 0.25, result: 0,
        yields: true })), 'a');
    assert.equal(turns(12), 'bbbbccccaaaa');
});

test('a thread woken during a turn that runs past a quantum ends it, as a woken thread\'s boost'
    + ' would; a quantum\'s turn it does not', ()=>{
    /**
     * Three threads, the third waiting; the running one lets it go in the
     * middle of its turn once the turns run long.
     *
     * @param {number | undefined} turnMs
     */
    const run = turnMs=>{
        let wall = 0;
        let stops = 0;
        /** @type {any} */
        let waiting = null;
        const cpu = fakeCpu(Infinity);
        /** @type {any} */
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            soloQuantum: 1_000_000, turnMs, wall: ()=>wall });
        cpu.runSlice = max=>{
            wall += max / 3_000_000;
            if (waiting !== null)
            {
                sched.wake(waiting);
                waiting = null;
            }
            return max;
        };
        Object.assign(cpu, { stop: ()=>stops++ });
        sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
        sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });
        const c = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'c' });
        sched.block(c, 'an event');
        sched.runOnce();
        const turn = sched.runOnce().instructions;
        waiting = c;
        sched.runOnce();
        return { turn, stops };
    };
    assert.deepEqual(run(0.25), { turn: 750_000, stops: 1 },
        'a long turn among ready threads, ended by the wake');
    assert.deepEqual(run(undefined), { turn: 5000, stops: 0 },
        'a quantum\'s turn: the woken thread waits for its end, as before');
});

test('a turn\'s instructions are what its own thread retires in turnMs, whatever the others\''
    + ' rate', ()=>{
    // One rate for all gave a thread polling an event 7.5 s of the processor beside its
    // loader's 1.8: the poll's code ran at a third of the loader's rate.
    let wall = 0;
    /** @type {any} */
    let sched = null;
    const cpu = fakeCpu(Infinity);
    cpu.runSlice = max=>{
        wall += max / (sched.current().name === 'loader' ? 3_000_000 : 1_000_000);
        return max;
    };
    sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        soloQuantum: 1_000_000, turnMs: 0.25, wall: ()=>wall });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'loader' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'poller' });
    for (let turn = 0; turn < 10; turn++)
    {
        sched.runOnce();
    }
    /** @type {Record<string, number>} */
    const turns = {};
    for (let turn = 0; turn < 2; turn++)
    {
        const { ran, instructions } = sched.runOnce();
        turns[ran.name] = Math.round(instructions / 1000);
    }
    assert.deepEqual(turns, { loader: 750, poller: 250 }, 'a quarter of a ms each');
});

test('a turn that calls the host ends at a deadline, and sizes the next by its own rate', ()=>{
    // Its turns ended by time had no rate: given the computing thread's, thirty times its own,
    // they ran past the deadline of a time-critical thread asleep, 5 ms each.
    let wall = 0;
    const turn = { stopped: false };
    let crossing = ()=>{};
    /** @type {any} */
    let sched = null;
    /** @type {number[]} */
    const asked = [];
    const cpu = { ...fakeCpu(),
        beforeTrap: (/** @type {() => void} */ hook)=>{
            crossing = hook;
        },
        stop: ()=>{
            turn.stopped = true;
        },
        runSlice: (/** @type {number} */ max)=>{
            if (sched.current().name === 'loader')
            {
                wall += max / 1_000_000;
                return max;
            }
            asked.push(max);
            const state = { done: 0 };
            turn.stopped = false;
            for (; state.done < max && !turn.stopped; state.done += 40)
            {
                wall += 0.002;
                crossing();
            }
            return state.done;
        } };
    sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 100_000,
        soloQuantum: 1_000_000, turnMs: 0.25, wall: ()=>wall, now: ()=>wall });
    const loader = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'loader' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'renderer' });
    const sound = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'sound' });
    sound.priority = 15;
    sched.block(sound, 'Sleep', { deadline: 100 });
    for (let round = 0; round < 6; round++)
    {
        sched.runOnce();
    }
    // Alone but for the sleeper: no thread is ready to end its turn for.
    sched.block(loader, 'an event');
    sched.block(sound, 'Sleep', { deadline: wall + 1 });
    asked.length = 0;
    const due = wall + 1;
    sched.runOnce();
    assert.ok(asked[0] < 25_000, `a ms of its own rate, not of the loader's (${asked[0]})`);
    assert.ok(wall < due + 0.13, `late by a look at most (${wall - due} ms)`);

    // A deadline set while it runs, sooner than its turn was sized for.
    sched.block(sound, 'Sleep', { deadline: Infinity });
    let set = false;
    const before = crossing;
    crossing = ()=>{
        if (!set)
        {
            set = true;
            sched.block(sound, 'Sleep', { deadline: wall + 0.5 });
        }
        before();
    };
    const from = wall;
    sched.runOnce();
    assert.ok(wall - from < 0.5 + 0.13, `ended at the deadline (${wall - from} ms)`);
});

test('a starved thread\'s one turn is not ended by its time', ()=>{
    // Raised once in four seconds, a thread that calls the host kept a quantum of it; cut to
    // turnMs it would wait sixteen times as long for the same work.
    let wall = 0;
    let stops = 0;
    let crossing = ()=>{};
    const cpu = { ...fakeCpu(),
        beforeTrap: (/** @type {() => void} */ hook)=>{
            crossing = hook;
        },
        stop: ()=>stops++,
        runSlice: (/** @type {number} */ max)=>{
            for (let call = 0; call < 1000; call++)
            {
                wall += 0.002;
                crossing();
            }
            return max;
        } };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        turnMs: 0.25, starvation: 1, wall: ()=>wall, now: ()=>wall });
    const low = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'low' });
    low.priority = -1;
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'busy' });
    assert.equal(sched.runOnce().ran.name, 'busy');
    stops = 0;
    assert.equal(sched.runOnce().ran.name, 'low', 'starved, it is raised');
    assert.equal(stops, 0);
});

test('a turn that calls the host in a loop ends once it has held the processor turnMs, where a'
    + ' thread its equal is ready', ()=>{
    // A quantum counted in instructions is no length for a thread that mostly calls: one
    // polling a mutex its loader held had 44 s of the processor against the loader's 0.4.
    /**
     * @param {{ turnMs?: number, priority?: number, readied?: boolean, starvation?: number }} how
     * @returns {number} the host ms the polling thread's turn took
     */
    const turn = ({ turnMs, priority = 0, readied = false, starvation = Infinity })=>{
        let wall = 0;
        const slice = { stopped: false };
        let crossing = ()=>{};
        /** @type {any} */
        let woken = null;
        const cpu = { ...fakeCpu(),
            beforeTrap: (/** @type {() => void} */ hook)=>{
                crossing = hook;
            },
            stop: ()=>{
                slice.stopped = true;
            } };
        /** @type {any} */
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 100_000,
            turnMs, starvation, wall: ()=>wall, now: ()=>wall });
        // Forty instructions and a call of 2 us, again and again.
        cpu.runSlice = max=>{
            slice.stopped = false;
            let done = 0;
            for (; done < max && !slice.stopped; done += 40)
            {
                if (woken !== null && done === 4000)
                {
                    sched.wake(woken);
                    woken = null;
                }
                wall += 0.002;
                crossing();
            }
            return done;
        };
        sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'poller' });
        const other = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'loader' });
        other.priority = priority;
        if (readied)
        {
            sched.block(other, 'an event');
            woken = other;
        }
        sched.runOnce();
        return wall;
    };
    assert.ok(turn({}) > 4.9, 'a quantum of instructions is five ms of calls');
    // Looked at every CROSSINGS_PER_CLOCK calls: 128 us here.
    const ended = turn({ turnMs: 0.25 });
    assert.ok(ended >= 0.25 && ended < 0.25 + 0.13, `ended by the clock (${ended} ms)`);
    assert.ok(turn({ turnMs: 0.25, readied: true }) < 0.6, 'and for one made ready during it');
    const alone = turn({ turnMs: 0.25, priority: -1 });
    assert.ok(alone >= 4 && alone < 4.13, 'not for a lower thread, which the next turn would pass'
        + ` over: that one ends as the host is due its look (${alone} ms)`);
    assert.ok(turn({ turnMs: 0.25, priority: -1, starvation: 1 }) < 1.2,
        'until that one has starved');
});

test('a thread parked on a host call is not a candidate for a turn', ()=>{
    // It is stopped on `hlt` with nothing of its own to run. Counted as ready it
    // gave the scheduler someone to hand a turn to for ever, so the branch below
    // -- the one that moves the clock to the next deadline -- was unreachable,
    // and every timed wait in the guest expired in host time instead.
    const cpu = fakeCpu();
    let clock = 0;
    const sched = scheduled({
        cpu,
        switcher: createSwitcher({ cpu }),
        now: ()=>clock,
        /** @param {number} deadline */
        skipTo: deadline=>{
            const jump = Math.max(0, deadline - clock);
            clock = deadline;
            return jump > 0;
        },
    });

    const waiter = sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'waiter' });
    const parked = sched.create({ entry: 0x3000, stackTop: 0x4000, tebAddress: 0, name: 'parked' });
    sched.block(waiter, 'a timed wait', { deadline: 50 });
    parked.awaitingHost = true;

    const turn = sched.runOnce();
    assert.equal(turn.ran?.name, 'waiter', 'the clock moved and the waiter woke');
    assert.equal(clock, 50, 'to exactly the deadline it was waiting for');
});

test('a thread a timed wait wakes, pinned to an executor still opening, is waited for -- not an'
    + ' idle machine', ()=>{
    // A process that narrows itself to processor 1 (SetProcessAffinityMask, as
    // Crysis's CPU detection does for each processor in turn) and sleeps: the
    // clock moved to its deadline, it woke wanting an executor that had not
    // opened yet, and the turn read as a machine with nothing left -- "every
    // thread ended without the process exiting".
    const opening = new Set();
    const cpu = { ...fakeCpu(), executors: ()=>[], processors: ()=>2,
        canOpen: (/** @type {number} */ index)=>index === 1,
        /** @param {number} index */
        wantExecutor: index=>{
            opening.add(index);
            return index === 1;
        } };
    let clock = 0;
    const sched = scheduled({
        cpu,
        switcher: createSwitcher({ cpu }),
        now: ()=>clock,
        /** @param {number} deadline */
        skipTo: deadline=>{
            const jump = Math.max(0, deadline - clock);
            clock = deadline;
            return jump > 0;
        },
    });
    const main = sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    main.affinityMask = 0b10;
    sched.block(main, 'Sleep', { deadline: 100 });

    const turn = sched.runOnce();
    assert.equal(clock, 100, 'the clock moved to the deadline');
    assert.equal(main.state, ThreadState.READY, 'and the sleeper woke');
    assert.equal(turn.ran, null, 'it does not run here');
    assert.equal(turn.elsewhere, true, 'the turn waits for its executor');
    assert.deepEqual([...opening], [1], 'which is opening');
    assert.match(sched.diagnostics().byThread, /^main 0 .* a2$/, 'the report names its processors');
});

test('a slice the engine ran past is counted, not assumed away', ()=>{
    // The quantum is how long one thread may hold the machine before anything
    // else -- another thread, a message, a frame -- gets a look, and nothing
    // checked that it was honoured. An engine that runs four times the
    // instructions asked for holds the machine four times as long and says
    // nothing about it, and the only symptom is a frame rate with no
    // explanation. So this cpu ignores the slice, the way one really can.
    let ran = 1000;
    let eip = 0x4242;
    const cpu = {
        ...fakeCpu(),
        // The slice moves the thread: it ends somewhere else than it began.
        runSlice: ()=>{
            eip = ran === 4200 ? 0x5000 : 0x4242;
            return ran;
        },
        eip: ()=>eip,
    };
    // Alone, the thread is given a solo turn: here the same bound, the overrun
    // counted against what was asked.
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        soloQuantum: 1000 });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });

    sched.runOnce();
    assert.equal(sched.diagnostics().overruns, 0, 'a slice that fits is not an overrun');

    ran = 4200;
    sched.runOnce();
    ran = 2500;
    sched.runOnce();

    const report = sched.diagnostics();
    assert.equal(report.overruns, 2);
    assert.equal(report.worstSlice, 4200, 'and the worst is what a frame actually paid for');
    assert.equal(report.worstSliceAt, 0x5000, 'and where it ended is named');
    assert.equal(report.worstSliceFrom, 0x4242, 'and where it began');
    assert.equal(report.worstSliceOn, 'main', 'on which thread');
});

test('the slices that held the machine longest are named, with where they ran', ()=>{
    // A slice within its instruction bound can still be a freeze: the count
    // says nothing about how long each instruction took. The host's clock does.
    let tick = 0;
    let cost = 1;
    let eip = 0x4000;
    const cpu = { ...fakeCpu(), runSlice: ()=>{
        tick += cost;
        eip += 0x10;
        return 500;
    }, eip: ()=>eip };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        wall: ()=>tick });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    sched.runOnce();
    assert.equal(sched.diagnostics().worstSliceMs, 0, 'a quick slice is not recorded');
    assert.equal(sched.diagnostics().slowSlices, '');
    cost = 120;
    sched.runOnce();
    cost = 300;
    sched.runOnce();
    cost = 1;
    sched.runOnce();
    const report = sched.diagnostics();
    assert.equal(report.worstSliceMs, 300);
    assert.equal(report.slowSlices,
        '300ms@121 500 main 0x4020->0x4030; 120ms@1 500 main 0x4010->0x4020',
        'longest first: when it began, the instructions, the thread, from where and to where');
    assert.equal(report.overruns, 0, 'none of them ran past its instruction bound');
});

test('a slice that held the thread past five milliseconds is told of as it ends, each one', ()=>{
    let tick = 0;
    let cost = 4.9;
    let eip = 0x4000;
    const cpu = { ...fakeCpu(), runSlice: ()=>{
        tick += cost;
        eip += 0x10;
        return 500;
    }, eip: ()=>eip };
    /** @type {any[]} */
    const told = [];
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        wall: ()=>tick, heldLong: (/** @type {any} */ thread, /** @type {number} */ ms,
            /** @type {number} */ instructions, /** @type {number} */ from)=>
            told.push([thread.name, Math.round(ms), instructions, from, tick]) });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    sched.runOnce();
    assert.equal(told.length, 0, 'a slice under it is not told of');
    cost = 6;
    sched.runOnce();
    cost = 20;
    sched.runOnce();
    assert.deepEqual(told.map(one=>one.slice(0, 4)), [['main', 6, 500, 0x4010],
        ['main', 20, 500, 0x4020]], 'whose, how long, what it retired, where it began');
    assert.ok(told[1][4] === tick, 'told at the slice\'s end');
});

test('the report says which thread the machine was spent on', ()=>{
    const cpu = { ...fakeCpu(), runSlice: ()=>100 };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000 });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    sched.create({ entry: 0x3000, stackTop: 0x4000, tebAddress: 0, name: 'worker' });

    // Round robin, so three turns give the first thread two of them. Totals
    // alone would say the machine ran 300 instructions and nothing about who.
    sched.runOnce();
    sched.runOnce();
    sched.runOnce();

    const byThread = sched.diagnostics().byThread;
    assert.match(byThread, /main 200/, 'the thread that ran twice is credited twice');
    assert.match(byThread, /worker 100/, 'and the one that ran once, once');
});

test('the report says how much of the last seconds each thread held the machine, and the most'
    + ' an executor of its own each would buy', ()=>{
    let tick = 0;
    /** Host ms the next slice takes, by thread in turn. */
    const costs = [30, 10];
    let turn = 0;
    const cpu = { ...fakeCpu(), runSlice: ()=>{
        tick += costs[turn++ % 2];
        return 100;
    } };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        wall: ()=>tick });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    sched.create({ entry: 0x3000, stackTop: 0x4000, tebAddress: 0, name: 'worker' });
    // Long before the window: a loading screen the window must not count.
    for (let slice = 0; slice < 10; slice++)
    {
        sched.runOnce();
    }
    // Then nothing until a second's start: the nine seconds of the window
    // before it are the loop waiting.
    tick = 60_000;
    for (let slice = 0; slice < 20; slice++)
    {
        sched.runOnce();
        tick += 2;
    }
    const report = sched.diagnostics();
    assert.equal(report.busyByThread, 'main 300ms 75% | worker 100ms 25%');
    assert.equal(report.busyInSlicesMs, 400);
    assert.equal(report.parallelBound, 1.33, 'the slices over the busiest thread\'s share');
    assert.equal(report.busyBetweenSlicesMs, 9000 + 19 * 2,
        'the wait inside the window and the loop\'s two ms between slices');
});

test('the report says where the guest ran, by page and weighted by the slice', ()=>{
    let at = 0x00401000;
    const cpu = { ...fakeCpu(), eip: ()=>at, runSlice: ()=>100 };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000 });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });

    sched.runOnce();
    sched.runOnce();
    // A different 64 KiB page, so the two are counted apart rather than summed.
    at = 0x00810000;
    sched.runOnce();

    assert.deepEqual(sched.pages(), { '0x400000': 200, '0x810000': 100 });
});

test('a deadline set later but sooner is the first to expire, and none expires early', ()=>{
    // The scan for expired waits runs only once the clock reaches the
    // soonest deadline known, so a deadline that arrives later but ends
    // sooner has to move that mark, and a wait that ends early must not
    // leave it pointing past a deadline that is still pending.
    let clock = 0;
    const cpu = fakeCpu();
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        now: ()=>clock });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    const late = sched.create({ entry: 0x3000, stackTop: 0x4000, tebAddress: 0, name: 'late' });
    const soon = sched.create({ entry: 0x5000, stackTop: 0x6000, tebAddress: 0, name: 'soon' });
    sched.block(late, 'a long wait', { deadline: 100 });
    sched.block(soon, 'a short wait', { deadline: 40 });

    clock = 39;
    sched.runOnce();
    assert.equal(soon.state, ThreadState.BLOCKED, 'not before its time');
    clock = 40;
    sched.runOnce();
    assert.notEqual(soon.state, ThreadState.BLOCKED, 'expired at its deadline');
    assert.equal(late.state, ThreadState.BLOCKED, 'the later one still waits');

    // The pending deadline ends early; a new, sooner one is set after it.
    sched.wake(late);
    const again = sched.create({ entry: 0x7000, stackTop: 0x8000, tebAddress: 0, name: 'again' });
    sched.block(again, 'another short wait', { deadline: 60 });
    clock = 60;
    sched.runOnce();
    assert.notEqual(again.state, ThreadState.BLOCKED, 'expired at its own deadline');
    assert.equal(sched.diagnostics().expiries, 2);
});

test('priority is composed as Windows composes it for a normal-class process', ()=>{
    assert.equal(absolutePriority(0), 8, 'THREAD_PRIORITY_NORMAL');
    assert.equal(absolutePriority(-2), 6, 'LOWEST');
    assert.equal(absolutePriority(-1), 7, 'BELOW_NORMAL');
    assert.equal(absolutePriority(1), 9, 'ABOVE_NORMAL');
    assert.equal(absolutePriority(2), 10, 'HIGHEST');
    assert.equal(absolutePriority(-15), 1, 'IDLE is pinned, not composed');
    assert.equal(absolutePriority(15), 15, 'TIME_CRITICAL likewise');
});

test('the highest-priority ready thread runs first, and equals keep their turns', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    const b = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });
    const feeder = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'feeder' });
    feeder.priority = 2;

    const order = [];
    for (let i = 0; i < 4; i++)
    {
        order.push(sched.runOnce().ran.name);
    }
    assert.deepEqual(order, ['feeder', 'feeder', 'feeder', 'feeder'],
        'a ready thread above the others is the only one that runs');
    assert.equal(a.instructions + b.instructions, 0);

    sched.block(feeder, 'the device has enough');
    order.length = 0;
    for (let i = 0; i < 3; i++)
    {
        order.push(sched.runOnce().ran.name);
    }
    assert.deepEqual(order, ['a', 'b', 'a'], 'the equals round-robin once it is out of the way');

    sched.wake(feeder);
    assert.equal(sched.runOnce().ran, feeder, 'and it is back in front the turn it wakes');
});

test('a thread starved by a busier, higher one gets a turn within the bound', ()=>{
    let clock = 0;
    const cpu = fakeCpu();
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        now: ()=>clock, starvation: 50 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const busy = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'busy' });
    busy.priority = 15;

    const order = [];
    for (let i = 0; i < 12; i++)
    {
        clock += 10;
        order.push(sched.runOnce().ran.name);
    }
    // Ready at 0, passed over until the clock reaches 50, run on that turn,
    // then the bound is measured again from when its turn ended.
    assert.deepEqual(order, ['busy', 'busy', 'busy', 'busy', 'main',
        'busy', 'busy', 'busy', 'busy', 'main', 'busy', 'busy']);
    assert.equal(main.boosts, 2, 'each of its turns was a boost');
    assert.equal(busy.boosts, 0);
    assert.equal(sched.diagnostics().boosts, 2);
    assert.equal(main.boosted, false, 'the boost lasts the one turn');
});

test('a thread that raises its priority mid-run is scheduled by it from the next turn', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    const b = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });

    assert.equal(sched.runOnce().ran, a);
    // What SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST) does.
    a.priority = 2;
    assert.equal(sched.runOnce().ran, a, 'not b, whose turn it would have been');
    assert.equal(sched.runOnce().ran, a);
    a.priority = -2;
    assert.equal(sched.runOnce().ran, b, 'and lowering it hands the machine over');
    assert.equal(sched.runOnce().ran, b);
});

test('a starved thread keeps its boost for boostMs of the processor, or until it waits', ()=>{
    // One turn of a quarter of a ms every four seconds: a thread that held a lock the main
    // thread polled with Sleep(0), a priority above it, did not finish 5 ms of work in 50 s.
    /** @param {number} [boostMs] */
    const machine = boostMs=>{
        const time = { now: 0 };
        const cpu = { ...fakeCpu(), runSlice: (/** @type {number} */ max)=>{
            time.now += 1;
            return max;
        } };
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
            boostMs, starvation: 10, wall: ()=>time.now, now: ()=>time.now });
        /** @param {string} name @param {number} priority */
        const add = (name, priority)=>{
            const thread = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name });
            thread.priority = priority;
            return thread;
        };
        /** @param {number} count */
        const turns = count=>Array.from({ length: count }, ()=>sched.runOnce().ran.name).join(' ');
        return { sched, add, turns };
    };
    const starved = 'busy busy busy busy busy busy busy busy busy busy';
    /** @param {number} [boostMs] */
    const pair = boostMs=>{
        const made = machine(boostMs);
        made.add('busy', 0);
        const low = made.add('low', -1);
        assert.equal(made.turns(10), starved);
        return { ...made, low };
    };
    assert.equal(pair().turns(3), 'low busy busy', 'unset, one turn');
    const kept = pair(3);
    assert.equal(kept.turns(5), 'low low low busy busy', 'three ms, a turn each');
    assert.equal(kept.low.boosts, 1, 'one boost');

    const waits = pair(3);
    assert.equal(waits.turns(1), 'low');
    waits.sched.block(waits.low, 'an event');
    assert.equal(waits.turns(1), 'busy');
    waits.sched.wake(waits.low);
    assert.equal(waits.turns(2), 'busy busy', 'its wait ended the boost');

    // A time-critical thread, a program's sound, takes turns with it: it waits one, not three.
    const critical = pair(3);
    assert.equal(critical.turns(1), 'low');
    critical.add('sound', 15);
    assert.equal(critical.turns(3), 'low sound low');

    // Its call into the host answered later is no wait: the rest is its own once it answers.
    const calls = pair(3);
    assert.equal(calls.turns(1), 'low');
    calls.low.awaitingHost = true;
    assert.equal(calls.turns(2), 'busy busy', 'the processor is not kept for it');
    calls.low.awaitingHost = false;
    assert.equal(calls.turns(4), 'low low busy busy');
    assert.equal(calls.low.boosts, 1);
    // One that never answers keeps no other from its raise.
    const silent = pair(3);
    assert.equal(silent.turns(1), 'low');
    silent.low.awaitingHost = true;
    silent.add('lower', -2);
    assert.equal(silent.turns(13), `${starved} lower lower lower`);

    // Two starved together are raised one after the other.
    const two = machine(3);
    two.add('busy', 0);
    two.add('one', -1);
    two.add('two', -2);
    assert.equal(two.turns(10), starved);
    assert.equal(two.turns(7), 'one one one two two two busy');
});

test('the word the guest\'s Sleep(0) reads is zero just where the host would give no turn', ()=>{
    // Seeded machines of six threads in every state: the word against the rule, by a walk.
    let seed = 0x5eed;
    /** @param {number} below */
    const random = below=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 16) % below;
    };
    const cpu = fakeCpu();
    let word = -1;
    const seen = [0, 0];
    for (let round = 0; round < 400; round++)
    {
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
            readyChanged: (/** @type {number} */ count)=>{
                word = count;
            } });
        const threads = Array.from({ length: 6 }, (_, name)=>{
            const thread = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000,
                name: String(name) });
            thread.priority = [-15, -1, 0, 0, 1, 15][random(6)];
            return thread;
        });
        for (const thread of threads.slice(1))
        {
            [()=>{}, ()=>sched.block(thread, 'an event'), ()=>sched.suspend(thread), ()=>{
                thread.awaitingHost = true;
            }][random(4)]();
        }
        cpu.runSlice = max=>{
            const self = /** @type {any} */ (sched.current());
            const gives = threads.some(other=>other !== self && other.state === ThreadState.READY
                && !(other.suspendCount > 0) && !other.awaitingHost);
            assert.equal(word !== 0, gives, `round ${round}`);
            seen[gives ? 1 : 0]++;
            return max;
        };
        for (let turn = 0; turn < 3; turn++)
        {
            sched.runOnce();
        }
    }
    assert.ok(seen[0] > 100 && seen[1] > 100, `both answers met: ${seen}`);
});

test('the report says what priority each thread runs at and how often it was boosted', ()=>{
    let clock = 0;
    const cpu = fakeCpu();
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        now: ()=>clock, starvation: 10 });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const feeder = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'feeder' });
    feeder.priority = 2;

    assert.match(sched.diagnostics().byThread,
        /main 0 ready p8 b0 x0\.0 \| feeder 0 ready p10 b0 x0\.0/,
        'and its calls into the host a hundred thousand instructions');
    clock = 10;
    sched.runOnce();
    assert.match(sched.diagnostics().byThread, /main 1000 ready p8 b1/,
        'the starved one ran, boosted, and the count says so');
    assert.match(sched.diagnostics().byThread, /feeder 0 ready p10 b0/);
});

test('instructions are credited into a flat page array, and nothing is walked to do it', ()=>{
    // One add per turn into an array a reader elsewhere sorts for itself:
    // there is no bound on how many pages count and nothing here to sort.
    let at = 0x00401000;
    const cpu = { ...fakeCpu(), eip: ()=>at, runSlice: ()=>100 };
    const pages = openTable(createTableMemory({ rows: 0x1000 + 1, columns: ['instructions'] }));
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000, pages });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });

    sched.runOnce();
    at = 0x00810000;
    sched.runOnce();
    // Past the array: credited to the last entry rather than lost or thrown.
    at = 0xfffe0000;
    sched.runOnce();

    assert.equal(pages.get(0x40, 0), 100);
    assert.equal(pages.get(0x81, 0), 100);
    assert.equal(pages.get(0x1000, 0), 100,
        'an address outside guest memory goes to the last entry');
    assert.deepEqual(sched.pages(), { '0x400000': 100, '0x810000': 100, '0x10000000': 100 });
});

test('the counters and the thread table are published once a frame, not built on request', ()=>{
    const cpu = { ...fakeCpu(), runSlice: ()=>100 };
    /** @type {string[]} */
    const words = [];
    const intern = (/** @type {string} */ text)=>{
        const known = words.indexOf(text);
        return known >= 0 ? known : words.push(text) - 1;
    };
    const counters = openTable(createTableMemory({ rows: 1, columns: SCHEDULER_COUNTERS,
        counting: SCHEDULER_COUNTING }));
    const threadTable = openTable(createTableMemory({ rows: 4, columns: THREAD_COLUMNS }));
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        counters, threadTable, intern });
    const main = sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    sched.create({ entry: 0x3000, stackTop: 0x4000, tebAddress: 0, name: 'worker' });
    sched.runOnce();
    sched.runOnce();
    sched.block(main, 'an event');

    assert.equal(threadTable.used(), 0, 'nothing is published until a frame asks');
    assert.equal(counters.row(0)['turns'], 2,
        'except the turn count, which is one store where the turn happens');

    sched.publish();
    assert.equal(threadTable.used(), 2);
    assert.equal(counters.row(0)['threads'], 2);
    assert.equal(counters.row(0)['quantum'], 1000);
    const [first, second] = [0, 1].map(row=>Object.values(threadTable.row(row)));
    assert.equal(words[first[THREAD_COLUMNS.indexOf('name')]], 'main');
    assert.equal(first[THREAD_COLUMNS.indexOf('instructions')], 100);
    assert.equal(THREAD_STATES[first[THREAD_COLUMNS.indexOf('state')]], 'blocked');
    assert.equal(words[first[THREAD_COLUMNS.indexOf('waitingOn')]], 'an event');
    assert.equal(words[second[THREAD_COLUMNS.indexOf('name')]], 'worker');
    assert.equal(second[THREAD_COLUMNS.indexOf('waitingOn')], -1);
    assert.equal(THREAD_STATES[second[THREAD_COLUMNS.indexOf('state')]], sched.all()[1].state,
        'the table says what the scheduler says');
});

test('a slow slice is written into its table when it is recorded', ()=>{
    let cost = 0;
    let tick = 0;
    const cpu = { ...fakeCpu(), runSlice: ()=>{ tick += cost; return 500; }, eip: ()=>0x4000 };
    const slowSliceTable = openTable(createTableMemory({ rows: 8, columns: SLOW_SLICE_COLUMNS }));
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        wall: ()=>tick, slowSliceTable, intern: ()=>7 });
    sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    sched.runOnce();
    assert.equal(slowSliceTable.used(), 0, 'a quick slice is not a slow one');
    cost = 120;
    sched.runOnce();
    cost = 300;
    sched.runOnce();
    const rows = slowSliceTable.all();
    assert.equal(rows.length, 2);
    assert.deepEqual(Object.values(rows[0]), [300e6, 500, 0x4000, 0x4000, 7],
        'longest first, in nanoseconds');
    assert.equal(Object.values(rows[1])[0], 120e6);
});

test('each publish names the thread the machine was spent on and where its heaviest slice ran',
    ()=>{
        let retire = 100;
        let at = 0x400000;
        const cpu = { ...fakeCpu(), runSlice: ()=>retire, eip: ()=>at };
        /** @type {string[]} */
        const words = [];
        const intern = (/** @type {string} */ text)=>{
            const known = words.indexOf(text);
            return known >= 0 ? known : words.push(text) - 1;
        };
        const counters = openTable(createTableMemory({ rows: 1, columns: SCHEDULER_COUNTERS,
            counting: SCHEDULER_COUNTING }));
        const column = (/** @type {string} */ name)=>counters.row(0)[name];
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 100_000,
            counters, intern });
        sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
        sched.create({ entry: 0x3000, stackTop: 0x4000, tebAddress: 0, name: 'worker' });

        // main takes one small turn, the worker one large one from another module.
        sched.runOnce();
        retire = 90_000;
        at = 0x6f0000;
        sched.runOnce();
        sched.publish();

        assert.equal(words[column('frameThread')], 'worker', 'the busiest of the interval');
        assert.equal(column('frameThreadInstructions'), 90_000);
        assert.equal(column('frameAt'), 0x6f0000, 'where the heaviest slice began');

        // The next interval is the next interval: nothing of this one carries over.
        retire = 200;
        at = 0x400000;
        sched.runOnce();
        sched.publish();
        assert.equal(words[column('frameThread')], 'main');
        assert.equal(column('frameThreadInstructions'), 200,
            'what it retired since the last publish, not since it started');
        assert.equal(column('frameAt'), 0x400000);

        retire = 2 ** 30;
        for (let turn = 0; turn < 10; turn++)
        {
            sched.runOnce();
        }
        sched.publish();
        assert.equal(column('frameThreadInstructions'), 5 * retire);
        sched.publish();
        assert.equal(column('frameThreadInstructions'), 0, 'no turn since the last publication');
    });

test('a thread sent on with registers of its own gets them at the switch, once', ()=>{
    // What an exception handler's continuation carries: the frame pointer
    // its block expects. A plain wait carries none, and its resume says so.
    /** @type {any[]} */
    const resumes = [];
    const cpu = { ...fakeCpu(),
        /** @param {any} context @param {any} where */
        resumeContextAt: (context, where)=>resumes.push({ ...where }) };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.block(a, 'catching');
    sched.wake(a);
    a.parkedReturn = 0x401200;
    a.resumeStack = 0x2ff500;
    a.waitResult = 0;
    a.resumeRegisters = { ebp: 0x2ff5a0 };
    sched.runOnce();

    assert.deepEqual(resumes, [{
        eip: 0x401200, esp: 0x2ff500, returnValue: 0, registers: { ebp: 0x2ff5a0 },
    }]);
    assert.equal(a.resumeRegisters, null, 'and they are not applied a second time');
});

test('a parked thread resumes on the resting stack it was parked with', ()=>{
    // The switch may catch a parking thread before its stub's `ret` has run,
    // with ESP still on the return address the kernel overwrote. The resume
    // has to put ESP where the `ret` would have left it, not trust the save.
    /** @type {any[]} */
    const resumes = [];
    const cpu = { ...fakeCpu(),
        /** @param {any} context @param {any} where */
        resumeContextAt: (context, where)=>resumes.push({ ...where }) };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.block(a, 'sleep');
    sched.wake(a);
    a.parkedReturn = 0x7e8166;
    a.resumeStack = 0x2ffedc;
    a.waitResult = 0;
    sched.runOnce();
    assert.deepEqual(resumes, [{ eip: 0x7e8166, esp: 0x2ffedc, returnValue: 0,
        registers: null }]);
});

test('a suspended thread keeps its state and gets no turn until resumed as often', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });

    assert.equal(sched.suspend(a), 0);
    assert.equal(sched.suspend(a), 1);
    assert.equal(a.state, ThreadState.READY, 'suspension is not a state of its own');
    assert.equal(sched.runOnce().ran.name, 'b');
    assert.equal(sched.runOnce().ran.name, 'b');
    assert.deepEqual(sched.diagnostics().waiting, ['a: suspended 2']);

    assert.equal(sched.resume(a), 2);
    assert.equal(sched.runOnce().ran.name, 'b', 'once is not enough');
    assert.equal(sched.resume(a), 1);
    assert.equal(sched.runOnce().ran.name, 'a');
    assert.equal(sched.resume(a), 0, 'resuming a thread nobody suspended changes nothing');
});

test('the work before the first slice runs once, as the first thread of the process starts,'
    + ' whichever it is', ()=>{
    // A process's loader state is put in place by its first thread to run: a
    // suspended first thread leaves it to a thread made later, and nothing of
    // it is there while no thread has run.
    const { sched } = scheduler();
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    sched.suspend(main);
    /** @type {string[]} */
    const done = [];
    sched.beforeFirstSlice(()=>done.push(`before ${sched.current()?.name ?? 'none'}`));
    assert.equal(done.length, 0, 'not while nothing runs');
    assert.equal(sched.runOnce().ran, null, 'the only thread is suspended');
    assert.equal(done.length, 0);
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'remote' });
    assert.equal(sched.runOnce().ran.name, 'remote');
    assert.deepEqual(done, ['before none'], 'once, ahead of the first thread to run');
    sched.resume(main);
    sched.runOnce();
    sched.runOnce();
    assert.equal(done.length, 1, 'never again');
    sched.beforeFirstSlice(()=>done.push('late'));
    assert.deepEqual(done.at(-1), 'late', 'asked after a thread ran, it runs at once');
});

test('a frozen thread gets no turn, and its suspend count is the one SuspendThread made', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });

    sched.freeze(a);
    assert.equal(sched.runOnce().ran.name, 'b', 'frozen');
    assert.equal(sched.suspend(a), 0, 'the freeze is not counted');
    assert.equal(sched.resume(a), 1);
    assert.equal(sched.resume(a), 0, 'nor taken away by a resume');
    assert.equal(sched.runOnce().ran.name, 'b', 'still frozen');
    sched.thaw(a);
    assert.equal(sched.runOnce().ran.name, 'a');
});

test('the registers of the thread on this executor\'s processor are read off it, not off what it'
    + ' saved last', ()=>{
    // A .NET runtime's collector, on another executor, read a thread parked
    // here in a wait as where its last slice had ended - in a method it had
    // since returned from - and walked a stack that was no longer there.
    let captures = 0;
    const cpu = { ...fakeCpu(), captureContext: ()=>({ captured: ++captures }) };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const parked = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'parked' });
    cpu.runSlice = ()=>{
        parked.awaitingHost = true;
        return 65;
    };
    assert.equal(sched.runOnce().ran, parked);
    assert.equal(sched.current(), parked, 'still on the processor, its state there');
    const saved = parked.context;
    assert.equal(sched.settle(parked), true);
    assert.notEqual(parked.context, saved, 'taken off the processor');
    assert.equal(parked.context.captured, captures);
});

test('another executor\'s thread asking for the registers of the thread on this processor gets'
    + ' that thread\'s, not its own', ()=>{
    // The collector ran on the other executor: its GetThreadContext was
    // answered here with `current` its own thread, and the thread parked on
    // this processor was read from what it had saved at an older slice's end.
    // Then it was read off the processor, which holds the asker's registers
    // while its call is answered: a thread sent elsewhere by SetThreadContext
    // went on with the asker's stack.
    const { cpu } = twoExecutors();
    const [remote] = cpu.executors();
    // What the processor holds, and the other executor's block: swapped for an answer.
    const held = { here: 'main', there: 'worker' };
    const swapped = (/** @type {() => void} */ work)=>{
        [held.here, held.there] = [held.there, held.here];
        work();
        [held.here, held.there] = [held.there, held.here];
    };
    const real = { ...cpu, captureContext: ()=>({ of: held.here }),
        onExecutor: (/** @type {number} */ index, /** @type {() => void} */ work)=>swapped(work) };
    const sched = scheduled({ cpu: real, switcher: createSwitcher({ cpu: real }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    real.runSlice = ()=>{
        main.awaitingHost = true;
        return 65;
    };
    assert.equal(sched.runOnce().ran, main);
    assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');
    assert.deepEqual([0xa000, 0xb000, 0].map(teb=>sched.standsOutside(teb)),
        [true, false, false], 'main stands between turns, the worker runs, and no thread is 0');
    /** @type {boolean[]} */
    const answers = [];
    const saved = main.context;
    remote.step = /** @type {any} */ ((/** @type {(reply: () => void) => void} */ around)=>{
        swapped(()=>around(()=>answers.push(sched.settle(main))));
        remote.step = ()=>null;
        return null;
    });
    sched.runOnce();
    assert.deepEqual(answers, [true]);
    assert.notEqual(main.context, saved, 'taken off this processor');
    assert.deepEqual(main.context, { of: 'main' });
});

test('the report says how long a short-period thread went without the processor', ()=>{
    // A mixer feeding a sound device from a wait of a few milliseconds is
    // heard the moment it goes without the processor longer than it wrote
    // ahead; the gap, on the host clock, is what says a crackle was the
    // machine's and not the mixer's.
    let clock = 0;
    const cpu = fakeCpu();
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        now: ()=>clock, wall: ()=>clock });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const mixer = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'mixer' });
    mixer.priority = 15;
    sched.block(mixer, 'its period', { deadline: 5 });
    clock = 6.125;
    assert.equal(sched.runOnce().ran, mixer);
    assert.equal(mixer.worstGap, undefined, 'the first slice has no previous end');
    sched.block(mixer, 'its period', { deadline: 11 });
    clock = 60.25;
    assert.equal(sched.runOnce().ran, mixer);
    assert.equal(mixer.lateGaps, 1);
    assert.equal(mixer.worstGap, 54.125);
    clock += 0.125;
    assert.equal(sched.runOnce().ran, mixer);
    assert.equal(mixer.worstGap, 54.125, 'a shorter gap leaves the longest intact');
    assert.ok(sched.diagnostics().byThread.includes('p15 b0 g54/1'), 'and the report says so');
    assert.ok(sched.diagnostics().lateGaps.startsWith('mixer@60+54 '));
});

test('a thread queued on an object that is ready now says so', ()=>{
    // A worker asleep on its "work" event while that event is set: the set
    // reached nobody, and the report is where that has to show.
    const { sched } = scheduler();
    const sync = createSyncObjects({ scheduler: sched, run: testRun });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'worker' });
    const work = sync.createEvent({ manualReset: true, name: '#20' });
    const quit = sync.createEvent({ manualReset: true, name: '#24' });

    assert.equal(sync.waitAny([work, quit], worker), null);
    assert.deepEqual(sched.diagnostics().waiting, ['worker: any of event "#20", event "#24"'],
        'waiting as it should');
    work.signalled = true;
    assert.deepEqual(sched.diagnostics().waiting,
        ['worker: any of event "#20", event "#24", yet event "#20" is ready']);
});

/**
 * A cpu whose slice runs `during` once, as a host call made inside the slice
 * would, and stops short when asked to.
 *
 * @param {() => void} during
 */
function wakingCpu(during){
    let stopped = false;
    let pending = /** @type {(() => void) | null} */ (during);
    const cpu = {
        ...oneExecutorCpu,
        stops: 0,
        captureContext: ()=>({ saved: true }),
        restoreContext: ()=>{},
        /** @param {{ entry: number, stackTop: number }} options */
        newContext: ({ entry, stackTop })=>({ eip: entry, esp: stackTop }),
        stop(){
            cpu.stops++;
            stopped = true;
        },
        /** @param {number} max */
        runSlice: max=>{
            stopped = false;
            const call = pending;
            pending = null;
            call?.();
            return stopped ? 10 : max;
        },
    };
    return cpu;
}

test('a thread of higher priority woken by the running one takes the processor at once', ()=>{
    /** @type {any} */
    let worker = null;
    /** @type {any} */
    let sched = null;
    const cpu = wakingCpu(()=>sched.wake(worker));
    sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    worker.priority = 2;
    sched.block(worker, 'its work event');

    const first = sched.runOnce();
    assert.equal(first.ran, main);
    assert.equal(first.instructions, 10, 'the slice ended at the call that woke it');
    assert.equal(cpu.stops, 1);
    assert.equal(sched.runOnce().ran, worker, 'and the worker has the next turn');
    assert.equal(sched.diagnostics().preemptions, 1);
    assert.deepEqual(sched.diagnostics().recentWakes, ['worker by main (running) preempting']);
});

test('a ready thread put above the running one takes the processor at once', ()=>{
    /** @type {Record<string, (sched: any, worker: any, main: any) => void>} */
    const ways = {
        raised: (sched, worker)=>sched.setPriority(worker, 15),
        'resumed after it was raised': (sched, worker)=>{
            sched.suspend(worker);
            sched.setPriority(worker, 2);
            sched.resume(worker);
        },
        'left above by the running one, lowered': (sched, worker, main)=>
            sched.setPriority(main, -2),
    };
    for (const [way, act] of Object.entries(ways))
    {
        /** @type {any} */
        let worker = null;
        /** @type {any} */
        let main = null;
        /** @type {any} */
        let sched = null;
        const cpu = wakingCpu(()=>{
            // Made inside main's turn, as CreateThread makes it: main was alone as it began.
            worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
            assert.equal(cpu.stops, 0, 'an equal waits for the turn to end');
            act(sched, worker, main);
        });
        sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
        main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });

        assert.equal(sched.runOnce().instructions, 10, `${way}: the slice ended at the call`);
        assert.equal(sched.runOnce().ran, worker, `${way}: and it has the next turn`);
    }
});

test('a priority that puts nobody above the running thread ends no turn', ()=>{
    /** @type {any} */
    let sched = null;
    const cpu = wakingCpu(()=>{
        const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
        sched.setPriority(worker, -1);
        sched.setPriority(worker, 0);
        sched.setPriority(sched.current(), 2);
        sched.setPriority(worker, 2);
    });
    sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    assert.equal(sched.runOnce().instructions, 50_000);
    assert.equal(cpu.stops, 0);
});

test('a thread woken at the same priority or lower waits for the slice to end', ()=>{
    for (const priority of [0, -1])
    {
        /** @type {any} */
        let other = null;
        /** @type {any} */
        let sched = null;
        const cpu = wakingCpu(()=>sched.wake(other));
        sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        other = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'other' });
        other.priority = priority;
        sched.block(other, 'an event');

        // main was alone when the slice began: a solo turn, which the thread
        // woken during it waits out as it would a quantum.
        const first = sched.runOnce();
        assert.equal(first.ran, main);
        assert.equal(first.instructions, 50_000, `priority ${priority}: the whole turn`);
        assert.equal(cpu.stops, 0);
    }
});

test('a thread woken between slices ends no slice', ()=>{
    const cpu = wakingCpu(()=>{});
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    worker.priority = 2;
    sched.block(worker, 'a timer');
    sched.runOnce();

    // A wait that came due, a completion the page delivered: nothing is
    // running, so there is no slice to end.
    sched.wake(worker);
    assert.equal(cpu.stops, 0);
});

test('a thread whose slice ended on a host call goes on once it is answered', ()=>{
    // A host call that runs guest code -- D3DX applying a pass through the
    // device's methods -- parks the thread until the frame is built; it went
    // behind every other ready thread for a whole slice each, per call.
    const cpu = fakeCpu();
    let clock = 0;
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), now: ()=>clock,
        quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'audio' });
    // Main's slice ends parked on the host...
    cpu.runSlice = ()=>{
        main.awaitingHost = true;
        return 65;
    };
    assert.equal(sched.runOnce().ran.name, 'main');
    cpu.runSlice = max=>Math.min(max, 1000);
    // ...whose answer arrives before the next pick.
    main.awaitingHost = false;
    assert.equal(sched.runOnce().ran.name, 'main', 'the answered call goes on');
    assert.equal(sched.runOnce().ran.name, 'audio', 'and the turn after is the queue\'s again');

    // A thread passed over past the starvation bound still comes first.
    cpu.runSlice = ()=>{
        main.awaitingHost = true;
        return 65;
    };
    sched.runOnce();
    main.awaitingHost = false;
    cpu.runSlice = max=>Math.min(max, 1000);
    clock += 10_000;
    assert.equal(sched.runOnce().ran.name, 'audio', 'starved, it is not passed over again');
});

test('of two host calls answered before the next pick, the one answered first goes on first', ()=>{
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [0, 2, 1]])
    {
        const cpu = fakeCpu();
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), now: ()=>0,
            quantum: 5000 });
        const readers = ['one', 'two', 'three'].map((name, at)=>sched.create({ entry: 1,
            stackTop: 2, tebAddress: 0xa000 + at * 0x1000, name }));
        for (let round = 0; round < 3; round++)
        {
            for (const reader of readers)
            {
                cpu.runSlice = ()=>{
                    reader.awaitingHost = true;
                    return 65;
                };
                // Whoever's turn it is by the queue, each asks in its own slice.
                readers.forEach(other=>{
                    other.suspendCount = other === reader ? 0 : 1;
                });
                assert.equal(sched.runOnce().ran.name, reader.name);
            }
            readers.forEach(reader=>{
                reader.suspendCount = 0;
            });
            cpu.runSlice = max=>Math.min(max, 1000);
            order.forEach(at=>{
                readers[at].awaitingHost = false;
            });
            assert.deepEqual(order.map(()=>sched.runOnce().ran.name),
                order.map(at=>readers[at].name), `answered ${order}, round ${round}`);
        }
    }
});

test('a call answered by another process is a wait: its answer does not go on ahead', ()=>{
    // Wine's kernel32 sync.c test_apc_deadlock: a thread allocating in its
    // child over and over held the processor through every answer, and the
    // thread its event woke waited the whole starvation bound each round.
    const cpu = fakeCpu();
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), now: ()=>0,
        quantum: 5000 });
    const asker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'asker' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'woken' });
    cpu.runSlice = ()=>{
        asker.awaitingHost = true;
        sched.answeredElsewhere(asker);
        return 65;
    };
    assert.equal(sched.runOnce().ran.name, 'asker');
    cpu.runSlice = max=>Math.min(max, 1000);
    asker.awaitingHost = false;
    assert.equal(sched.runOnce().ran.name, 'woken', 'the other ready thread runs first');
    assert.equal(asker.answeredElsewhere, false, 'and the mark is the one call\'s');
});

/**
 * The cpu of a process on two executors: the other's slices never end on their
 * own, and the bell records the waits a turn takes for it.
 */
function twoExecutors(){
    const cpu = fakeCpu();
    const remote = {
        index: 1,
        started: 0,
        busy: ()=>remote.started > 0,
        start: ()=>{
            remote.started++;
        },
        /** @type {() => ({ instructions: number, fault: any } | null)} */
        step: ()=>null,
        ending: ()=>false,
    };
    /** @type {number[]} */
    const waits = [];
    /** What the turns last told the other executor of keeping its thread. */
    const told = { goOn: /** @type {boolean | null} */ (null) };
    const bell = {
        rung: ()=>0,
        /** @param {number} seen @param {number} ms */
        wait: (seen, ms)=>waits.push(ms),
        /** @param {boolean} on */
        goOn(on){
            told.goOn = on;
        },
        hold(){},
    };
    return {
        cpu: { ...cpu, executors: ()=>[remote], executorBell: ()=>bell, eip: ()=>0,
            /** @param {number} index @param {() => void} work */
            onExecutor: (index, work)=>work() },
        waits,
        told,
    };
}

/** A main thread and a worker that waits for it, on two executors; `cpu.call` is a host call. */
function wakingTurn(/** @type {any} */ options = {}){
    const { cpu: two } = twoExecutors();
    const [remote] = two.executors();
    /** @type {{ before: (crossing: boolean) => any, after: () => void }} */
    const told = { before: ()=>true, after: ()=>{} };
    let rung = 0;
    const bell = { ...two.executorBell(), rung: ()=>rung };
    /** @type {any} */
    const cpu = { ...two, stops: 0, stop: ()=>cpu.stops++, executorBell: ()=>bell,
        ring: ()=>rung++,
        beforeTrap: (/** @type {any} */ before, /** @type {any} */ after)=>Object.assign(told,
            { before, after }),
        call: (/** @type {() => void} */ handler)=>{
            told.before(true);
            handler();
            told.after();
        } };
    return { cpu, remote, wakes: ()=>{
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            wall: ()=>0, ...options });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
        sched.block(worker, 'a job');
        return { sched, main, worker };
    } };
}

test('a shared turn is counted in the same interval it contributes to the total', ()=>{
    const { cpu } = twoExecutors();
    let time = 0;
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        wall: ()=>++time, now: ()=>time });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'main' });
    main.home = 0;
    sched.runOnce();
    const { hereMs, hereUnder } = JSON.parse(sched.diagnostics().sharedTime);
    assert.ok(hereMs > 0);
    const bound = [0.05, 0.2, 1, 5, 20].find(ms=>hereMs < ms) ?? 'more';
    assert.equal(hereUnder[bound], 1, `${hereMs} ms belongs under ${bound}`);
});

/**
 * A long thread and others on two executors, a virtual second of it: a ms is 800 000
 * instructions, and the long one calls the host once in 160 000 - rarely enough to be let go
 * elsewhere (`HOST_BOUND`). A call it makes on the second executor stands until this one looks.
 *
 * @typedef {{ work: number | ((visit: number) => number), wait: number, handed?: boolean,
 *     priority?: number }} Other  What it does
 *     in ms, a `wait` of 0 for one that never waits; its work may be another at each visit. One
 *     `handed` waits for the long thread, which wakes it at each of its calls into the host.
 * @param {{ others: Other[], home: number, first?: 'long' | 'others' | 'none', ms?: number,
 *     fillerBeside?: boolean, setUp?: (long: any) => void, calls?: (ms: number) => number }} how
 *     `calls`: how many calls into the host a ms the long thread makes besides, by the time.
 *     The long thread's home; the others' is this executor. `first`: who runs before the rest
 *     begin, the long one for a ms, the others for a tenth of the time, so their visits are known.
 */
function besideLong({ others, home, first = 'long', ms: length = 1000, fillerBeside, setUp,
    calls = ()=>0 })
{
    const PER_MS = 800_000;
    let wall = 0;
    let slept = false;
    let goOn = false;
    let placements = 0;
    let fromSleep = 0;
    /** What the long thread ran on this executor, in ms, and since its last call from here. */
    let hereMs = 0;
    let sinceCall = 0;
    /** What each thread did, in ms. @type {Map<any, number>} */
    const did = new Map();
    const workOf = (/** @type {Other} */ { work }, /** @type {number} */ visit)=>(
        typeof work === 'number' ? work : work(visit));
    /** A thread has run `ms` up to now. @param {any} thread @param {number} ms */
    const ran = (thread, ms)=>{
        did.set(thread, (did.get(thread) ?? 0) + ms);
        thread.crossings += thread === long ? Math.round(calls(wall) * ms) : 0;
        const its = visits.get(thread);
        if (its === undefined)
        {
            return false;
        }
        its.left -= ms;
        if (its.left <= 1e-9)
        {
            its.left = workOf(its.other, ++its.visit);
            if (its.other.wait > 0)
            {
                sched.block(thread, 'its timer', its.other.handed ? {}
                    : { deadline: wall + its.other.wait });
                return true;
            }
        }
        return false;
    };
    /** The long thread's call: what waits for it is given work. */
    const hands = ()=>{
        for (const [thread, { other }] of visits)
        {
            if (other.handed && thread.state === ThreadState.BLOCKED)
            {
                sched.wake(thread);
            }
        }
    };
    // The second executor's slice: a stretch of a call's length at a time, or a turn's.
    const STRETCH = 0.2;
    const slice = { thread: /** @type {any} */ (null), until: Infinity, ran: 0 };
    const remote = { index: 1, busy: ()=>slice.thread !== null, ending: ()=>false,
        start: ()=>{
            slice.thread = [long, ...visits.keys()].find(thread=>
                thread.state === ThreadState.RUNNING);
            slice.until = wall + STRETCH;
            slice.ran = 0;
            placements += slice.thread === long ? 1 : 0;
        },
        step: (/** @type {(reply: () => void) => void} */ answering)=>{
            if (wall < slice.until)
            {
                return null;
            }
            const { thread } = slice;
            const waits = ran(thread, STRETCH);
            slice.ran += STRETCH;
            if (thread === long)
            {
                fromSleep += slept ? 1 : 0;
                answering(()=>hands());
            }
            // A call that waits for its answer ends the slice, as a game's uploads do.
            if (!waits && goOn && calls(wall) === 0)
            {
                slice.until = wall + STRETCH;
                return null;
            }
            slice.thread = null;
            slice.until = Infinity;
            return { instructions: slice.ran * PER_MS, fault: null };
        } };
    const bell = { rung: ()=>0, hold(){
        goOn = false;
    }, goOn(/** @type {boolean} */ on){
        goOn = on;
    }, wait: (/** @type {number} */ seen, /** @type {number} */ ms)=>{
        slept = true;
        wall = Math.min(wall + ms, slice.until);
    } };
    /** @type {any} */
    const cpu = { ...fakeCpu(Infinity), executors: ()=>[remote], executorBell: ()=>bell,
        onExecutor: (/** @type {number} */ index, /** @type {() => void} */ run)=>run() };
    /** @type {any} */
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 100_000,
        soloQuantum: 1_000_000, turnMs: 0.25, quantumMs: 5, boostMs: 62.5,
        fillerBeside, wall: ()=>wall, now: ()=>wall,
        // Nothing to run anywhere: the clock goes to the next deadline.
        skipTo: (/** @type {number} */ deadline)=>{
            const skipped = Math.max(0, deadline - wall);
            wall += skipped;
            return skipped > 0;
        } });
    const long = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'long' });
    long.home = home;
    setUp?.(long);
    if (first === 'others')
    {
        sched.block(long, 'its start', { deadline: length / 10 });
    }
    /** What is left of each other thread's visit. @type {Map<any, any>} */
    const visits = new Map();
    for (const [at, other] of others.entries())
    {
        const thread = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000 + at * 0x1000,
            name: `other-${at}` });
        thread.home = 0;
        thread.priority += other.priority ?? 0;
        visits.set(thread, { other, visit: 0, left: workOf(other, 0) });
        if (first === 'long')
        {
            sched.block(thread, 'its start', { deadline: 1 + at });
        }
    }
    cpu.runSlice = (/** @type {number} */ max)=>{
        slept = false;
        const thread = sched.current();
        const ms = Math.min(max / PER_MS, visits.get(thread)?.left ?? Infinity);
        wall += ms;
        ran(thread, ms);
        if (thread === long)
        {
            hereMs += ms;
            sinceCall += ms;
            if (sinceCall >= STRETCH)
            {
                sinceCall = 0;
                hands();
            }
        }
        return Math.round(ms * PER_MS);
    };
    const goesOn = ()=>wall < length;
    while (goesOn())
    {
        sched.runOnce();
    }
    return { placements, fromSleep, hereMs, on: sched.processorOf(long),
        fills: sched.diagnostics().fills, long: did.get(long) ?? 0,
        recalls: sched.diagnostics().recalls,
        other: [...visits.keys()].reduce((sum, thread)=>sum + (did.get(thread) ?? 0), 0) };
}

test('a long thread that runs here is not sent to its home for a visitor known to be short', ()=>{
    for (const home of [0, 1])
    {
        for (const [work, wait] of [[0.05, 5], [0.3, 10], [0.3, 40]])
        {
            const { placements, fromSleep, long, other } = besideLong({ home, first: 'others',
                others: [{ work, wait }] });
            const which = `home ${home}, ${work} ms of work, ${wait} of wait`;
            assert.ok(other > 5, `${which}: the visitor ran ${other} ms`);
            assert.ok(long > 850, `${which}: the long one ran ${long} ms of 900`);
            // It makes 4500: a tenth of a second elsewhere at most.
            assert.ok(fromSleep <= 500, `${which}: ${fromSleep} calls answered from sleep in ${
                placements} runs elsewhere`);
        }
    }
});

test('a long thread elsewhere that hands work to a helper here is not called back for it', ()=>{
    // A game's main thread, its sound thread above it and a helper it wakes at each call.
    for (const home of [0, 1])
    {
        for (const [work, wait] of [[0.05, 10], [0.5, 5], [1.5, 5], [3, 10]])
        {
            for (const helps of [0.05, 0.1, 0.3])
            {
                const { recalls, long, other } = besideLong({ home, others: [
                    { work, wait, priority: 1 }, { work: helps, wait: 1, handed: true }] });
                const which = `home ${home}, sound ${work} ms in ${wait}, helper ${helps}`;
                const { recalled = 0 } = JSON.parse(recalls).long ?? {};
                assert.ok(recalled <= 3, `${which}: called back ${recalled} times in a second`);
                assert.ok(long > 850, `${which}: it ran ${long} ms`);
                assert.ok(other > 250, `${which}: the others ran ${other} ms`);
            }
        }
    }
});

test('a thread that fills an executor lives beside the process\'s own, the short ones here', ()=>{
    const others = [{ work: 0.5, wait: 5, priority: 1 }, { work: 0.1, wait: 1, handed: true }];
    const beside = besideLong({ home: 0, ms: 10_000, others });
    assert.deepEqual(beside.fills, { thread: 'long', on: 1, moves: 1 });
    assert.ok(beside.hereMs < 5000, `${beside.hereMs} ms of ten seconds here, till it is found`);
    assert.ok(beside.long > 9400, `it ran ${beside.long} ms, no longer behind its visitors`);
    const here = besideLong({ home: 0, ms: 10_000, others, fillerBeside: false });
    assert.equal(here.fills.thread, null);
    assert.ok(here.long < beside.long - 250, `${here.long} ms behind them, ${beside.long} beside`);

    // Its mask goes before, one that calls the host too often stays, and of two none is moved.
    const bound = besideLong({ home: 0, ms: 6000, others, setUp: long=>{
        long.affinityMask = 1;
    } });
    assert.equal(bound.on, 0, 'on the processor it asked for');
    const two = besideLong({ home: 0, ms: 6000, others: [{ work: 1, wait: 0 }] });
    assert.equal(two.fills.moves, 0);
    assert.ok(two.long > 4500 && two.other > 4500, `${two.long} and ${two.other} ms`);
});

test('a thread that lives beside goes on there through a burst of calls, not through many', ()=>{
    const others = [{ work: 0.5, wait: 5, priority: 1 }];
    const quiet = besideLong({ home: 0, ms: 10_000, others });
    // A hundred calls a ms, one in 8 000 instructions: for 20 ms of each second it lives there.
    const burst = besideLong({ home: 0, ms: 10_000, others,
        calls: at=>(at > 5000 && at % 1000 < 20 ? 100 : 0) });
    assert.deepEqual(burst.fills, { thread: 'long', on: 1, moves: 1 });
    assert.ok(burst.hereMs <= quiet.hereMs + 1,
        `${burst.hereMs} ms here, ${quiet.hereMs} without`);
    const bound = besideLong({ home: 0, ms: 10_000, others, calls: ()=>100 });
    assert.equal(bound.fills.thread, null, 'one that always calls so lives here');
    const later = besideLong({ home: 0, ms: 10_000, others, calls: at=>(at > 6000 ? 100 : 0) });
    assert.equal(later.fills.thread, null, 'and one that begins to');
});

test('it is the visitor that goes when a long thread that runs here waits for it no longer', ()=>{
    for (const home of [0, 1])
    {
        // At home elsewhere, it is to have run here before the visitor comes.
        for (const first of /** @type {('long' | 'others')[]} */ (home === 0 ? ['long', 'others']
            : ['long']))
        {
            // Short visits, ones that fill the executor, long ones, and ones of every length.
            for (const work of [0.05, 0.3, 0.5, 3, 8,
                (/** @type {number} */ visit)=>[0.3, 0.3, 2.5, 0.3, 12][visit % 5]])
            {
                for (const wait of [0.25, 5, 10])
                {
                    const { placements, fromSleep, long, other } = besideLong({ home, first,
                        others: [{ work, wait }] });
                    const which = `home ${home}, ${first} first, ${work} ms of work, ${
                        wait} of wait`;
                    assert.ok(other > 4, `${which}: the visitor ran ${other} ms`);
                    assert.ok(long > (first === 'long' ? 780 : 700),
                        `${which}: the long one ran ${long} ms`);
                    assert.ok(placements <= 2 && fromSleep <= 50, `${which}: ${
                        placements} runs of the long one elsewhere, ${
                        fromSleep} of its calls answered from sleep`);
                }
            }
        }
    }
});

test('a visitor above the long thread that goes for it runs on the other executor at once', ()=>{
    let wall = 0;
    const { cpu } = twoExecutors();
    /** @type {any} */
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000, quantumMs: 3,
        wall: ()=>wall, now: ()=>wall });
    const long = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'long' });
    const visitor = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'visitor' });
    visitor.priority = 15;
    long.home = 0;
    visitor.home = 0;
    let visits = 0;
    cpu.runSlice = max=>{
        wall += sched.current() === visitor ? 5 : 1;
        if (sched.current() === visitor)
        {
            visits++;
            sched.block(visitor, 'a wait', { deadline: wall + 10 });
        }
        return max;
    };
    // A visit alone, so it is known to be long.
    long.suspendCount = 1;
    sched.runOnce();
    assert.equal(visits, 1);
    long.suspendCount = 0;
    sched.runOnce();
    sched.wake(visitor);
    assert.equal(sched.runOnce().ran, long, 'the long one goes on here');
    assert.equal(sched.processorOf(visitor), 1, 'and the visitor runs in that same turn');
    assert.equal(visitor.state, ThreadState.RUNNING);
});

test('a visitor of short visits that fill the executor is not waited for', ()=>{
    for (const home of [0, 1])
    {
        for (const [work, wait] of [[0.5, 0.25], [1, 0.5], [0.5, 0.5]])
        {
            const { long } = besideLong({ home, first: 'others', others: [{ work, wait }] });
            assert.ok(long > 650, `home ${home}, ${work} ms of work, ${wait} of wait: the long one`
                + ` ran ${long} ms of 900`);
        }
    }
});

test('a thread that runs here and is first in line does not lose its place to a visitor', ()=>{
    let wall = 0;
    let visits = 0;
    const { cpu } = twoExecutors();
    /** @type {any} */
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        quantumMs: 5, wall: ()=>wall, now: ()=>wall });
    const long = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'long' });
    const visitor = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'visitor' });
    long.home = 1;
    visitor.home = 0;
    cpu.runSlice = max=>{
        wall += 0.1;
        if (sched.current() === visitor)
        {
            // The last gives its turn away, which puts it behind the others.
            sched.block(visitor, 'a wait', { deadline: wall + 1000, yields: ++visits === 3 });
        }
        return max;
    };
    // Its visits are known to be short before the long one begins.
    long.suspendCount = 1;
    for (let visit = 0; visit < 3; visit++)
    {
        sched.runOnce();
        assert.equal(visits, visit + 1);
        if (visit < 2)
        {
            sched.wake(visitor);
        }
    }
    long.suspendCount = 0;
    assert.equal(sched.runOnce().ran, long, 'alone it runs here, its home elsewhere');
    sched.wake(visitor);
    assert.equal(sched.runOnce().ran, long, 'the visitor is behind it');
});

test('two threads that both have long work have an executor each', ()=>{
    for (const home of [0, 1])
    {
        for (const [work, wait] of [[5, 0], [8, 4], [20, 1]])
        {
            const { long, other } = besideLong({ home, others: [{ work, wait }] });
            assert.ok(long + other > 1500, `home ${home}, ${work} ms of work, ${wait} of wait: ${
                long} and ${other} ms of 1000 each`);
        }
    }
});

test('a visitor whose first visit proves long has this executor, the long thread the other', ()=>{
    for (const home of [0, 1])
    {
        const { long, other } = besideLong({ home, ms: 100,
            others: [{ work: visit=>(visit === 0 ? 80 : 0.3), wait: 10 }] });
        assert.ok(long + other > 160, `home ${home}: ${long} and ${other} ms of 100 each`);
    }
});

test('a visitor whose visits grow long is waited for no more', ()=>{
    for (const home of [0, 1])
    {
        // Forty short visits take some 400 ms.
        const { long, other } = besideLong({ home,
            others: [{ work: visit=>(visit < 40 ? 0.3 : 20), wait: 10 }] });
        assert.ok(long + other > 1300, `home ${home}: ${long} and ${other} ms of 1000 each`);
    }
});

test('visitors that take a real share of this executor leave the long thread the other', ()=>{
    for (const home of [0, 1])
    {
        // By turns they fill it, or take a half, two thirds, a quarter of it.
        for (const [count, work, wait] of [[2, 1, 1], [3, 0.5, 1], [1, 1, 1], [2, 0.5, 1],
            [1, 1, 3]])
        {
            const { long } = besideLong({ home,
                others: Array.from({ length: count }, ()=>({ work, wait })) });
            assert.ok(long > 750, `home ${home}, ${count} of ${work} ms, ${wait} of wait: the long`
                + ` one ran ${long} ms of 1000`);
        }
    }
});

test('a thread at home on the process\'s executor waits for a short visitor there, and has'
    + ' an executor apart from a long one', ()=>{
    /**
     * Main computes, a thread above it runs `ms` every ten and waits, or only gives its turn
     * away (`yields`): whether one of the two went to the other executor.
     * @param {number} ms @param {boolean} [yields]
     */
    const theTwo = (ms, yields = false)=>{
        let wall = 0;
        const { cpu } = twoExecutors();
        /** @type {any} */
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            quantumMs: 5, wall: ()=>wall, now: ()=>wall });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const visitor = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'sound' });
        visitor.priority = 2;
        // Made before the other executor opened, so this one is its home too.
        visitor.home = 0;
        /** Where the two were, a turn. */
        const at = [];
        cpu.runSlice = max=>{
            wall += sched.current() === visitor ? ms : 1;
            if (sched.current() === visitor)
            {
                sched.block(visitor, 'a wait', { deadline: yields ? 0 : wall + 10, yields });
            }
            return max;
        };
        // Its first run, before anything is known of it: it has this executor alone.
        main.suspendCount = 1;
        sched.runOnce();
        main.suspendCount = 0;
        for (let turn = 0; turn < 40; turn++)
        {
            sched.runOnce();
            at.push(sched.processorOf(main), sched.processorOf(visitor));
        }
        return at.includes(1) ? 'apart' : 'together';
    };
    assert.equal(theTwo(0.005), 'together', 'nothing but a look');
    assert.equal(theTwo(0.05), 'together', 'a tenth of a million instructions');
    assert.equal(theTwo(0.5), 'together', 'a million');
    assert.equal(theTwo(5), 'apart', 'one that computes');
    assert.equal(theTwo(0.05, true), 'apart', 'one that spins on Sleep(0) never waits');
});

test('a memory request runs as its thread and restores the interrupted crossing', ()=>{
    const { cpu } = twoExecutors();
    const [first] = cpu.executors();
    /** @type {any} */
    const second = { ...first, index: 2, start(){ second.started++; },
        busy: ()=>second.started > 0 };
    cpu.executors = ()=>[first, second];
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    for (const name of ['main', 'worker', 'other'])
    {
        sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name });
    }
    let nested = 0;
    /** @type {any} */ (first).pumpMemory = ()=>assert.fail('never re-enter an active link');
    second.pumpMemory = (/** @type {(reply: () => void) => void} */ answer)=>{
        answer(()=>{
            assert.match(sched.whereNow(sched.current()), /answering executor 2/);
            assert.equal(sched.pumpMemory(), 0, 'a page answer cannot pump its own link');
            nested++;
        });
        return 1;
    };
    first.step = /** @type {any} */ ((/** @type {(reply: () => void) => void} */ answer)=>{
        if (second.started && !nested)
        {
            answer(()=>{
                const before = sched.current();
                assert.match(sched.whereNow(before), /answering executor 1/);
                assert.equal(sched.pumpMemory(), 1);
                assert.equal(sched.current(), before);
                assert.match(sched.whereNow(before), /answering executor 1/);
            });
        }
        return null;
    });
    for (let turn = 0; turn < 4; turn++)
    {
        sched.runOnce();
    }
    assert.equal(nested, 1);
});

test('a parked thread woken onto another executor has what its call owes done first, there',
    ()=>{
    // GetOverlappedResult's count and answer: placed on another executor, the
    // thread runs there from its first instruction, so the work is done on
    // this thread before that executor is handed it, and its answer is the
    // call's.
        const { cpu } = twoExecutors();
        /** @type {any} */ (cpu).resumeContextAt = ()=>{};
        /** @type {string[]} */
        const order = [];
        const onExecutor = cpu.onExecutor;
        cpu.onExecutor = (index, work)=>{
            order.push(`executor ${index}`);
            onExecutor(index, work);
        };
        /** @type {number[]} */
        const answers = [];
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            onResume: (thread, reason, value)=>answers.push(value) });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
        sched.block(worker, 'an event');
        worker.parkedReturn = 0x401000;
        worker.waitResult = 1;
        worker.whenResumed = (/** @type {number} */ answer)=>{
            order.push(`owed ${answer}`);
            return 0;
        };
        assert.equal(sched.runOnce().ran, main);
        sched.wake(worker);
        sched.runOnce();
        assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');
        assert.deepEqual(order.filter(step=>step === 'owed 1' || step === 'executor 1').slice(0, 2),
            ['owed 1', 'executor 1'], 'the work before the executor is handed the thread');
        assert.deepEqual(answers, [0], 'the work\'s answer is the call\'s');
        assert.equal(worker.whenResumed, null, 'done once');
    });

test('a turn with nothing to run here leaves at once while a host call is still to answer', ()=>{
    // The answer comes through the event loop, which a wait for the other
    // executor holds back: with a game's sound thread on the other one, its
    // renderer waited for the graphics worker's answers a wait at a time.
    const { cpu, waits } = twoExecutors();
    let answering = false;
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        hostAnswering: ()=>answering });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    assert.equal(sched.runOnce().ran, main);
    assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');

    main.awaitingHost = true;
    const queued = sched.runOnce();
    assert.equal(queued.elsewhere, true);
    assert.deepEqual(waits, [4],
        'a caller parked on the guest\'s own queue: the turn waits for the other executor');

    answering = true;
    const left = sched.runOnce();
    assert.deepEqual({ elsewhere: left.elsewhere, rung: left.rung }, { elsewhere: true, rung: 0 },
        'it says where the bell stood, for its caller to wait for both');
    assert.deepEqual(waits, [4], 'and took no wait of its own');
});

test('a ready thread bound to an executor that is busy is waited for at the bell, not in rounds'
    + ' of asking', ()=>{
    const { cpu, waits } = twoExecutors();
    const [remote] = /** @type {any[]} */ (cpu.executors());
    const bell = cpu.executorBell();
    const wait = bell.wait;
    let rung = 0;
    bell.rung = ()=>rung;
    // The other one ends its slice while this one waits at the bell for the third time.
    bell.wait = (/** @type {number} */ seen, /** @type {number} */ ms)=>{
        rung += waits.length === 2 ? 1 : 0;
        return wait(seen, ms);
    };
    let looks = 0;
    remote.step = ()=>{
        assert.ok(++looks < 50, 'it asks and asks');
        return rung === 0 ? null : { instructions: 100, fault: null };
    };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    assert.equal(sched.runOnce().ran, main);
    assert.equal(sched.processorOf(worker), 1);
    sched.block(main, 'the worker');
    const bound = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'bound' });
    bound.affinityMask = 2;
    for (let turns = 0; waits.length < 3; turns++)
    {
        assert.ok(turns < 10);
        sched.runOnce();
    }
    assert.equal(waits.length, 3, 'one wait a look');
});

test('a thread ended by another executor\'s, as its own call begins here, makes no call, and what'
    + ' it was given is its own until its slice ends', ()=>{
    const { cpu } = twoExecutors();
    /** @type {any[]} */
    const retired = [];
    /** @type {any} */ (cpu).releaseContext = (/** @type {any} */ record)=>retired.push(record);
    /** @type {any} */
    let crossing = null;
    /** @type {any} */ (cpu).beforeTrap = (/** @type {any} */ told)=>{
        crossing = told;
    };
    let stops = 0;
    /** @type {any} */ (cpu).stop = ()=>stops++;
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    assert.equal(sched.runOnce().ran, main);
    assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');
    let asked = false;
    /** @type {any[]} */
    const seen = [];
    const [remote] = cpu.executors();
    /** @type {any} */ (remote).step = (/** @type {(reply: () => void) => void} */ answering)=>{
        if (asked)
        {
            asked = false;
            answering(()=>sched.terminate(main, 7));
        }
        return null;
    };
    let rung = 100;
    cpu.executorBell().rung = ()=>rung;
    /** @type {any} */ (cpu).runSlice = ()=>{
        asked = true;
        rung++;
        const stopped = stops;
        seen.push(crossing(true), sched.current(), stops - stopped, sched.running(main),
            retired.length);
        return 100;
    };
    sched.runOnce();
    assert.deepEqual(seen, [null, null, 1, true, 0],
        'no call, nobody current, its slice stopped; still on its stack');
    assert.equal(sched.running(main), false);
    assert.deepEqual(retired, [main.context]);
});

test('a thread ended or suspended while it runs on another executor stops there at its next call,'
    + ' and one that ended does not make it', ()=>{
    for (const [how, made] of /** @type {const} */ ([['terminate', null], ['suspend', true]]))
    {
        const { cpu } = twoExecutors();
        /** @type {any} */
        let crossing = null;
        /** @type {any} */ (cpu).beforeTrap = (/** @type {any} */ told)=>{
            crossing = told;
        };
        let stops = 0;
        /** @type {any} */ (cpu).stop = ()=>stops++;
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
        sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
        sched.runOnce();
        assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');
        /** @type {any[]} */
        const calls = [];
        const [remote] = cpu.executors();
        /** @type {any} */ (remote).step = (/** @type {(reply: () => void) => void} */ answering)=>{
            answering(()=>{
                const before = stops;
                calls.push([crossing(true), stops - before]);
            });
            return null;
        };
        sched.runOnce();
        assert.deepEqual(calls.at(-1), [true, 0], 'it runs, and calls');
        sched[how](worker, 3);
        calls.length = 0;
        sched.runOnce();
        assert.deepEqual(calls[0], [made, 1], how);
    }
});

test('a thread ended while it runs on another executor runs there until its slice ends, and the'
    + ' executor is told to end it', ()=>{
    // TerminateThread of a thread on another processor: until that one's
    // slice ends it still runs, on the stack and the blocks it was given, so
    // neither may go to another thread before.
    const { cpu, told } = twoExecutors();
    /** @type {any[]} */
    const retired = [];
    /** @type {any} */ (cpu).releaseContext = (/** @type {any} */ record)=>retired.push(record);
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    assert.equal(sched.runOnce().ran, main);
    assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');
    assert.deepEqual([sched.running(main), sched.running(worker)], [true, true]);

    told.goOn = null;
    sched.terminate(worker, 3);
    assert.equal(told.goOn, false, 'not kept past its slice');
    assert.equal(sched.running(worker), true, 'ended, still running there');
    assert.equal(retired.length, 0);
    const [remote] = cpu.executors();
    remote.step = ()=>({ instructions: 100, fault: null });
    sched.runOnce();
    assert.equal(sched.running(worker), false, 'given back at its slice\'s end');
    assert.deepEqual(retired, [worker.context]);

    // One ending itself here is on no executor once it has: what still runs
    // is the call that ended it.
    sched.terminate(main, 0);
    assert.equal(sched.running(main), false);
    assert.deepEqual(retired, [worker.context, main.context]);
});

test('a thread calling into the host often runs on the process\'s executor and no other', ()=>{
    // A game's sound thread, woken at priority 15, took the turn, and its
    // renderer -- a call into the host every hundred instructions -- went to
    // the other executor, every call a round trip back.
    const two = ()=>{
        const { cpu, told } = twoExecutors();
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const sound = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'sound' });
        Object.assign(sound, { home: 0, priority: 15 });
        Object.assign(main, { crossSeen: true, instructions: 1e9, crossRate: 1 / 100 });
        return { sched, main, sound, told };
    };

    // The sound thread computes: it takes the other executor, the renderer this one.
    const computing = two();
    Object.assign(computing.sound, { crossSeen: true, instructions: 1e9, crossRate: 1 / 100_000 });
    assert.equal(computing.sched.runOnce().ran, computing.main);
    assert.equal(computing.sched.processorOf(computing.sound), 1);

    // Both call into the host: they take turns here, as on one processor, the
    // one of higher priority first, and the other executor is not asked for.
    const calling = two();
    Object.assign(calling.sound, { crossSeen: true, instructions: 1e9, crossRate: 1 / 150 });
    assert.equal(calling.sched.runOnce().ran, calling.sound);
    assert.equal(calling.sched.processorOf(calling.main), 0,
        'the renderer waits for its turn here');

    // One placed there while it computed, calling into the host since: it is
    // let go at its slice's end, to come back here.
    computing.sound.crossRate = 1 / 150;
    computing.sched.runOnce();
    assert.equal(computing.told.goOn, false, 'the other executor gives it up');
});

test('a thread\'s calls into the host are counted over its instructions, not its slices', ()=>{
    // x264's frame threads woke, ran a few dozen instructions and called the
    // host to wait again between runs of millions: a call in a million
    // instructions, rated a call in 34 to 80 a slice at a time, and kept here.
    /** @type {() => void} */
    let crossing = ()=>{};
    const cpu = { ...fakeCpu(), beforeTrap: (/** @type {() => void} */ hook)=>{
        crossing = hook;
    } };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const frames = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'frames' });
    /** @param {number} instructions @param {number} calls */
    const slice = (instructions, calls)=>{
        cpu.runSlice = ()=>{
            for (let call = 0; call < calls; call++)
            {
                crossing();
            }
            return instructions;
        };
        sched.runOnce();
    };

    for (let round = 0; round < 8; round++)
    {
        slice(1_000_000, 0);
        slice(40, 1);
        slice(60, 1);
    }
    assert.ok(frames.crossRate < 1 / 300_000,
        `two calls a million instructions, not one in fifty (${frames.crossRate})`);
    assert.ok(frames.crossRate > 1 / 2_000_000, 'and the calls still count');

    // A steady rate is itself, whatever the slices: a renderer's call every
    // hundred instructions.
    const renderer = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'renderer' });
    sched.block(frames, 'done');
    for (let round = 0; round < 40; round++)
    {
        slice(1_000, 10);
        assert.ok(Math.abs(renderer.crossRate * 100 - 1) < 1e-9,
            `a call every hundred from its first turn on (${renderer.crossRate})`);
    }

    // One that calls as it starts and computes from then on is not taken for a caller for long.
    const computes = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'computes' });
    sched.block(renderer, 'done');
    slice(60, 3);
    assert.ok(computes.crossRate > 1 / 30_000);
    slice(100_000, 0);
    assert.ok(computes.crossRate < 1 / 30_000, `${computes.crossRate}`);
});

test('a call of another executor\'s thread is counted once, and its ask inside a slice here is no'
    + ' call of the thread here', ()=>{
    // The cpu layer tells of a trap the other executor raised as of one of
    // this one's, and of its ask inside a slice here too: counted at each,
    // a thread there read as calling twice as often as it did, and a thread
    // computing here as calling whenever the other asked.
    const { cpu } = twoExecutors();
    /** @type {(crossing?: boolean) => void} */
    let told = ()=>{};
    const sched = scheduled({
        cpu: { ...cpu, beforeTrap: (/** @type {(crossing?: boolean) => void} */ hook)=>{
            told = hook;
        } },
        switcher: createSwitcher({ cpu }), quantum: 5000,
    });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    const [remote] = cpu.executors();
    let calls = 0;
    remote.step = /** @type {any} */ ((/** @type {(reply: () => void) => void} */ around)=>{
        if (calls === 10)
        {
            return null;
        }
        calls++;
        around(()=>told(true));
        return null;
    });
    cpu.runSlice = ()=>{
        for (let ask = 0; ask < 5; ask++)
        {
            told(false);
        }
        return 1000;
    };
    for (let turn = 0; turn < 20; turn++)
    {
        sched.runOnce();
    }
    assert.equal(sched.processorOf(worker), 1, 'the worker ran on the other executor');
    assert.equal(calls, 10);
    assert.equal(worker.crossings, 10, 'each of its calls once');
    assert.equal(main.crossings, 0, 'and none of the other\'s asks as the main thread\'s');
    told(true);
    assert.equal(main.crossings, 1, 'a call of its own is one');
});

test('another executor\'s call the host answers later, answered inside a turn here, ends the'
    + ' turn', ()=>{
    // The answer's promise settles only once this executor is back in its event
    // loop: a thread loading a library on the other executor waited for the
    // whole solo turn of a main thread spinning on its exit code, a million
    // instructions per call (590 ms a round where 2 do).
    /** @param {boolean} held @returns {number} the stops asked of this executor's turn */
    const turn = held=>{
        const { cpu } = twoExecutors();
        /** @type {(crossing?: boolean) => boolean | void} */
        let told = ()=>true;
        let stops = 0;
        // The other executor's word, rung once its call is said.
        let rings = 0;
        const bell = cpu.executorBell();
        /** @type {(max: number) => number} */
        let slice = max=>max;
        const sched = scheduled({
            cpu: { ...cpu, stop: ()=>stops++, executorBell: ()=>({ ...bell, rung: ()=>rings }),
                runSlice: (/** @type {number} */ max)=>slice(max),
                beforeTrap: (/** @type {any} */ hook)=>{
                    told = hook;
                } },
            switcher: createSwitcher({ cpu }), quantum: 5000,
        });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
        assert.equal(sched.runOnce().ran, main);
        assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');
        // Its call is said while the main thread's slice runs here, and
        // answered at that slice's next back edge.
        const [remote] = cpu.executors();
        let said = false;
        remote.step = /** @type {any} */ ((/** @type {(reply: () => void) => void} */ around)=>{
            if (!said)
            {
                return null;
            }
            said = false;
            around(()=>{
                worker.awaitingHost = held;
            });
            return { instructions: 100, fault: null };
        });
        slice = ()=>{
            said = true;
            rings++;
            told(false);
            return 1000;
        };
        stops = 0;
        assert.equal(sched.runOnce().ran, main);
        return stops;
    };
    assert.equal(turn(false), 0, 'a call answered at once leaves the turn as it was');
    assert.equal(turn(true), 1, 'one the host answers later ends it');
});

test('another executor\'s ask inside an unbroken routine here is put off until the thread here is'
    + ' past it', ()=>{
    // A renderer played here was asked at a back edge inside a device routine
    // that held the device's lock; the answer, a call of the main thread on the
    // other executor, waited 200 ms for that lock and then broke it.
    const { cpu } = twoExecutors();
    /** @type {(crossing?: boolean) => boolean | void} */
    let told = ()=>true;
    let eip = 0x6000;
    /** @type {{ eip: number, put: boolean | void, answers: number }[]} */
    const asks = [];
    const machine = {
        ...cpu,
        eip: ()=>eip,
        beforeTrap: (/** @type {(crossing?: boolean) => boolean | void} */ hook)=>{
            told = hook;
        },
        runSlice: ()=>{
            for (eip of [0x5010, 0x5030, 0x6000])
            {
                const before = answered;
                const put = told(false);
                asks.push({ eip, put, answers: answered - before });
            }
            return 1000;
        },
    };
    let answered = 0;
    const [remote] = cpu.executors();
    remote.step = ()=>{
        answered++;
        return null;
    };
    const sched = scheduled({ cpu: machine, switcher: createSwitcher({ cpu: machine }),
        quantum: 5000 });
    sched.atomicCode(0x5000, 0x40);
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    assert.equal(sched.runOnce().ran, main);
    assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');
    assert.deepEqual(asks, [
        { eip: 0x5010, put: false, answers: 0 },
        { eip: 0x5030, put: false, answers: 0 },
        { eip: 0x6000, put: true, answers: 1 },
    ], 'put off inside the routine, answered past it');
    assert.equal(JSON.parse(JSON.stringify(sched.diagnostics())).asksPutOff, 2);
});

test('a thread pinned to the first processor has it played by another'
    + ' executor, this one keeping to the host\'s answers, and is told it is on the first still',
()=>{
    // A game's main thread, pinned to the first processor, took four tenths of
    // this executor while its render thread, on another, waited half its time
    // for the answers this executor gives.
    const { cpu, told } = twoExecutors();
    const [remote] = cpu.executors();
    remote.step = ()=>{
        if (remote.started === 0 || told.goOn !== false)
        {
            return null;
        }
        remote.started = 0;
        told.goOn = null;
        return { instructions: 1000, fault: null };
    };
    /** @type {string[]} */
    const here = [];
    const machine = {
        ...cpu,
        runSlice: (/** @type {number} */ max)=>{
            here.push(sched.current()?.name ?? '-');
            return max;
        },
    };
    const sched = scheduled({ cpu: machine, switcher: createSwitcher({ cpu: machine }),
        quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'sound' });
    main.affinityMask = 0b01;
    for (let turn = 0; turn < 6; turn++)
    {
        sched.runOnce();
    }
    assert.match(String(sched.diagnostics().played), /^1,0 after 1$/,
        'the first processor played by the other executor, this one the second');
    assert.equal(sched.processorOf(main), 0, 'main is told of its own processor');
    const after = here.slice(here.lastIndexOf('main') + 1);
    assert.ok(!after.includes('main') && here.slice(-3).every(name=>name !== 'main'),
        `main no longer runs here: ${here.join(' ')}`);
    assert.ok(here.includes('sound'), 'a thread with no mask still may');

    // With no thread pinned to the first processor, every executor plays its own.
    const plain = scheduled({ cpu: machine, switcher: createSwitcher({ cpu: machine }),
        quantum: 5000 });
    plain.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'free' });
    plain.create({ entry: 1, stackTop: 2, tebAddress: 0xd000, name: 'other' });
    for (let turn = 0; turn < 4; turn++)
    {
        plain.runOnce();
    }
    assert.equal(plain.diagnostics().played, '', 'no trade');
});

test('a thread this executor keeps calling back from the other one stays here a while', ()=>{
    // A game's sound thread, placed on the other executor whenever it was ready
    // beside the renderer, was called back 1 312 times of 1 319 as the renderer
    // waited on it: the two took turns, each run there a round trip.
    const { cpu, told } = twoExecutors();
    const [remote] = cpu.executors();
    // The other executor's slice ends when it is told to give its thread up.
    remote.step = ()=>{
        if (remote.started === 0 || told.goOn !== false)
        {
            return null;
        }
        remote.started = 0;
        told.goOn = null;
        return { instructions: 1000, fault: null };
    };
    let clock = 0;
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        wall: ()=>clock });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const sound = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'sound' });
    // The renderer calls into the host and stays here, computing a whole slice;
    // the sound thread, a fifth of that beside it (it ran 3% of the instructions).
    Object.assign(main, { crossSeen: true, instructions: 1e9, crossRate: 1 / 100 });
    cpu.runSlice = (/** @type {number} */ max)=>max;
    /** Both ready: where the sound thread goes, then the renderer waits on it. */
    const round = ()=>{
        assert.equal(sched.runOnce().ran, main);
        const where = sched.processorOf(sound);
        if (where === 1)
        {
            // The sound thread set the renderer's event from there before: the two hand off.
            sound.wokeHereAt = clock;
            sched.block(main, 'the sound');
            assert.equal(sched.runOnce().ran, sound,
                'left nothing to run here, it calls the sound back and runs it');
            sched.wake(main);
        }
        return where;
    };

    assert.deepEqual([round(), round(), round()], [1, 1, 1],
        'called back once and twice, it still goes there');
    assert.equal(round(), 0, 'called back three times running, it takes its turns here');
    assert.equal(remote.started, 0, 'and the other executor is not started for it');
    clock += 3000;
    assert.equal(round(), 1, 'three seconds on, it tries the other executor again');
});

test('a thread that may run only here takes this executor\'s turn from one that may run on'
    + ' another left free, which runs there', ()=>{
    // Call of Duty 4 pinned its main thread to a processor this executor
    // played; a thread of its own at priority 15, pinned nowhere and made at
    // home here, took this executor each time both were ready, and the main
    // thread waited for it while the other executor idled 280 s of a 400 s run.
    // A thread pinned to the first processor, waiting, has this executor play
    // the second (`freeTarget`): the main thread, pinned to it, may run only here.
    const { cpu } = twoExecutors();
    const [remote] = cpu.executors();
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const mixer = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'mixer' });
    const first = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'first' });
    first.affinityMask = 0b01;
    sched.block(first, 'its own wait');
    main.affinityMask = 0b10;
    // THREAD_PRIORITY_TIME_CRITICAL, at home here as one made before the other executor opened.
    mixer.priority = 15;
    mixer.home = 0;
    assert.equal(sched.runOnce().ran, main, 'the main thread runs here');
    assert.deepEqual([remote.started, sched.processorOf(mixer), sched.processorOf(main)],
        [1, 0, 1], 'and the one that may run anywhere, on the other executor');
});

test('a thread that may run only here, readied in the slice of one that may run on another'
    + ' executor left free, ends that slice, and the two run at once', ()=>{
    // The same game's main thread woke thread-3 and waited for it; thread-3,
    // alone and running here, woke the main thread in turn and went on, and the
    // main thread waited out its turn, the other executor idle. The main thread
    // may run only here, as above.
    const { cpu } = twoExecutors();
    const [remote] = cpu.executors();
    let stops = 0;
    const sched = scheduled({
        cpu: { ...cpu,
            stop: ()=>{
                stops++;
            },
            // The worker, running here, wakes the main thread.
            runSlice: (/** @type {number} */ max)=>{
                if (sched.current() === worker && main.state === ThreadState.BLOCKED)
                {
                    sched.wake(main);
                }
                return max;
            } },
        switcher: createSwitcher({ cpu }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    const first = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'first' });
    first.affinityMask = 0b01;
    sched.block(first, 'its own wait');
    main.affinityMask = 0b10;
    worker.home = 0;
    sched.block(main, 'the worker');
    assert.equal(sched.runOnce().ran, worker, 'the worker alone runs here');
    assert.equal(stops, 1, 'and its slice ends as it wakes the main thread');
    assert.equal(sched.runOnce().ran, main, 'the main thread takes this executor');
    assert.deepEqual([remote.started, sched.processorOf(worker)], [1, 0],
        'and the worker goes on on the other');
});

test('a thread whose mask names only processors whose executors cannot open runs where any may',
    ()=>{
        // An engine timing each processor pins its process to each in turn;
        // with the executor of one it named failed to open, the thread had
        // nowhere it could run, and the run stopped with no thread left.
        const { cpu } = twoExecutors();
        const sched = scheduled({ cpu: { ...cpu, processors: ()=>4,
            wantExecutor: ()=>false }, switcher: createSwitcher({ cpu }), quantum: 5000 });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        main.affinityMask = 1 << 2;
        assert.equal(sched.runOnce().ran, main);

        // And with no other executor open at all.
        const alone = fakeCpu();
        const single = scheduled({
            cpu: { ...alone, executors: ()=>[], processors: ()=>4, wantExecutor: ()=>false },
            switcher: createSwitcher({ cpu: alone }), quantum: 5000 });
        const first = single.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        first.affinityMask = 1 << 1;
        assert.equal(single.runOnce().ran, first);
    });

test('an executor is opened for a ready thread that may run on it, and for no other', ()=>{
    /**
     * What a turn asks for: `masks` a ready thread each, 0 for none, 'host' for one bound
     * to the host; `open` whether executor 1 is, of the four there may be.
     *
     * @param {(number | 'host')[]} masks @param {boolean} open
     */
    const asked = (masks, open)=>{
        const { cpu } = twoExecutors();
        const [remote] = cpu.executors();
        /** @type {Set<number>} */
        const wanted = new Set();
        let now = 0;
        const sched = scheduled({ cpu: { ...cpu, executors: ()=>(open ? [remote] : []),
            processors: ()=>4, canOpen: ()=>true,
            wantExecutor: (/** @type {number} */ index)=>{
                wanted.add(index);
                return true;
            } }, switcher: createSwitcher({ cpu }), quantum: 5000, wall: ()=>(now += 0.01) });
        masks.forEach((mask, index)=>{
            const thread = sched.create({ entry: 1, stackTop: 2,
                tebAddress: 0xa000 + index * 0x1000, name: `thread ${index}` });
            if (mask === 'host')
            {
                Object.assign(thread, { crossSeen: true, instructions: 1e9, crossRate: 1 / 100 });
            }
            else if (mask !== 0)
            {
                thread.affinityMask = mask;
            }
        });
        // Its slice lasts a few looks of this one.
        let looks = 0;
        remote.step = ()=>{
            if (remote.started === 0 || ++looks % 6 !== 0)
            {
                return null;
            }
            remote.started = 0;
            return { instructions: 1000, fault: null };
        };
        for (let turn = 0; turn < 4; turn++)
        {
            sched.runOnce();
        }
        return [...wanted];
    };
    const [HERE, NEXT, NEXT_OR_LAST] = [0b1, 0b10, 0b1010];
    assert.deepEqual(asked([HERE, HERE], false), [], 'both may run only here');
    assert.deepEqual(asked([HERE, HERE], true), [], 'nor would a third executor take them');
    assert.deepEqual(asked([0, NEXT, NEXT], true), [], 'both wait for the one that is open');
    assert.deepEqual(asked([0, NEXT], true), [], 'one each');
    assert.deepEqual(asked([0, 0, 0], true), [2], 'one more than there are');
    assert.deepEqual(asked(['host', 'host'], false), [], 'bound to the host: it is here');
    assert.deepEqual(asked(['host', 0], false), [1]);
    assert.deepEqual(asked([0, 0, 0], false), [1, 2]);
    assert.deepEqual(asked([0, HERE], false), [1], 'the one that may go asks, whoever is first');
    assert.deepEqual(asked([0, NEXT, NEXT_OR_LAST], true), [3], 'the one its mask names');
});

test('a thread called back after doing as much beside this executor as it did keeps the other one',
    ()=>{
        // A game's render thread, the main thread waiting on it some 1 400 times
        // a second while both computed between: called back at each wait and kept
        // here, the two took turns at full slices while the other executors idled.
        const { cpu, told } = twoExecutors();
        const [remote] = cpu.executors();
        // Each slice does enough work beside the main thread to keep its executor.
        let retired = 3000;
        remote.step = ()=>{
            if (remote.started === 0 || told.goOn !== false)
            {
                return null;
            }
            remote.started = 0;
            told.goOn = null;
            return { instructions: retired++, fault: null };
        };
        let clock = 0;
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            wall: ()=>clock });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const render = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'render' });
        Object.assign(main, { crossSeen: true, instructions: 1e9, crossRate: 1 / 100 });
        cpu.runSlice = (/** @type {number} */ max)=>max;
        /** Both ready, then the main thread waits on the render thread. */
        const round = ()=>{
            assert.equal(sched.runOnce().ran, main);
            const where = sched.processorOf(render);
            if (where === 1)
            {
                // The render thread signalled the frame from there before: the two hand off.
                render.wokeHereAt = clock;
                sched.block(main, 'the frame');
                assert.equal(sched.runOnce().ran, render, 'called back, it finishes here');
                sched.wake(main);
            }
            return where;
        };

        for (let i = 0; i < 1030; i++)
        {
            // Whether they take turns by now is tried anew each second.
            clock += 1000;
            assert.equal(round(), 1);
        }
        const rows = sched.diagnostics().recentRecalls.split(' | ');
        assert.equal(rows.length, 1024);
        assert.equal(rows[0], 'render 3006/5000 beside');
        assert.equal(rows.at(-1), 'render 4029/5000 beside');

        assert.equal(sched.runOnce().ran, main);
        sched.block(main, 'the frame');
        assert.notEqual(sched.runOnce().ran, render, 'waited on again in the same second, it is'
            + ' not called back');
        assert.equal(sched.processorOf(render), 1, 'and goes on there');
    });

test('a thread elsewhere that wakes none of this executor\'s is called back only once it idled',
    ()=>{
        // A .NET game's loader went on elsewhere while the thread drawing its
        // loading screen waited out each frame here; called back at every wait,
        // the two took turns here while the other executor idled.
        const { cpu, told } = twoExecutors();
        const [remote] = cpu.executors();
        remote.step = ()=>{
            if (remote.started === 0 || told.goOn !== false)
            {
                return null;
            }
            remote.started = 0;
            told.goOn = null;
            return { instructions: 1000, fault: null };
        };
        let clock = 0;
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            wall: ()=>clock });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const loader = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'loader' });
        Object.assign(main, { crossSeen: true, instructions: 1e9, crossRate: 1 / 100 });
        cpu.runSlice = (/** @type {number} */ max)=>max;
        assert.equal(sched.runOnce().ran, main);
        assert.equal(sched.processorOf(loader), 1, 'the loader goes to the other executor');
        sched.block(main, 'a frame\'s wait');
        assert.notEqual(sched.runOnce().ran, loader, 'idle a moment, the loader stays there');
        assert.equal(sched.processorOf(loader), 1);
        clock += 25;
        assert.equal(sched.runOnce().ran, loader, 'idle past 20 ms, it is called back');
    });

test('no turn runs past the soonest deadline at the executor\'s rate: the wait due then ends'
    + ' at the turn\'s end, not a quantum later', ()=>{
    // A multimedia timer thread, time-critical, woke behind a game thread's
    // whole quantum: a tick late by milliseconds one time in three.
    let wall = 0;
    let clock = 0;
    const cpu = fakeCpu(Infinity);
    cpu.runSlice = max=>{
        // A thousand instructions a millisecond, by both clocks.
        wall += max / 1000;
        clock += max / 1000;
        return max;
    };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        soloQuantum: 40_000, wall: ()=>wall, now: ()=>clock });
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    const timer = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'timer' });
    sched.block(timer, 'an event nobody sets');
    assert.equal(sched.runOnce().instructions, 40_000, 'alone and no deadline: a solo turn');
    sched.block(timer, 'a timed wait', { deadline: clock + 3 });
    const turn = sched.runOnce();
    assert.equal(turn.ran, a);
    assert.equal(turn.instructions, 3000, 'three milliseconds of a, to the deadline');
    sched.runOnce();
    assert.equal(timer.state === ThreadState.READY || sched.current() === timer, true,
        'and the wait ended there');
});

test('a thread here whose deadline passes while another executor\'s thread keeps ringing runs'
    + ' in that same turn', ()=>{
    // The turn waited for the other executor round and round while its thread
    // rang, and moved neither the clock nor the deadlines: a game's Sleep(1)
    // lasted until the sound thread beside it stopped, 10 ms and more.
    const { cpu } = twoExecutors();
    let clock = 0;
    let rings = 0;
    const bell = cpu.executorBell();
    // Twenty rings, then quiet: the turn has to have run main by then.
    bell.rung = ()=>Math.min(rings, 20);
    bell.wait = ()=>{
        rings++;
        return 0;
    };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        now: ()=>clock, refreshClock: ()=>{
            clock += 0.5;
        } });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    assert.equal(sched.runOnce().ran, main);
    assert.equal(sched.processorOf(worker), 1, 'the worker runs on the other executor');
    const [remote] = cpu.executors();
    // The worker's slice goes on, a word rung each time it is looked at.
    remote.step = ()=>null;
    sched.block(main, 'Sleep', { deadline: clock + 1 });
    const turn = sched.runOnce();
    assert.equal(turn.ran, main, 'main woke at its deadline and ran in the same turn');
    assert.ok(rings <= 4, `after the rings that took the clock past it: ${rings}`);
});

test('a stack pointer past its stack into memory no stack of its own holds stops the process', ()=>{
    // Translated pushes test no page, so a thread whose stack ran out walked on
    // through what lay below its stack, the engine's tables among it, and the
    // engine's thread hung on the hash it wrote over. A fiber's stack is writable
    // memory of another kind the program allocated, and runs on.
    /** @type {Record<string, any>} */
    const regions = {
        neighbour: { kind: 'stack', access: 'rw' },
        engine: { kind: 'reserved', access: 'none' },
        fiber: { kind: 'virtual', access: 'rw' },
    };
    for (const [where, region] of Object.entries(regions))
    {
        /** @type {{ name: string, eip: number, detail: string }[]} */
        const faults = [];
        let esp = 0x1ff000;
        const cpu = { ...fakeCpu(), readReg32: ()=>esp, eip: ()=>0x401234,
            raiseFault: (/** @type {any} */ fault)=>faults.push(fault) };
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            regionAt: ()=>region });
        sched.create({ entry: 1, stackTop: 0x200000, stackLimit: 0x100000, tebAddress: 0xa000,
            name: 'main' });
        sched.runOnce();
        assert.equal(faults.length, 0, `${where}: inside its stack, nothing`);
        esp = 0xff000;
        sched.runOnce();
        sched.runOnce();
        if (where === 'fiber')
        {
            assert.equal(faults.length, 0, 'a stack the program made runs on');
        }
        else
        {
            assert.equal(faults.length, 1, `${where}: told once`);
            assert.equal(faults[0].name, 'stack overflow');
            assert.equal(faults[0].eip, 0x401234);
            assert.match(faults[0].detail, /main's stack pointer 0xff000 is past/);
        }
    }
});

test('a stack pointer below its stack in no memory is a number: the stores through it are tested',
    ()=>{
        /** @type {string[]} */
        const tested = [];
        let esp = 0xff000;
        const cpu = { ...fakeCpu(), readReg32: ()=>esp,
            raiseFault: ()=>assert.fail('stopped on a number'),
            testStacks: (/** @type {string} */ said)=>tested.push(said) };
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            regionAt: ()=>undefined });
        sched.create({ entry: 1, stackTop: 0x200000, stackLimit: 0x100000, tebAddress: 0xa000,
            name: 'main' });
        sched.runOnce();
        assert.deepEqual(tested, ['main\'s stack pointer at 0xff000, in no memory']);
        esp = 0x7;
        sched.runOnce();
        assert.equal(tested.length, 1, 'none lies below 64 KiB for a push to reach');
        esp = 0x5000000;
        sched.runOnce();
        assert.equal(tested.length, 2, 'above its stack as below it');
    });

test('past a stack the program made itself there is no overflow of the thread\'s to tell', ()=>{
    for (const [esp, kind, faults] of /** @type {const} */ ([
        [0x100040, 'stack', 1], [0xff000, 'gap', 1], [0x80000, 'arena', 0],
        [0x5000000, 'arena', 0]]))
    {
        let told = 0;
        const cpu = { ...fakeCpu(), readReg32: ()=>0x1ff000, raiseFault: ()=>told++ };
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            regionAt: ()=>(kind === 'gap' ? undefined : { kind, access: 'rw' }) });
        sched.create({ entry: 1, stackTop: 0x200000, stackLimit: 0x100000, tebAddress: 0xa000,
            name: 'main' });
        sched.runOnce();
        const running = sched.current();
        assert.notEqual(running, null);
        sched.stackOverflowed(esp);
        assert.equal(told, faults, `0x${esp.toString(16)} in ${kind}`);
    }
});

test('a ready thread whose own executor is busy runs here before a thread it outranks', ()=>{
    // A game's sound thread, at a priority above the others and homed on an
    // executor its renderer held, waited there for 40 to 900 ms while this one
    // ran a thread below it: its buffer ran dry and the sound broke. Windows
    // runs the highest priority thread ready.
    const { cpu } = twoExecutors();
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const renderer = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'renderer' });
    assert.equal(sched.runOnce().ran, main);
    assert.equal(sched.processorOf(renderer), 1, 'the renderer holds the other executor');
    const sound = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'sound' });
    Object.assign(sound, { home: 1, priority: 2 });
    assert.equal(sched.runOnce().ran, sound, 'the sound thread runs here, over main');
});

test('a turn on two executors chooses without making lists, records or iterators', async()=>{
    // A game's engine thread turns thousands of times a second: the choice's
    // splices, its Map of placements walked by iterators, a record and two
    // closures a placement, and its lists emptied by their length (each push
    // then made a new store) were 1.6 KB a turn of three threads on two
    // executors (node). What is left is the turn's answer: some 100 bytes run
    // alone, 370 once the other tests' cpus have made the scheduler's code polymorphic.
    const { cpu } = twoExecutors();
    // A context captured into the thread's own record, as the engine's is.
    /** @type {any} */ (cpu).captureContext = (/** @type {any} */ context)=>context ?? { saved: true };
    // A fractional slice exercises the scheduler's clocks as well as the choice.
    const remotes = cpu.executors();
    cpu.executors = ()=>remotes;
    const ticks = new Float64Array(1);
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        now: ()=>ticks[0], wall: ()=>(ticks[0] += 0.125) });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    const worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xc000, name: 'third' });
    sched.runOnce();
    assert.equal(sched.processorOf(worker), 1, 'the worker holds the other executor');
    const bytes = await bytesPerCall(()=>{
        sched.runOnce();
    });
    assert.ok(bytes < 512, `${bytes.toFixed(0)} bytes a turn`);
});

test('a ready thread another suspends and resumes, suspended at every turn\'s end, gets its turn',
    ()=>{
        // A quantum counted in instructions ends at the same place of a loop
        // that suspends and resumes a thread; there, between the SuspendThread
        // and the ResumeThread, the thread was suspended at every choice and
        // never ran (decisions A298). The main thread resumes it and suspends it
        // again just before each of its slices ends; a stop asked at the resume
        // ends the slice there, as the trap that answers ResumeThread does.
        let stopped = false;
        /** @type {string[]} */
        const ran = [];
        /** @type {any} */
        let sched = null;
        /** @type {any} */
        let worker = null;
        let running = 0;
        const cpu = { ...fakeCpu(),
            stop: ()=>{
                stopped = true;
            },
            /** @param {any} context @param {number} threadBase */
            restoreContext: (context, threadBase)=>{
                running = threadBase;
            },
            /** @param {number} max */
            runSlice: (/** @type {number} */ max)=>{
                stopped = false;
                ran.push(running === 0xa000 ? 'main' : 'worker');
                if (running === 0xa000)
                {
                    sched.resume(worker);
                    if (stopped)
                    {
                        return max / 2;
                    }
                    sched.suspend(worker);
                }
                return max;
            } };
        sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
        sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        worker = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
        sched.suspend(worker);
        for (let turn = 0; turn < 20; turn++)
        {
            sched.runOnce();
        }
        assert.ok(ran.includes('worker'), `the worker ran in 20 turns: ${ran.join(' ')}`);
        assert.ok(ran.indexOf('worker') <= 4, `within a few: ${ran.join(' ')}`);
    });

// A slice that ended on a frame whose bytes this thread's own event loop brings back (an
// image's block fetched again): the thread waits for their commit, no slice given it
// meanwhile, and the loop driving the executor is handed that commit to wait on.
test('a thread whose slice ended on a frame not back waits for its commit, given no slice'
    + ' meanwhile', async()=>{
    /** @type {(come: boolean) => void} */
    let commit = ()=>{};
    /** @type {Promise<boolean> | null} */
    let coming = null;
    /** @type {string[]} */
    const ran = [];
    let at = 0;
    const cpu = { ...fakeCpu(), eip: ()=>at,
        runSlice: ()=>{
            ran.push(at === 0x1000 ? 'main' : 'worker');
            if (at === 0x1000 && ran.filter(name=>name === 'main').length === 1)
            {
                coming = new Promise(resolve=>{
                    commit = resolve;
                });
            }
            return 100;
        },
        frameComing: ()=>{
            const awaited = coming;
            coming = null;
            return awaited;
        },
        captureContext: ()=>({ eip: at }),
        restoreContext: (/** @type {any} */ context)=>{
            at = context.eip;
        } };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000 });
    const main = sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
    sched.create({ entry: 0x3000, stackTop: 0x4000, tebAddress: 0, name: 'worker' });
    assert.equal(sched.framesComing(), null, 'none waits yet');
    sched.runOnce();
    assert.equal(main.state, ThreadState.BLOCKED, 'parked on the commit');
    const comes = sched.framesComing() ?? assert.fail('the loop is handed the commit');
    sched.runOnce();
    sched.runOnce();
    assert.deepEqual(ran, ['main', 'worker', 'worker'], 'no slice of its own meanwhile');
    commit(true);
    await comes;
    assert.equal(main.state, ThreadState.READY, 'ready once it came');
    assert.equal(sched.framesComing(), null);
    sched.runOnce();
    sched.runOnce();
    assert.ok(ran.slice(3).includes('main'), 'and it runs again');
});

// What a thread waits for outside the machine - a frame's bytes, an answer of another thread -
// comes when it comes, the process ended or not.
test('what a thread waited for comes after its process ended, and wakes nobody', async t=>{
    /** @type {unknown[]} */
    const thrown = [];
    const heard = (/** @type {unknown} */ reason)=>thrown.push(reason);
    process.on('unhandledRejection', heard);
    t.after(()=>process.off('unhandledRejection', heard));
    for (const [how, settle] of /** @type {[string, (resolve: any, reject: any) => void][]} */ ([
        ['come', resolve=>resolve(true)], ['refused', (_, reject)=>reject(new Error('gone'))]]))
    {
        /** @type {() => void} */
        let commit = ()=>{};
        const cpu = { ...fakeCpu(), frameComing: ()=>new Promise((resolve, reject)=>{
            commit = ()=>settle(resolve, reject);
        }) };
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000 });
        const main = sched.create({ entry: 0x1000, stackTop: 0x2000, tebAddress: 0, name: 'main' });
        const slept = sched.create({ entry: 0x3000, stackTop: 0x4000, tebAddress: 0, name: 'b' });
        sched.block(slept, 'an answer');
        sched.runOnce();
        assert.equal(main.state, ThreadState.BLOCKED, 'parked on the commit');
        const comes = sched.framesComing();
        sched.dispose();
        commit();
        await comes;
        await new Promise(resolve=>setImmediate(resolve));
        assert.deepEqual(thrown, [], how);
        // Whoever else kept one of its threads: another process's object, a caller's promise.
        assert.equal(sched.wake(slept), false);
    }
});

test('a scheduler makes no memory of its own: its tables are its caller\'s to place', ()=>{
    const cpu = fakeCpu();
    const switcher = createSwitcher({ cpu });
    // Typed as a caller that leaves them out, which the declaration refuses already.
    /** @type {(options: any) => unknown} */
    const unchecked = createScheduler;
    assert.throws(()=>unchecked({ cpu, switcher }), TypeError);
    assert.throws(()=>unchecked({ cpu, switcher, pages: schedulerTables().pages }), TypeError);
});

test('mutex ownership resolves only a live thread without taking a thread snapshot', ()=>{
    const { sched } = scheduler();
    const a = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'a' });
    const b = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'b' });
    const snapshot = sched.all();
    snapshot.pop();
    assert.equal(sched.walk(), sched.walk(), 'a synchronous reader walks the live list');
    assert.deepEqual([...sched.walk()], [a, b]);
    assert.equal(sched.liveThread(a.id), a);
    sched.terminate(a, 0);
    assert.equal(sched.liveThread(a.id), null);
    assert.equal(sched.liveThread(b.id), b);
    assert.equal(sched.liveThread(-1), null);
});

test('thread identity, wait and exit state occupy a private Cellar row until teardown', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const place = t.mock.method(run, 'place');
    const give = t.mock.method(run, 'give');
    const cpu = fakeCpu();
    const sched = scheduled({ run, cpu, switcher: createSwitcher({ cpu }) });
    const first = sched.create({ entry: 0x100000300, stackTop: 0x8000, tebAddress: 0x2000 });
    const buffer = /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (run.memory.buffer));
    const tables = ()=>place.mock.calls.filter(call=>call.arguments[1]?.name === 'rows');
    // The first row: its type, its thread's id, and then the fields as they are declared.
    const cells = new Float64Array(buffer, tables()[0].result, 16);
    assert.equal(cells[1], first.id);
    const row = 0;
    const slots = { get: (/** @type {number} */ _, /** @type {number} */ column)=>cells[column],
        set: (/** @type {number} */ _, /** @type {number} */ column, /** @type {number} */ value)=>{
            cells[column] = value;
        } };
    assert.equal(first.stackLimit, undefined);
    assert.equal(first.exitCode, null);
    assert.equal(first.suspendCount, 0);
    assert.equal(first.frozen, 0);
    first.cpuMs = 0.125;
    first.instructions = 2 ** 32 + 3;
    assert.equal(slots.get(row, 2), 0x100000300);
    assert.equal(slots.get(row, 3), 0x2000);
    assert.equal(slots.get(row, 4), first.stackTop);
    assert.equal(slots.get(row, 5), first.stackTop, 'its stack ends where it starts, unless told');
    slots.set(row, 7, -2);
    assert.equal(first.priority, -2);
    sched.suspend(first);
    assert.equal(slots.get(row, 8), 1);
    sched.resume(first);
    assert.equal(slots.get(row, 8), 0);
    sched.terminate(first, 0xffffffff);
    assert.equal(slots.get(row, 10), 0xffffffff);
    assert.equal(slots.get(row, 11), -1);
    assert.equal(first.state, ThreadState.TERMINATED);
    for (let i = 0; i < 32; i++)
    {
        sched.create({ entry: 1, stackTop: 0x4000, tebAddress: 0, stackLimit: 0x3000 });
    }
    assert.equal(tables().length, 2);
    assert.equal(first.exitCode, 0xffffffff, 'a handle can still read the exit code');
    assert.equal(first.cpuMs, 0.125);
    assert.equal(first.instructions, 2 ** 32 + 3);
    sched.dispose();
    sched.dispose();
    // The queue's places with them.
    assert.deepEqual(give.mock.calls.map(call=>call.arguments[0]).sort((a, b)=>a - b),
        place.mock.calls.map(call=>call.result).sort((a, b)=>Number(a) - Number(b)));
    assert.throws(()=>first.id, /released/);
    assert.throws(()=>first.cpuMs, /released/);
});

test('a wake counts its wait against the first strictly larger time bound', async()=>{
    const cpu = fakeCpu();
    let now = 0;
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        wall: ()=>now });
    const thread = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'reader' });
    for (const ms of [0, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 5, 20])
    {
        now = 0;
        sched.block(thread, 'an event');
        now = ms;
        sched.wake(thread);
    }
    assert.deepEqual(thread.blockedFor, [1, 1, 1, 1, 1, 1, 1, 1, 1]);
    const made = await bytesPerCall(()=>{
        sched.block(thread, 'an event');
        sched.wake(thread);
    });
    assert.ok(made < 8, `${made} bytes a wake`);
});

test('a turn inside one long copy is no idle one, and the next is reckoned by what it moved', ()=>{
    // One `rep movsd` that goes on: nothing retired, a whole budget of work done in a ms.
    let ms = 0;
    /** @type {number[]} */
    const asked = [];
    const cpu = { ...fakeCpu(), runSlice: (/** @type {number} */ max)=>{
        asked.push(max);
        ms += 1;
        return 0;
    }, sliceWork: ()=>asked[asked.length - 1] };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 1000,
        turnMs: 4, wall: ()=>ms });
    for (const entry of [0x1000, 0x3000])
    {
        sched.create({ entry, stackTop: entry + 0x1000, tebAddress: 0, name: `${entry}` });
    }
    const turn = sched.runOnce();
    assert.equal(turn.instructions, 0);
    assert.equal(turn.worked, 1000);
    for (let k = 0; k < 8; k++)
    {
        sched.runOnce();
    }
    assert.ok((asked.at(-1) ?? 0) > 2000, `asked ${asked.join()}`);
    assert.equal(sched.diagnostics().overruns, 0);
});

test('a thread asleep here wakes as its time comes, though the other executor was answered since'
    + ' the clock was last moved, and runs in that same turn', ()=>{
    const { cpu, waits } = twoExecutors();
    /** Host time, and the guest's clock as last brought up to it. */
    let host = 100;
    let guest = host;
    const sched = scheduled({ switcher: createSwitcher({ cpu }), quantum: 5000,
        now: ()=>guest, wall: ()=>host, refreshClock: ()=>{
            guest = host;
        }, cpu: { ...cpu, executorBell: ()=>({ ...cpu.executorBell(),
            wait: (/** @type {number} */ seen, /** @type {number} */ ms)=>{
                waits.push(ms);
                host += ms;
            } }) } });
    const sleeper = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'sleeper' });
    const busy = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'busy' });
    busy.affinityMask = 0b10;
    sched.block(sleeper, 'a timer', { deadline: 103 });
    // Each look at the other executor answers a call of 0.75 ms.
    cpu.executors()[0].step = ()=>{
        host += 0.75;
        return null;
    };
    let turns = 0;
    let ran = null;
    while (ran !== sleeper && turns++ < 10)
    {
        ({ ran } = sched.runOnce());
    }
    assert.equal(ran, sleeper);
    assert.ok(waits.length > 0, 'it was waited for');
    assert.equal(turns, 1, 'the turn whose wait its time ended runs it');
    assert.ok(host <= 103 + 0.75, `${host - 103} ms late: no more than the last call answered`);
});


test('a long slice here is told of from where it began, one elsewhere counted within it', ()=>{
    let wall = 0;
    let rung = 0;
    /** @type {any} */
    let beside = null;
    let crossing = ()=>{};
    let counted = 0;
    const remote = { index: 1, busy: ()=>beside !== null, ending: ()=>false, retiredSoFar: ()=>0,
        start(){ beside = { ends: wall + 1 }; },
        step(){
            if (beside === null || wall < beside.ends)
            {
                return null;
            }
            beside = null;
            counted++;
            return { instructions: 100, fault: null };
        } };
    /** @type {[string, number][]} */
    const told = [];
    const FROM = 0x12340;
    const cpu = { ...fakeCpu(Infinity), executors: ()=>[remote], processors: ()=>2,
        executorBell: ()=>({ rung: ()=>rung, goOn(){}, hold(){}, wait(){} }),
        onExecutor: (/** @type {number} */ _, /** @type {() => void} */ run)=>run(),
        eip: ()=>(sched.current() === main && wall === 0 ? FROM : 0x999),
        beforeTrap: (/** @type {() => void} */ asked, /** @type {() => void} */ after)=>{
            crossing = ()=>{
                asked();
                after();
            };
        },
        runSlice: ()=>{
            wall += 4;
            rung++;
            crossing();
            assert.ok(counted > 0, 'the slice elsewhere ended within this one');
            wall += 4;
            return 1000;
        } };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000, turnMs: 0.25,
        wall: ()=>wall, now: ()=>wall,
        heldLong: (/** @type {any} */ thread, /** @type {number} */ _, /** @type {number} */ __,
            /** @type {number} */ from)=>told.push([thread.name, from]) });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'other' });
    sched.runOnce();
    assert.deepEqual(told, [['main', FROM]]);
});

/**
 * Turns of a thread of priority 1 beside ready ones below it, `still` what the look at it says:
 * who ran, by turns, and how often it was looked at.
 *
 * @param {{ still: () => boolean, turns: number, at?: number, equals?: number }} how  `at`: where
 *     its slices end; `equals` more like it
 */
function besideStill({ still, turns, at = 0x100, equals = 0 }){
    let looks = 0;
    /** @type {any} */
    const cpu = { ...oneExecutorCpu, captureContext: ()=>({ saved: true }), restoreContext(){},
        newContext: (/** @type {any} */ { entry, stackTop })=>({ eip: entry, esp: stackTop }),
        eip: ()=>at, runSlice: (/** @type {number} */ max)=>max,
        standsStill: ()=>{
            looks++;
            return sched.current().priority === 1 && still();
        }, stillRan: ()=>3 };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        starvation: Infinity });
    sched.atomicCode(0x5000, 0x40);
    for (let i = 0; i <= equals + 1; i++)
    {
        const thread = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000 + i * 0x1000,
            name: i <= equals ? `above${i}` : 'below' });
        thread.priority = i <= equals ? 1 : 0;
    }
    /** @type {string[]} */
    const ran = [];
    for (let turn = 0; turn < turns; turn++)
    {
        sched.runOnce();
        ran.push(sched.current().name);
    }
    return { ran, looks };
}

test('a thread that only waits for another\'s write gives every other turn to one below it', ()=>{
    const { ran } = besideStill({ still: ()=>true, turns: 8 });
    assert.deepEqual(ran, ['above0', 'below', 'above0', 'below', 'above0', 'below', 'above0',
        'below']);
});

test('two of them both stand aside for the one below', ()=>{
    const { ran } = besideStill({ still: ()=>true, turns: 30, equals: 1 });
    assert.ok(ran.filter(name=>name === 'below').length >= 9, ran.join());
});

test('one that computes gives none, and is looked at ever more seldom', ()=>{
    const { ran, looks } = besideStill({ still: ()=>false, turns: 400 });
    assert.ok(ran.every(name=>name === 'above0'));
    assert.ok(looks <= 30, `${looks} looks in 400 turns`);
});

test('one inside an unbroken routine, whose lock the others may want, is not looked at', ()=>{
    const { ran, looks } = besideStill({ still: ()=>true, turns: 20, at: 0x5010 });
    assert.ok(ran.every(name=>name === 'above0'));
    assert.equal(looks, 0);
});

test('one whose word was written has its priority again at once', ()=>{
    let left = 3;
    const { ran } = besideStill({ still: ()=>left-- > 0, turns: 40 });
    assert.deepEqual(ran.slice(-30), new Array(30).fill('above0'));
});
