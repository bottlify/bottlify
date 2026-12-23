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
import { deviceRooms, roomy, testScratch } from '../../cache/testing.fixture.js';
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
import { createFakeDevice } from '../webgpu/internal/fake-device.js';
import { createReceiver, createSender } from './channel.js';
import { D3D10_COUNTS, D3D_COUNTS } from './counted.js';
import { playedDirect3D10, recordedDirect3D10 } from './d3d10.js';
import { playedDirect3D, recordedDirect3D } from './direct3d.js';
import { sharedGuest } from './lending.fixture.js';
import { playedOpengl, recordedOpengl } from './opengl.js';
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
        holdPages: shared.holdPages }, sender, shared.holdPages);
    return { root, sender, close: ()=>{
        sender.close();
        receiver?.close();
    } };
}

/** What a device draws with, each occlusion slot counting `slot + 5`. */
function drawn(){
    const gpu = createFakeDevice({ occlusionSamples: (/** @type {number} */ slot)=>slot + 5 });
    return createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
}
const createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });

/** @param {boolean} remote */
async function glRoot(remote){
    const backend = drawn();
    const services = { run: glRun, holds: roomy.api.hold };
    const drawing = { backend: ()=>backend, createSampler };
    const made = remote
        ? await across(createOpenglRoot, recordedOpengl, playedOpengl, drawing, services)
        : { root: createOpenglRoot(/** @type {any} */ ({ ...services, ...drawing })),
            sender: null, close: ()=>{} };
    const gl = made.root.CreateContext({});
    gl.attach({ width: 8, height: 4, doubleBuffered: true, depthBits: 24 });
    return { ...made, gl };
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
