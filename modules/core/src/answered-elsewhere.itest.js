/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call another thread answers is looked for in no microtask (`HostFunction.answeredElsewhere`):
 * the run loop goes on, and sleeps, at once. An answer that comes between the call's wait and that
 * sleep is not slept through, and two answers of one turn go on in their order, whether or not the
 * loop looks for an answer after a call.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { framesProgram } from '../../../tools/fixtures/d3d9-frames-program.mjs';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

/** Whether the loop looks for an answer: as the call says, or for every one, or for none. */
const looks = { of: 'the call', asked: 0, no: 0 };
/** @type {any} */ (globalThis).looksHere = (/** @type {boolean} */ said)=>{
    const is = looks.of === 'the call' ? said : looks.of === 'every call';
    looks.asked++;
    looks.no += is ? 0 : 1;
    return is;
};
/** What the scheduler saw, in its order: a thread held by a host call, answered, or run.
 * @type {{ what: 'held' | 'answered' | 'ran', id: number }[]} */
const turns = [];
Object.assign(globalThis, {
    hostHolds: (/** @type {any} */ thread, /** @type {boolean} */ held)=>
        void turns.push({ what: held ? 'held' : 'answered', id: thread.id }),
    hasRun: (/** @type {any} */ thread)=>void turns.push({ what: 'ran', id: thread.id }),
});
/** By file, a line of it and what is put there. @type {[string, string, string][]} */
const WATCHED = [
    ['/process/controller.js', 'bridge.answeredSoon(step.ran)',
        'looksHere(bridge.answeredSoon(step.ran))'],
    ['/kernel/internal/threads.js', "thread.queue.changed(thread, 'awaitingHost', value);",
        "thread.queue.changed(thread, 'awaitingHost', value); hostHolds(thread, value);"],
    ['/kernel/internal/threads.js', 'queue.resumed(next, false);',
        'queue.resumed(next, false); hasRun(next);'],
];
registerHooks({ load(url, context, next){
    const got = next(url, context);
    return WATCHED.filter(([file])=>url.endsWith(file)).reduce((made, [, line, put])=>{
        const parts = String(made.source).split(line);
        assert.equal(parts.length, 2, `${line}: in one place`);
        return { ...made, source: parts.join(put) };
    }, got);
} });
// What brings the run loop with it, after the hook.
const { createApp, pagePacing } = await import('./app.js');
const { graphicsThread } = await import('./host/graphics-thread.fixture.js');
const { countedBundle, patterned } = await import('../../../tools/fixtures/file-programs.mjs');
const { at, held, widthProgram } = await import('../../../tools/fixtures/width-program.mjs');

const FRAMES = 120;
/** More than any test takes: a sleep that would last it was not ended by what it waited for. */
const FOR_GOOD_MS = 10_000;

for (const [api, program] of /** @type {const} */ ([
    ['Direct3D 9', ()=>framesProgram({ frames: FRAMES, draws: 4, queries: 0, immediate: true })],
    ['OpenGL', ()=>glFramesProgram({ frames: FRAMES, draws: 4, stream: true })]]))
{
    for (const yields of [0, 4])
    {
        test(`${api}: each frame's answer ends the sleep it is waited for in${
            yields ? ', or comes just before it' : ''}`, { timeout: 90_000 }, async t=>{
            Object.assign(looks, { of: 'the call', asked: 0, no: 0 });
            const { thread, openWorker } = graphicsThread({ frames: 'none' });
            t.after(()=>thread.terminate());
            const gpu = createFakeDevice({ workDone: true, quiet: true });
            const finishing = setInterval(()=>gpu.finish(), 1);
            t.after(()=>clearInterval(finishing));
            const paced = pagePacing({ hidden: ()=>false,
                macrotask: ()=>new Promise(resolve=>void setImmediate(resolve)) });
            const seen = { sleeps: 0, missed: 0 };
            const pacing = { ...paced, ...yields ? { yield: ()=>
                new Promise(resolve=>void setTimeout(resolve, yields)) } : {},
            wait: async(/** @type {any} */ until)=>{
                if (!until.timer || until.deadlineMs !== null || until.wakes.length === 0)
                {
                    return paced.wait(until);
                }
                seen.sleeps++;
                /** @type {ReturnType<typeof setTimeout> | undefined} */
                let long;
                const ended = await Promise.race([...until.wakes.map((/** @type {any} */ wake)=>
                    wake.then(()=>'woke')), new Promise(resolve=>{
                    long = setTimeout(()=>resolve('missed'), FOR_GOOD_MS);
                })]);
                clearTimeout(long);
                seen.missed += ended === 'missed' ? 1 : 0;
                return ended;
            } };
            const app = await createApp({ executable: program(), imagePath: 'C:\\step.exe',
                exitNotice: false, pacing, cpu: { cores: 1 },
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas, openWorker } });
            t.after(()=>app.dispose());
            await app.run();
            assert.equal(seen.missed, 0, 'a sleep nothing ended');
            assert.ok(looks.no >= FRAMES / 4, `${looks.no} calls of ${looks.asked} not looked for`);
            assert.ok(yields || seen.sleeps > 0, 'it slept');
        });
    }
}

const ROUNDS = 12;
/** Each past what the one before it brings ahead. */
const FILE = 1 << 20;
/** How long one answer waits for the other: a loaded machine is late with it. */
const ALONE_MS = 600;
const nameOf = (/** @type {number} */ who, /** @type {number} */ round)=>
    `file${who}${String(round).padStart(2, '0')}.bin`;
const [GENERIC_READ, GENERIC_WRITE] = [0x80000000, 0x40000000];

