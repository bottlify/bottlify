/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that locks its target every frame and never looks: its thread is followed an
 * instruction at a time from each lock to its end (A375), thousands a frame, and that makes next
 * to nothing in V8's middle compiler, where a game's large functions stay for minutes. A file of
 * its own, as the flag is the process's.
 */

import { Session } from 'node:inspector/promises';
import { setFlagsFromString } from 'node:v8';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { D3DFMT } from './layers/graphics/d3d9/constants.js';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSURFACE9_SLOTS,
} from './layers/graphics/d3d9/interfaces.js';
import { FRAME, at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

setFlagsFromString('--no-turbofan');

const [WIDTH, HEIGHT, FRAMES, READONLY] = [96, 80, 1500, 0x10];
/** What the followed thread's functions made a frame: 12 000 with the registers read whole, as
 * BigInts, and 160 by words. */
const FRAME_BYTES = 600;
const FOLLOWING = new Set(['registerIn', 'onWatchedStack', 'stepWatched', 'movesUnseen',
    'followedByte', 'regLow', 'runSliceInside', 'countTier', 'goesOnAfter', 'eip', 'setEip']);

/** @param {readonly (readonly [string, ...any[]])[]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

const locksEveryFrame = ()=>widthProgram(64, {
    imports: { 'USER32.dll': ['CreateWindowExA'], 'D3D9.dll': ['Direct3DCreate9'],
        'KERNEL32.dll': ['ExitProcess'] },
    text: { className: 'STATIC' },
    data: { hwnd: 8, root: 8, device: 8, target: 8, present: 72, left: 8 },
}, w=>{
    const device = (/** @type {string} */ name, /** @type {any[]} */ args = [])=>
        w.method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), args);
    const surface = (/** @type {string} */ name, /** @type {any[]} */ args = [])=>
        w.method('target', slotIn(IDIRECT3DSURFACE9_SLOTS, name), args);
    w.call('CreateWindowExA', [0, at('className'), at('className'), 0x10cf0000, 0, 0, 200, 200,
        0, 0, 0, 0]);
    w.keep('hwnd');
    w.call('Direct3DCreate9', [32]);
    w.keep('root');
    [WIDTH, HEIGHT, D3DFMT.X8R8G8B8, 1, 0, 0, 1].forEach((value, index)=>
        w.store('present', index * 4, value));
    w.load('hwnd');
    w.keep('present', 32);
    w.store('present', 40, 1);
    w.method('root', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'),
        [0, 1, held('hwnd'), 0x20, at('present'), at('device')]);
    device('CreateRenderTarget', [WIDTH, HEIGHT, D3DFMT.A8R8G8B8, 0, 0, 1, at('target'), 0]);
    device('SetRenderTarget', [0, held('target')]);
    w.store('left', 0, FRAMES);
    w.label('frame');
    device('Clear', [0, 0, 1, 0xff123456, { float: 1 }, 0]);
    surface('LockRect', [at(FRAME), 0, READONLY]);
    surface('UnlockRect');
    device('Present', [0, 0, 0, 0]);
    w.add('left', -1);
    w.jump('jnz', 'frame');
    w.exit();
});

test('a thread followed from its lock makes next to nothing a frame', { timeout: 120_000 },
    async t=>{
        const { thread, openWorker } = graphicsThread({ frames: 'none' }, undefined,
            { keeps: true });
        t.after(()=>thread.terminate());
        const { device, queue, screen, canvas, finish } = createFakeDevice(
            { workDone: true, quiet: true });
        const finishing = setInterval(finish, 1);
        t.after(()=>clearInterval(finishing));
        const app = await createApp({ executable: locksEveryFrame(), exitNotice: false,
            cpu: { cores: 1 }, device: { device, queue, screen, canvas, openWorker } });
        t.after(()=>app.dispose());
        const session = new Session();
        session.connect();
        t.after(()=>session.disconnect());
        await session.post('HeapProfiler.startSampling', { samplingInterval: 1024,
            includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
        await app.run();
        const { profile } = await session.post('HeapProfiler.stopSampling');
        const given = Number(JSON.stringify(app.diagnostics()).match(/"given":(\d+),"touched":0/)
            ?.[1]);
        assert.ok(given > FRAMES / 2, `${given} locks given and none touched`);
        let made = 0;
        const add = (/** @type {any} */ node)=>{
            made += FOLLOWING.has(node.callFrame.functionName) ? node.selfSize : 0;
            node.children.forEach(add);
        };
        add(profile.head);
        t.diagnostic(`${(made / given).toFixed(0)} bytes a frame`);
        assert.ok(made / given < FRAME_BYTES, `${made / given} bytes a frame`);
    });
