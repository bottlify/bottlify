/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the GPU counts for a program, on a root that draws itself and on one recorded and
 * played elsewhere: the same counts in the same order, and no poll that waits.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { QUERY } from '../opengl/context-queries.js';
import { GL } from '../opengl/constants.js';
import { createOpenglRoot } from '../opengl/root.js';
import { glRun } from '../opengl/run.fixture.js';
import { D3DQUERYTYPE, createDirect3D9 } from '../d3d9/device.js';
import { D3DFMT, D3DSWAPEFFECT } from '../d3d9/constants.js';
import { createDirect3D10 } from '../d3d10/root.js';
import {
    D3D10_DRIVER_TYPE, D3D10_QUERY, D3D10_SDK_VERSION, DXGI_ERROR_INVALID_CALL, S_OK,
} from '../d3d10/constants.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { holdReads } from '../webgpu/internal/held-reads.fixture.js';
import { createReceiver, createSender } from './channel.js';
import { D3D10_COUNTS, D3D_COUNTS } from './counted.js';
import { playedDirect3D10, recordedDirect3D10 } from './d3d10.js';
import { playedDirect3D, recordedDirect3D } from './direct3d.js';
import { sharedGuest } from './lending.fixture.js';
import { playedOpengl, recordedOpengl } from './opengl.js';
import { createGpuRenderer } from '../opengl/gpu.js';
import { ownRings } from './ring-fixtures.js';

const S_FALSE = 1;
const turn = ()=>new Promise(resolve=>setTimeout(resolve, 1));

/**
 * A root of `factory` recorded over rings of its own and played on `drawing`, both sides
 * served by this thread's event loop.
 *
 * @param {any} factory @param {any} recordedBy @param {any} playedBy @param {any} drawing
 * @param {any} services  both sides' @param {boolean} [direct3D9]
 *     over guest memory, and no count sent unasked, as of one the guest reads in its block
 * @param {((counts: any[], give: (counts: any[]) => void) => void) | null} [heard]
 *     given each lot of counts sent unasked, in place of the recording
 */
async function across(factory, recordedBy, playedBy, drawing, services,
    direct3D9 = false, heard = null)
{
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const rings = ownRings();
    /** @type {ReturnType<typeof createReceiver> | null} */
    let receiver = null;
    const played = playedBy(factory, { ...services, ...drawing, borrower: shared.borrower,
        writeBack: shared.raw.setBytes,
        occlusionCounted: direct3D9 ? undefined : ()=>receiver?.counted() });
    receiver = createReceiver({ played, rings });
    const sender = createSender({ rings, lending: shared.lent });
    if (heard)
    {
        const { hearCounts } = sender;
        sender.hearCounts = give=>hearCounts(counts=>heard(counts, give));
    }
    const root = recordedBy(factory, { ...services, ...direct3D9 ? { guest: shared.guest } : {},
        holdPages: shared.holdPages, watchWrites: null }, sender, shared.holdPages);
    return { root, sender, close: ()=>{
        sender.close();
        receiver?.close();
    } };
}

/** What a device draws with, each occlusion slot counting `slot + 5`. */
function drawn(gpu = createFakeDevice({
    occlusionSamples: (/** @type {number} */ slot)=>slot + 5 }))
{
    return createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
}
const createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });

/**
 * The contexts in use, held as `wgl.js` holds the one current on each thread: the recording
 * knows what counts by a weak reference, and a program that only waits holds nothing itself.
 *
 * @type {Set<any>}
 */
const CURRENT = new Set();

/** @param {boolean} remote @param {any} [gpu] */
async function glRoot(remote, gpu){
    const backend = drawn(gpu);
    const services = { run: glRun, holds: roomy.api.hold };
    const drawing = { backend: ()=>backend, createSampler,
        createRenderer: createGpuRenderer };
    const made = remote
        ? await across(createOpenglRoot, recordedOpengl, playedOpengl, drawing, services)
        : { root: createOpenglRoot(/** @type {any} */ ({ ...services, ...drawing })),
            sender: null, close: ()=>{} };
    const gl = made.root.CreateContext({});
    gl.attach({ width: 8, height: 4, doubleBuffered: true, depthBits: 24 });
    CURRENT.add(gl);
    return { ...made, gl, close: ()=>{
        CURRENT.delete(gl);
        made.close();
    } };
}

