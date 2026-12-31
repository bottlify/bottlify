/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that locks its back buffer every frame, its graphics in a worker: each lock has the
 * frame's own picture, whole, in the surface's format, and the worker writes it into the program's
 * memory at the place the lock gave it, asking for nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { packBits } from './layers/graphics/d3d9/resources.js';
import { D3DFMT, surfaceBytes } from './layers/graphics/d3d9/constants.js';
import { d3d8FramesProgram } from '../../../tools/fixtures/d3d8-frames-program.mjs';

const FRAMES = 40;

for (const [name, size] of /** @type {[keyof typeof D3DFMT, [number, number]][]} */ ([
    ['X8R8G8B8', [64, 32]], ['X8R8G8B8', [322, 200]], ['R5G6B5', [64, 32]],
    ['R5G6B5', [322, 200]], ['R5G6B5', [800, 600]]]))
    for (const rust of [false, true])
    {
        test(`a back buffer of ${name}, ${size.join('x')}, locked every frame has the frame's`
        + ` picture, drawn in ${rust ? 'Rust' : 'JavaScript'}`,
        { timeout: 60_000 }, async t=>{
            const { thread, openWorker } = graphicsThread({ frames: 'none' }, undefined,
                { keeps: true });
            t.after(()=>thread.terminate());
            const { device, queue, screen, canvas, finish } = createFakeDevice(
                { workDone: true, quiet: true });
            const finishing = setInterval(finish, 1);
            t.after(()=>clearInterval(finishing));
            const app = await createApp({
                executable: d3d8FramesProgram({ frames: FRAMES, draws: 2, readsBack: true, size,
                    format: D3DFMT[name] }),
                exitNotice: false, cpu: { cores: 1 }, graphics: { rust },
                device: { device, queue, screen, canvas, openWorker } });
            t.after(()=>app.dispose());
            await app.run();
            const log = await app.files.read('C:\\locks.bin');
            const view = new DataView(log.buffer, log.byteOffset, log.byteLength);
            const wide = name === 'X8R8G8B8';
            const seen = Array.from({ length: FRAMES }, (_, frame)=>
                view.getUint32(frame * 8 + 4, true) & (wide ? 0xffffff : 0xffffffff));
            assert.deepEqual(seen, Array.from({ length: FRAMES }, (_, frame)=>{
                const pixel = packBits(D3DFMT[name], FRAMES - frame);
                return wide ? pixel & 0xffffff : pixel | pixel << 16;
            }));
            const of = ()=>app.debug.tables().find((/** @type {any} */ one)=>
                one.name === 'graphics').metrics.drawnBy;
            for (let look = 0; look < 500 && !of()?.startsWith('d3d8'); look++)
            {
                await setTimeout(20);
            }
            assert.equal(of(), `d3d8 in ${rust ? 'Rust' : 'JavaScript'}: 1`);
            const { asked, sent, shared, unused } = JSON.parse(JSON.stringify(app.diagnostics())
                .match(/"readBack":({[^}]*"asked"[^}]*})/)?.[1] ?? '{}');
            const bytes = surfaceBytes(D3DFMT[name], ...size);
            assert.equal(sent + shared, FRAMES * bytes);
            assert.equal(unused, 0, 'each place given was the one written');
            // The first comes while the worker still reads the pages of the surface just made:
            // no place there can be given, and it is asked for and sent the long way.
            assert.ok(asked <= 1 && shared >= (FRAMES - 1) * bytes, `${asked} ${sent} ${shared}`);
        });
    }