/** Two threads, each reading files of its own and saying after each who it is. */
const twoReaders = ()=>widthProgram(32, {
    imports: { 'KERNEL32.dll': ['CreateFileA', 'ReadFile', 'WriteFile', 'CreateThread',
        'WaitForSingleObject', 'ExitProcess'] },
    data: { log: 8, first: 8, second: 8, wrote: 8, ...Object.fromEntries([1, 2].flatMap(who=>
        [[`from${who}`, 8], [`into${who}`, 64], [`read${who}`, 8], [`is${who}`, [who]]])) },
    text: { logName: 'C:\\log.bin', ...Object.fromEntries([1, 2].flatMap(who=>
        Array.from({ length: ROUNDS }, (_, round)=>
            [nameOf(who, round), `C:\\${nameOf(who, round)}`]))) },
    routines: Object.fromEntries([1, 2].map(who=>[`reads${who}`, { args: 1, body: w=>{
        for (let round = 0; round < ROUNDS; round++)
        {
            w.call('CreateFileA', [at(nameOf(who, round)), GENERIC_READ, 1, 0, 3, 0, 0]);
            w.keep(`from${who}`);
            w.call('ReadFile', [held(`from${who}`), at(`into${who}`), 16, at(`read${who}`), 0]);
            w.call('WriteFile', [held('log'), at(`is${who}`), 1, at('wrote'), 0]);
        }
    } }])),
}, w=>{
    w.call('CreateFileA', [at('logName'), GENERIC_WRITE, 1, 0, 2, 0, 0]);
    w.keep('log');
    for (const [routine, into] of [['reads1', 'first'], ['reads2', 'second']])
    {
        w.call('CreateThread', [0, 0, at(routine), 0, 0, 0]);
        w.keep(into);
    }
    w.call('WaitForSingleObject', [held('first'), 0xffffffff]);
    w.call('WaitForSingleObject', [held('second'), 0xffffffff]);
    w.exit();
});

/**
 * How many answers threads that waited were given, and each thread that ran before one answered
 * earlier. By the scheduler's own account: two reads let go together may be done the other way
 * round, and what a thread does once it runs may be cut short.
 *
 * @param {typeof turns} events
 */
function turnsOf(events){
    /** @type {Set<number>} */
    const asking = new Set();
    /** @type {number[]} */
    let waiting = [];
    /** @type {number[][]} */
    const late = [];
    let answers = 0;
    for (const { what, id } of events)
    {
        if (what === 'held')
        {
            asking.add(id);
        }
        else if (what === 'answered' && asking.delete(id))
        {
            answers++;
            waiting.push(id);
        }
        else if (what === 'ran' && waiting.includes(id))
        {
            waiting[0] !== id && late.push([waiting[0], id]);
            waiting = waiting.filter(one=>one !== id);
        }
    }
    return { answers, late };
}

test('two threads that wait for the host go on in the order they were answered,'
    + ' looked for or not',
{ timeout: 120_000 }, async()=>{
    const files = Object.fromEntries([1, 2].flatMap(who=>Array.from({ length: ROUNDS },
        (_, round)=>[nameOf(who, round), patterned(FILE)])));
    /** What the scheduler saw of a run whose reads are let go two at a time.
     * @param {string} of @param {(round: number) => number[]} how */
    const run = async(of, how)=>{
        Object.assign(looks, { of, asked: 0, no: 0 });
        turns.length = 0;
        const { bundle, cleanup } = await countedBundle(files, { local: false, store: false });
        /** @type {{ file: number, go: () => void }[]} */
        let waiting = [];
        let round = 0;
        /** @type {Set<number>} */
        const opened = new Set();
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let alone;
        const answer = ()=>{
            const those = waiting;
            waiting = [];
            const order = how(round++);
            const inTurn = those.length === 2 ? order.map(which=>those[which]) : those;
            inTurn.forEach(({ go })=>go());
        };
        const app = await createApp({ executable: twoReaders(), exitNotice: false,
            cpu: { cores: 1 }, bundle: { ...bundle, prefetch: false,
                fetch: async(/** @type {any[]} */ ...range)=>{
                    await /** @type {any} */ (bundle.fetch)(...range);
                    // The files lie one after the other, a few bytes past the bundle's start:
                    // the first bytes of each are what a read waits for.
                    const file = Math.floor(range[0] / FILE);
                    if (range[0] - file * FILE > FILE / 2 || file >= 2 * ROUNDS
                            || opened.has(file))
                    {
                        return;
                    }
                    opened.add(file);
                    await new Promise(go=>{
                        waiting.push({ file, go: ()=>go(undefined) });
                        // One that waits alone: the other's file came with the one before it.
                        clearTimeout(alone);
                        alone = setTimeout(answer, waiting.length === 2 ? 0 : ALONE_MS);
                    });
                } } });
        try
        {
            await app.run({ timeoutMs: 40_000 });
            return { events: turns.splice(0), wrote: (await app.files.read('C:\\log.bin')).length,
                asked: looks.asked, no: looks.no };
        }
        finally
        {
            await app.dispose();
            await cleanup();
        }
    };
    const how = (/** @type {number} */ round)=>((round * 5 + 3) % 7 < 3 ? [0, 1] : [1, 0]);
    const every = await run('every call', how);
    const none = await run('no call', how);
    assert.equal(every.no, 0);
    assert.equal(none.no, none.asked);
    for (const { events, wrote } of [every, none])
    {
        assert.equal(wrote, 2 * ROUNDS);
        const { answers, late } = turnsOf(events);
        assert.ok(answers >= 2 * ROUNDS, `${answers} answers`);
        assert.deepEqual(late, [], `ran before one answered earlier, of ${answers} answers`);
    }
});