/** @param {any} gl @param {number} count */
function triangles(gl, count){
    for (let n = 0; n < count; n++)
    {
        gl.glBegin(GL.TRIANGLES);
        gl.glVertex2f(-1, -1);
        gl.glVertex2f(1, -1);
        gl.glVertex2f(-1, 1);
        gl.glEnd();
        gl.glTranslatef(0.1, 0, 0);
    }
}

/**
 * A query of `count` draws.
 *
 * @param {any} gl @param {number} q @param {number} count @param {number} [target]
 */
function counted(gl, q, count, target = GL.SAMPLES_PASSED){
    gl.glBeginQuery(target, q);
    triangles(gl, count);
    gl.glEndQuery(target);
}

/** Polls until it is there: how many polls. @param {any} gl @param {number} q */
async function polledFor(gl, q){
    for (let polls = 1; polls < 2000; polls++)
    {
        const said = gl.glGetQueryObject(q, QUERY.QUERY_RESULT_AVAILABLE);
        assert.ok(Array.isArray(said), 'a poll is answered at once');
        if (said[0] === GL.TRUE)
        {
            return polls;
        }
        assert.equal(gl.glGetQueryObject(q, QUERY.QUERY_RESULT_NO_WAIT), null);
        await turn();
    }
    throw new Error('never counted');
}

test('OpenGL\'s queries answer the same recorded as drawn here, in order, one asked before its'
    + ' draws are played, begun again or deleted while out', { timeout: 30_000 }, async()=>{
    const run = async(/** @type {boolean} */ remote)=>{
        const { root, gl, sender, close } = await glRoot(remote);
        /** @type {any[]} */
        const answers = [];
        const take = async(/** @type {number} */ q)=>
            answers.push(await gl.glGetQueryObject(q, QUERY.QUERY_RESULT));
        const [a, b, c, d, never, time] = gl.glGenQueries(6);
        // Polled with no swap: the draws before it are played for it all the same.
        counted(gl, a, 2);
        await polledFor(gl, a);
        await take(a);
        // Three out at once, the later asked first.
        counted(gl, a, 1);
        counted(gl, b, 2, QUERY.ANY_SAMPLES_PASSED);
        counted(gl, c, 3);
        await take(c);
        await take(b);
        await take(a);
        // Begun again while the measurement before is out: only the new one is told.
        counted(gl, d, 1);
        assert.deepEqual(gl.glGetQueryObject(d, QUERY.QUERY_RESULT_AVAILABLE), [GL.FALSE]);
        counted(gl, d, 3);
        await polledFor(gl, d);
        await take(d);
        // Deleted while out, and its name another's.
        counted(gl, c, 2);
        gl.glGetQueryObject(c, QUERY.QUERY_RESULT_AVAILABLE);
        gl.glDeleteQueries([c]);
        assert.equal(gl.glGetQueryObject(c, QUERY.QUERY_RESULT), null);
        answers.push(gl.glGetError());
        const [again] = gl.glGenQueries(1);
        answers.push(again === c);
        counted(gl, again, 1);
        await polledFor(gl, again);
        await take(again);
        answers.push(gl.glGetQueryObject(never, QUERY.QUERY_RESULT_AVAILABLE), gl.glGetError());
        gl.glQueryCounter(time, QUERY.TIMESTAMP);
        const [stamp] = await gl.glGetQueryObject(time, QUERY.QUERY_RESULT);
        assert.ok(stamp > 0);
        // Told, a count is answered here for good.
        const asked = sender?.waits().glGetQueryObject?.count;
        for (let n = 0; n < 50; n++)
        {
            await take(again);
        }
        assert.equal(sender?.waits().glGetQueryObject?.count, asked);
        root.Swap(gl);
        close();
        return answers;
    };
    assert.deepEqual(await run(true), await run(false));
});

