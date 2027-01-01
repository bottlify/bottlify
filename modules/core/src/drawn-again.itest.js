/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every way a program draws into a target is told of (`target-pictures.js`): locked, let go of,
 * drawn into that way and locked again, the target is read back from the GPU twice, and once where
 * nothing was drawn between. A call that forgot to tell has the program see the picture before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { D3DFMT, D3DPOOL } from './layers/graphics/d3d9/constants.js';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSURFACE9_SLOTS,
} from './layers/graphics/d3d9/interfaces.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [WIDTH, HEIGHT, READONLY] = [96, 80, 0x10];
/** Fewer than have a lock given before its pixels are there (A375). */
const ROUNDS = 4;
/** D3DFVF_XYZ, a triangle list, and D3DFMT_INDEX16. */
const [XYZ, TRIANGLES, STRIDE, INDEX16] = [2, 4, 12, 101];

/** @typedef {(name: string, args?: any[]) => void} Call */
/** By the way: the calls of a round, and the target where it is not one of its own.
 * @type {Record<string, { draws: (device: Call) => void, back?: boolean, second?: boolean }>} */
const WAYS = {
    Clear: { draws: device=>device('Clear', [0, 0, 1, 0xff00ff00, { float: 1 }, 0]) },
    DrawPrimitiveUP: { draws: device=>
        device('DrawPrimitiveUP', [TRIANGLES, 1, at('vertices'), STRIDE]) },
    DrawIndexedPrimitiveUP: { draws: device=>device('DrawIndexedPrimitiveUP',
        [TRIANGLES, 0, 3, 1, at('indices'), INDEX16, at('vertices'), STRIDE]) },
    DrawPrimitive: { draws: device=>device('DrawPrimitive', [TRIANGLES, 0, 1]) },
    DrawIndexedPrimitive: { draws: device=>
        device('DrawIndexedPrimitive', [TRIANGLES, 0, 0, 3, 0, 1]) },
    'a draw into the second target': { second: true, draws: device=>
        device('DrawPrimitiveUP', [TRIANGLES, 1, at('vertices'), STRIDE]) },
    ColorFill: { draws: device=>device('ColorFill', [held('target'), 0, 0xff00ff00]) },
    StretchRect: { draws: device=>
        device('StretchRect', [held('other'), 0, held('target'), 0, 0]) },
    UpdateSurface: { draws: device=>
        device('UpdateSurface', [held('plain'), 0, held('target'), 0]) },
    'Present of one of two back buffers': { back: true,
        draws: device=>device('Present', [0, 0, 0, 0]) },
};

/** @param {readonly (readonly [string, ...any[]])[]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/** @param {typeof WAYS[string]} way */
const programOf = ({ draws, back = false, second = false })=>widthProgram(32, {
    imports: { 'USER32.dll': ['CreateWindowExA'], 'D3D9.dll': ['Direct3DCreate9'],
        'KERNEL32.dll': ['ExitProcess'] },
    text: { className: 'STATIC' },
    data: { hwnd: 8, root: 8, device: 8, target: 8, other: 8, plain: 8, buffer: 8, order: 8,
        present: 72, rect: 16, vertices: 3 * STRIDE, indices: 8, failed: 8 },
}, w=>{
    /** A call, its answer in the program's exit: one refused draws nothing, and would pass for
     * one that forgot. */
    const device = (/** @type {string} */ name, /** @type {any[]} */ args = [])=>{
        w.method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), args);
        w.fold();
    };
    const look = ()=>{
        w.method('target', slotIn(IDIRECT3DSURFACE9_SLOTS, 'LockRect'), [at('rect'), 0, READONLY]);
        w.fold();
        w.method('target', slotIn(IDIRECT3DSURFACE9_SLOTS, 'UnlockRect'));
        w.fold();
    };
    w.call('CreateWindowExA', [0, at('className'), at('className'), 0x10cf0000, 0, 0, 200, 200,
        0, 0, 0, 0]);
    w.keep('hwnd');
    w.call('Direct3DCreate9', [32]);
    w.keep('root');
    // Two back buffers, flipped.
    [WIDTH, HEIGHT, D3DFMT.X8R8G8B8, back ? 2 : 1, 0, 0, back ? 2 : 1].forEach((value, index)=>
        w.store('present', index * 4, value));
    w.load('hwnd');
    w.keep('present', 28);
    w.store('present', 32, 1);
    w.store('present', 44, 1); // D3DPRESENTFLAG_LOCKABLE_BACKBUFFER
    w.method('root', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'),
        [0, 1, held('hwnd'), 0x20, at('present'), at('device')]);
    w.fold();
    const made = (/** @type {string} */ name)=>device('CreateRenderTarget',
        [WIDTH, HEIGHT, D3DFMT.X8R8G8B8, 0, 0, 1, at(name), 0]);
    made('other');
    if (back)
    {
        device('GetBackBuffer', [0, 0, 0, at('target')]);
    }
    else
    {
        made('target');
    }
    device('CreateOffscreenPlainSurface',
        [WIDTH, HEIGHT, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM, at('plain'), 0]);
    device('CreateVertexBuffer', [3 * STRIDE, 0, XYZ, D3DPOOL.MANAGED, at('buffer'), 0]);
    device('CreateIndexBuffer', [6, 0, INDEX16, D3DPOOL.MANAGED, at('order'), 0]);
    device('SetFVF', [XYZ]);
    for (let round = 0; round < ROUNDS; round++)
    {
        device('SetRenderTarget', [0, held('target')]);
        device('Clear', [0, 0, 1, (0xff000000 | round + 1) >>> 0, { float: 1 }, 0]);
        if (second)
        {
            device('SetRenderTarget', [0, held('other')]);
            device('SetRenderTarget', [1, held('target')]);
        }
        look();
        device('BeginScene');
        // Lost where a draw of its own memory was the one before.
        device('SetStreamSource', [0, held('buffer'), 0, STRIDE]);
        device('SetIndices', [held('order')]);
        back && device('EndScene');
        draws(device);
        back || device('EndScene');
        look();
        second && device('SetRenderTarget', [1, 0]);
    }
    w.exit();
});

/** How many times the target was read back whole. @param {import('node:test').TestContext} t
 * @param {Uint8Array} executable @param {boolean} rust */
async function readsOf(t, executable, rust){
    const { thread, openWorker } = graphicsThread({ frames: 'none' }, undefined, { keeps: true });
    t.after(()=>thread.terminate());
    const { device, queue, screen, canvas, finish } = createFakeDevice(
        { workDone: true, quiet: true });
    const finishing = setInterval(finish, 1);
    t.after(()=>clearInterval(finishing));
    const app = await createApp({ executable, exitNotice: false, cpu: { cores: 1 },
        graphics: { rust }, device: { device, queue, screen, canvas, openWorker } });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'every call was done');
    const { sent, shared } = JSON.parse(JSON.stringify(app.diagnostics())
        .match(/"readBack":({[^}]*"asked"[^}]*})/)?.[1] ?? '{}');
    return (sent + shared) / (WIDTH * HEIGHT * 4);
}

for (const rust of [false, true])
{
    const by = rust ? 'Rust' : 'JavaScript';
    for (const [name, way] of Object.entries(WAYS))
    {
        test(`${by}: ${name} has the target read again`, { timeout: 90_000 }, async t=>{
            assert.equal(await readsOf(t, programOf(way), rust), 2 * ROUNDS);
            assert.equal(await readsOf(t, programOf({ ...way, draws: ()=>{} }), rust), ROUNDS,
                'nothing drawn, nothing read');
        });
    }
}