test('a poll of an OpenGL query crosses once while its count is out, and one whose count came'
    + ' unasked not at all', { timeout: 30_000 }, async()=>{
    const { root, gl, sender, close } = await glRoot(true);
    try
    {
        const crossed = ()=>sender?.waits().glGetQueryObject?.count ?? 0;
        const [q] = gl.glGenQueries(1);
        counted(gl, q, 1);
        for (let n = 0; n < 1000; n++)
        {
            assert.deepEqual(gl.glGetQueryObject(q, QUERY.QUERY_RESULT_AVAILABLE), [GL.FALSE]);
        }
        await polledFor(gl, q);
        assert.ok(crossed() <= 3, `${crossed()} polls crossed`);
        const before = crossed();
        counted(gl, q, 1);
        root.Swap(gl);
        for (let n = 0; n < 50; n++)
        {
            await turn();
        }
        assert.deepEqual(gl.glGetQueryObject(q, QUERY.QUERY_RESULT_AVAILABLE), [GL.TRUE]);
        assert.deepEqual(gl.glGetQueryObject(q, QUERY.QUERY_RESULT), [5]);
        assert.equal(crossed(), before);
    }
    finally
    {
        close();
    }
});

/** What a query buffer holds at `offset`. @param {any} gl @param {number} offset */
const inBuffer = (gl, offset)=>{
    const bytes = gl.glGetBufferSubDataARB(GL.QUERY_BUFFER, offset, 4);
    return new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
};

/** A query buffer bound, `words` long, filled with 0xee. @param {any} gl @param {number} words */
function queryBuffer(gl, words){
    const [buffer] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.QUERY_BUFFER, buffer);
    gl.glBufferDataARB(GL.QUERY_BUFFER, words * 4, new Uint8Array(words * 4).fill(0xee),
        GL.DYNAMIC_READ);
    return buffer;
}

for (const remote of [false, true])
{
    const where = remote ? 'recorded' : 'drawn here';
    test(`polls of a query a swap sent cut no frame, ${where}`, { timeout: 30_000 }, async t=>{
        // The GPU counts nothing until it is let: every poll before is in vain.
        const gpu = createFakeDevice({ occlusionSamples: ()=>7 });
        const reads = holdReads(gpu);
        const { root, gl, close } = await glRoot(remote, gpu);
        t.after(close);
        const settle = async()=>{
            for (let n = 0; n < 40; n++)
            {
                await turn();
            }
        };
        const [q] = gl.glGenQueries(1);
        counted(gl, q, 1);
        root.Swap(gl);
        await settle();
        const before = gpu.of('submit').length;
        triangles(gl, 1);
        for (let polls = 0; polls < 5; polls++)
        {
            assert.deepEqual(gl.glGetQueryObject(q, QUERY.QUERY_RESULT_AVAILABLE), [GL.FALSE]);
            await turn();
        }
        const waited = gl.glGetQueryObject(q, QUERY.QUERY_RESULT);
        triangles(gl, 1);
        root.Swap(gl);
        await settle();
        assert.equal(gpu.of('submit').length - before, 1,
            'the frame went in one piece, its predecessor not counted yet');
        reads.all();
        assert.deepEqual(await waited, [7]);
    });

    test(`a program that asks a query buffer until a count is there ends, ${where}, and a result`
        + ' put there is there once the call is over', { timeout: 30_000 }, async t=>{
        const { gl, close } = await glRoot(remote);
        t.after(close);
        queryBuffer(gl, 4);
        const [q, r] = gl.glGenQueries(2);
        for (const form of [QUERY.QUERY_RESULT_AVAILABLE, QUERY.QUERY_RESULT_NO_WAIT])
        {
            counted(gl, q, 2);
            const [offset, still] = form === QUERY.QUERY_RESULT_AVAILABLE ? [0, 0]
                : [4, 0xeeeeeeee];
            let asked = 0;
            for (let held = still; held === still && asked < 500; asked++)
            {
                gl.queryIntoBuffer(q, form, offset, false, false, null);
                await turn();
                held = inBuffer(gl, offset);
            }
            assert.ok(asked < 500, 'the count comes with no swap');
        }
        assert.equal(inBuffer(gl, 0), 1);
        assert.equal(inBuffer(gl, 4), 5 + 6);
        counted(gl, r, 3);
        await gl.queryIntoBuffer(r, QUERY.QUERY_RESULT, 8, false, false, null);
        assert.equal(inBuffer(gl, 8), 5 + 6 + 7);
    });
}

test('a program that waits for a count in a query buffer is told of it whatever is collected'
    + ' meanwhile', { timeout: 30_000 }, async()=>{
    v8.setFlagsFromString('--expose-gc');
    const collect = /** @type {() => void} */ (vm.runInNewContext('gc'));
    const gpu = createFakeDevice({ occlusionSamples: ()=>7 });
    const reads = holdReads(gpu);
    // Nothing here holds the program but its own wait, as a call that blocks its thread.
    const over = (async()=>{
        const { gl, close } = await glRoot(true, gpu);
        queryBuffer(gl, 4);
        const [q] = gl.glGenQueries(1);
        counted(gl, q, 1);
        await gl.queryIntoBuffer(q, QUERY.QUERY_RESULT, 0, false, false, null);
        const told = inBuffer(gl, 0);
        close();
        return told;
    })();
    for (let n = 0; n < 40; n++)
    {
        await turn();
    }
    collect();
    await turn();
    collect();
    reads.all();
    const late = new Promise(resolve=>setTimeout(resolve, 5000, 'never told').unref());
    assert.equal(await Promise.race([over, late]), 7);
});

for (const remote of [false, true])
{
    test(`a context destroyed with its counts out answers who waits and stops no other, ${
        remote ? 'recorded' : 'drawn here'}`, { timeout: 30_000 }, async t=>{
        const gpu = createFakeDevice({ occlusionSamples: ()=>7 });
        const reads = holdReads(gpu);
        const { root, gl, close } = await glRoot(remote, gpu);
        t.after(close);
        const other = root.CreateContext({});
        other.attach({ width: 8, height: 4, doubleBuffered: true, depthBits: 24 });
        const [q, polled] = gl.glGenQueries(2);
        counted(gl, q, 2);
        const waited = gl.glGetQueryObject(q, QUERY.QUERY_RESULT);
        counted(gl, polled, 1);
        gl.glGetQueryObject(polled, QUERY.QUERY_RESULT_AVAILABLE);
        root.Swap(gl);
        for (let n = 0; n < 40; n++)
        {
            await turn();
        }
        gl.destroy();
        reads.all();
        assert.deepEqual(await waited, [14]);
        const [mine] = other.glGenQueries(1);
        counted(other, mine, 3);
        assert.deepEqual(await other.glGetQueryObject(mine, QUERY.QUERY_RESULT), [21]);
    });
}

test('seeded programs of OpenGL queries are answered the same recorded as drawn here: every target,'
    + ' begun again before they are asked for, polled over and over, and into a query buffer',
{ timeout: 120_000 }, async()=>{
    const OCCLUDED = [QUERY.SAMPLES_PASSED, QUERY.ANY_SAMPLES_PASSED,
        QUERY.ANY_SAMPLES_PASSED_CONSERVATIVE];
    const TARGETS = [...OCCLUDED, QUERY.PRIMITIVES_GENERATED,
        QUERY.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN, QUERY.TIME_ELAPSED];
    const asked = { polls: 0, waits: 0, buffer: 0, again: 0, came: 0 };
    /** @param {number} seed @param {boolean} remote */
    const run = async(seed, remote)=>{
        let state = seed;
        const random = (/** @type {number} */ below)=>{
            state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 | 0;
            return ((state ^ state >>> 14) >>> 0) % below;
        };
        const gpu = createFakeDevice({ occlusionSamples: ()=>7 });
        const { root, gl, close } = await glRoot(remote, gpu);
        /** What does not hang on when it is asked: results waited for, and errors. */
        const answers = /** @type {any[]} */ ([]);
        try
        {
            queryBuffer(gl, TARGETS.length * 4);
            const names = gl.glGenQueries(TARGETS.length);
            /** Which are between their begin and end, and which were ended. */
            const open = TARGETS.map(()=>false);
            const ended = TARGETS.map(()=>false);
            /** A clock's answer is told by its sign alone. @param {number} k @param {number} value */
            const said = (k, value)=>(TARGETS[k] === QUERY.TIME_ELAPSED ? value >= 0 : value);
            for (let step = 0; step < 60; step++)
            {
                const k = random(TARGETS.length);
                const [target, name, at] = [TARGETS[k], names[k], k * 16];
                const roll = random(12);
                if (roll < 2)
                {
                    triangles(gl, 1 + random(3));
                }
                else if (roll < 6)
                {
                    // Only one of the samples' targets counts at a time here, as on the device.
                    if (open[k])
                    {
                        gl.glEndQuery(target);
                        open[k] = false;
                        ended[k] = true;
                    }
                    else if (k >= OCCLUDED.length || !open.slice(0, OCCLUDED.length).includes(true))
                    {
                        asked.again += ended[k] ? 1 : 0;
                        gl.glBeginQuery(target, name);
                        open[k] = true;
                    }
                }
                else if (roll === 6)
                {
                    root.Swap(gl);
                }
                else if (!ended[k] || open[k])
                {
                    // Never begun, or counting now: an error either way.
                    gl.glGetQueryObject(name, QUERY.QUERY_RESULT_AVAILABLE);
                }
                else if (roll < 9)
                {
                    for (let polls = 1 + random(4); polls > 0; polls--)
                    {
                        const [there] = gl.glGetQueryObject(name, QUERY.QUERY_RESULT_AVAILABLE);
                        gl.queryIntoBuffer(name, QUERY.QUERY_RESULT_AVAILABLE, at, false, false,
                            null);
                        const now = gl.glGetQueryObject(name, QUERY.QUERY_RESULT_NO_WAIT);
                        const held = inBuffer(gl, at);
                        // Once there it stays there, whichever way it is asked.
                        assert.ok(held === 0 || held === 1);
                        assert.ok((there === GL.FALSE || held === 1) && (held === 0 || now));
                        asked.polls++;
                        asked.came += there;
                        if (random(2))
                        {
                            await turn();
                        }
                    }
                }
                else if (roll < 11)
                {
                    asked.waits++;
                    const [value] = await gl.glGetQueryObject(name, QUERY.QUERY_RESULT);
                    answers.push([step, k, said(k, value)]);
                    gl.queryIntoBuffer(name, QUERY.QUERY_RESULT_NO_WAIT, at + 4, false, false,
                        null);
                    answers.push(said(k, inBuffer(gl, at + 4)));
                }
                else
                {
                    asked.buffer++;
                    await gl.queryIntoBuffer(name, QUERY.QUERY_RESULT, at + 8, false, false, null);
                    answers.push([step, k, said(k, inBuffer(gl, at + 8))]);
                }
                answers.push(gl.glGetError());
            }
        }
        finally
        {
            close();
        }
        return answers;
    };
    for (let seed = 1; seed <= 80; seed++)
    {
        assert.deepEqual(await run(seed, true), await run(seed, false), `seed ${seed}`);
    }
    // Not vacuous: each way of asking was met, and polls both in vain and not.
    assert.ok(asked.waits > 200 && asked.buffer > 100 && asked.again > 200
        && asked.came > 100 && asked.polls - asked.came > 100, JSON.stringify(asked));
});

test('Direct3D 10\'s occlusion queries are answered at once recorded, with the size and the'
    + ' errors of one drawn here', { timeout: 30_000 }, async()=>{
    const run = async(/** @type {boolean} */ remote)=>{
        const drawing = { backend: drawn(), createSampler };
        const made = remote
            ? await across(createDirect3D10, recordedDirect3D10, playedDirect3D10, drawing,
                deviceRooms())
            : { root: createDirect3D10({ ...deviceRooms(), ...drawing }), sender: null,
                close: ()=>{} };
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(made.root.CreateDevice(null, D3D10_DRIVER_TYPE.HARDWARE, null, 0,
            D3D10_SDK_VERSION, out), S_OK);
        /** @type {any[]} */
        const answers = [];
        for (const [kind, size] of [[D3D10_QUERY.OCCLUSION, 8],
            [D3D10_QUERY.OCCLUSION_PREDICATE, 4]])
        {
            /** @type {{ query?: any }} */
            const held = {};
            assert.equal(out.device.CreateQuery({ Query: kind, MiscFlags: 0 }, held), S_OK);
            const { query } = held;
            /** @type {{ data?: Uint8Array | null }} */
            const into = {};
            assert.equal(query.GetData(true, size, 0, into), DXGI_ERROR_INVALID_CALL);
            for (let round = 0; round < 3; round++)
            {
                query.Begin();
                assert.equal(query.GetData(true, size, 0, into), DXGI_ERROR_INVALID_CALL,
                    'being measured');
                query.End();
                // Whether it is there first, with nowhere to put it; then the count.
                let answer = S_FALSE;
                for (let polls = 0; answer === S_FALSE && polls < 2000; polls++)
                {
                    answer = query.GetData(false, 0, 0, into);
                    assert.equal(typeof answer, 'number', 'a poll is answered at once');
                    await turn();
                }
                answers.push(answer, query.GetData(true, size, 0, into), [...into.data ?? []],
                    query.GetData(true, size + 1, 0, into));
            }
        }
        made.close();
        return answers;
    };
    assert.deepEqual(await run(true), await run(false));
});

test('a count goes once, and one that comes after its query began anew is not told of it',
    { timeout: 30_000 }, async()=>{
        /** @type {(() => void)[]} */
        const late = [];
        /** @type {number[][]} */
        const sent = [];
        const { root, sender, close } = await across(createDirect3D10, recordedDirect3D10,
            playedDirect3D10, { backend: drawn(), createSampler }, deviceRooms(), false,
            (counts, give)=>{
                sent.push(...counts);
                late.push(()=>give(counts));
            });
        const settle = async()=>{
            for (let turns = 0; turns < 30; turns++)
            {
                await turn();
            }
        };
        try
        {
            /** @type {{ device?: any }} */
            const out = {};
            assert.equal(root.CreateDevice(null, D3D10_DRIVER_TYPE.HARDWARE, null, 0,
                D3D10_SDK_VERSION, out), S_OK);
            const [one, two] = [0, 1].map(()=>{
                /** @type {{ query?: any }} */
                const held = {};
                out.device.CreateQuery({ Query: D3D10_QUERY.OCCLUSION, MiscFlags: 0 }, held);
                return held.query;
            });
            /** @type {string[]} */
            const told = [];
            one.whenCounted = ()=>told.push('one');
            two.whenCounted = ()=>told.push('two');
            for (const query of [one, two])
            {
                query.Begin();
                query.End();
                out.device.Flush();
                sender.flush();
                await settle();
            }
            assert.deepEqual(sent.map(([, of])=>of), [1, 1], 'each once');
            one.Begin();
            late.forEach(give=>give());
            assert.deepEqual(told, ['two']);
        }
        finally
        {
            close();
        }
    });

test('Direct3D 9\'s count is given to the poll that has room for it, after one that had none',
    { timeout: 30_000 }, async()=>{
        const drawing = { backend: drawn(), createSampler };
        const { root, close } = await across(createDirect3D9, recordedDirect3D, playedDirect3D,
            drawing, deviceRooms(), true);
        try
        {
            /** @type {{ device?: any, query?: any }} */
            const out = {};
            assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD,
                backBufferCount: 1, backBufferWidth: 8, backBufferHeight: 8,
                backBufferFormat: D3DFMT.X8R8G8B8 }, out), S_OK);
            assert.equal(out.device.CreateQuery(D3DQUERYTYPE.OCCLUSION, out), S_OK);
            out.query.Issue(2);
            out.query.Issue(1);
            while (out.query.GetData(null, 0, 1) === S_FALSE)
            {
                await turn();
            }
            /** @type {{ value?: number }} */
            const count = {};
            assert.equal(out.query.GetData(count, 4, 1), S_OK);
            assert.equal(count.value, 0);
        }
        finally
        {
            close();
        }
    });

test('a query whose count was sent is not asked again until it measures anew', ()=>{
    for (const counting of [D3D_COUNTS, D3D10_COUNTS])
    {
        let asked = 0;
        const query = { measurement: 0, GetDataSize: ()=>4,
            GetData(/** @type {any[]} */ ...args){
                asked++;
                const out = counting === D3D_COUNTS ? args[0] : args[3];
                out.value = 7;
                out.data = Uint8Array.of(7, 0, 0, 0);
                return S_OK;
            } };
        assert.deepEqual(counting.held(query, undefined), [], 'never measured');
        assert.equal(asked, 0);
        query.measurement = 2;
        assert.deepEqual(counting.held(query, undefined), [[2, 7]]);
        assert.deepEqual(counting.held(query, 2), []);
        assert.equal(asked, 1);
        query.measurement = 4;
        assert.deepEqual(counting.held(query, 2), [[4, 7]]);
    }
});
