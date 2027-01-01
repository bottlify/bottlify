/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that locks its back buffer every frame, its graphics in a worker: each lock has the
 * frame's own picture, whole, in the surface's format, and the worker writes it into the program's
 * memory at the place the lock gave it, asking for nothing.
 *
 * And at both widths, a target locked again with nothing drawn between, and a surface let go of
 * while a target's pixels are on their way to it, whose memory is the next one's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { packBits } from './layers/graphics/d3d9/resources.js';
import { D3DFMT, D3DPOOL, surfaceBytes } from './layers/graphics/d3d9/constants.js';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSURFACE9_SLOTS,
} from './layers/graphics/d3d9/interfaces.js';
import { d3d8FramesProgram } from '../../../tools/fixtures/d3d8-frames-program.mjs';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const FRAMES = 40;

/**
 * An app of `executable` with its graphics in a worker over a card that keeps what it is given.
 *
 * @param {import('node:test').TestContext} t @param {Uint8Array} executable
 * @param {boolean} rust  drawn by the core in Rust
 */
async function drawnInWorker(t, executable, rust){
    const { thread, openWorker } = graphicsThread({ frames: 'none' }, undefined, { keeps: true });
    t.after(()=>thread.terminate());
    const { device, queue, screen, canvas, finish } = createFakeDevice(
        { workDone: true, quiet: true });
    const finishing = setInterval(finish, 1);
    t.after(()=>clearInterval(finishing));
    const app = await createApp({ executable, exitNotice: false, cpu: { cores: 1 },
        graphics: { rust }, device: { device, queue, screen, canvas, openWorker } });
    t.after(()=>app.dispose());
    return app;
}

/**
 * That the renderer asked for is the one that drew: one left out would pass for the other.
 *
 * @param {any} app @param {'d3d8' | 'd3d9'} api @param {boolean} rust
 */
async function drawnBy(app, api, rust){
    const said = ()=>app.debug.tables().find((/** @type {any} */ one)=>one.name === 'graphics')
        .metrics.drawnBy;
    for (let look = 0; look < 500 && !said()?.startsWith(api); look++)
    {
        await setTimeout(20);
    }
    assert.equal(said(), `${api} in ${rust ? 'Rust' : 'JavaScript'}: 1`);
}

/** What the report says of the bytes read back. @param {any} app */
const readBackOf = app=>JSON.parse(JSON.stringify(app.diagnostics())
    .match(/"readBack":({[^}]*"asked"[^}]*})/)?.[1] ?? '{}');

/** Each case by either renderer. @template T @param {readonly T[]} cases @returns {[T, boolean][]} */
const byEither = cases=>cases.flatMap(one=>/** @type {[T, boolean][]} */ ([[one, false],
    [one, true]]));

for (const [[name, size], rust] of byEither(
    /** @type {[keyof typeof D3DFMT, [number, number]][]} */ ([['X8R8G8B8', [64, 32]],
        ['X8R8G8B8', [322, 200]], ['R5G6B5', [64, 32]], ['R5G6B5', [322, 200]],
        ['R5G6B5', [800, 600]]])))
{
    test(`a back buffer of ${name}, ${size.join('x')}, locked every frame has the frame's`
        + ` picture, drawn in ${rust ? 'Rust' : 'JavaScript'}`,
    { timeout: 60_000 }, async t=>{
        const app = await drawnInWorker(t, d3d8FramesProgram({ frames: FRAMES, draws: 2,
            readsBack: true, size, format: D3DFMT[name] }), rust);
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
        await drawnBy(app, 'd3d8', rust);
        const { asked, sent, shared, unused } = readBackOf(app);
        const bytes = surfaceBytes(D3DFMT[name], ...size);
        assert.equal(sent + shared, FRAMES * bytes);
        // Not every one: the first comes while the worker still reads the pages of the
        // surface just made, and on a busy machine it may be done before the place is given.
        assert.ok(asked < FRAMES / 2 && unused < FRAMES / 2 && shared > FRAMES / 2 * bytes,
            `${asked} ${unused} ${sent} ${shared}`);
    });
}

const ROUNDS = 6;
const [WIDTH, HEIGHT] = [96, 80];
/** What the program puts in the surface made after the one let go of. */
const NEXT = 0x5a5a5a5a;
/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/**
 * Each round: a target cleared, locked, locked again; cleared to another colour and copied into a
 * surface in memory, which is let go of at once in every other round and read in the rest; and
 * then a surface of its shape made, written and read once the card has answered again.
 *
 * @param {32 | 64} bits
 */
function targetProgram(bits){
    const long = bits === 64;
    const pointer = long ? 8 : 4;
    return widthProgram(bits, {
        imports: {
            'USER32.dll': ['CreateWindowExA'],
            'D3D9.dll': ['Direct3DCreate9'],
            'KERNEL32.dll': ['ExitProcess', 'CreateFileA', 'WriteFile', 'CloseHandle'],
        },
        text: { className: 'STATIC', logName: 'C:\\pixels.bin' },
        data: { hwnd: 8, root: 8, device: 8, target: 8, memory: 8, next: 8, present: 72, rect: 16,
            bits: 8, file: 8, wrote: 8, pixels: ROUNDS * 4 * 8 },
    }, w=>{
        const device = (/** @type {string} */ name, /** @type {any[]} */ args = [])=>
            w.method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), args);
        const surface = (/** @type {string} */ of, /** @type {string} */ name,
            /** @type {any[]} */ args = [])=>
            w.method(of, slotIn(IDIRECT3DSURFACE9_SLOTS, name), args);
        const clear = (/** @type {number} */ colour)=>
            device('Clear', [0, 0, 1, colour, { float: 1 }, 0]);
        const lock = (/** @type {string} */ of)=>{
            surface(of, 'LockRect', [at('rect'), 0, 0]);
            // The structure's pBits, into a data entry of its own.
            w.address('rect');
            w.put(...long ? [0x48] : [], 0x8b, 0x40, pointer);
            w.keep('bits');
        };
        /** The last pixel there, kept. @param {string} of @param {number} index */
        const read = (of, index)=>{
            lock(of);
            w.load('bits');
            w.put(0x8b, 0x80, ...u32((WIDTH * HEIGHT - 1) * 4)); // mov eax, [eax + last]
            w.keep('pixels', index * 8);
            surface(of, 'UnlockRect');
        };
        const made = (/** @type {string} */ into)=>device('CreateOffscreenPlainSurface',
            [WIDTH, HEIGHT, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, at(into), 0]);
        w.call('CreateWindowExA', [0, at('className'), at('className'), 0x10cf0000, 0, 0, 200, 200,
            0, 0, 0, 0]);
        w.keep('hwnd');
        w.call('Direct3DCreate9', [32]);
        w.keep('root');
        // One back buffer, X8R8G8B8, DISCARD, windowed: the window's handle lies as a pointer does.
        [WIDTH, HEIGHT, D3DFMT.X8R8G8B8, 1, 0, 0, 1].forEach((value, index)=>
            w.store('present', index * 4, value));
        w.load('hwnd');
        w.keep('present', long ? 32 : 28);
        w.store('present', long ? 40 : 32, 1);
        w.method('root', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'),
            [0, 1, held('hwnd'), 0x20, at('present'), at('device')]);
        device('CreateRenderTarget', [WIDTH, HEIGHT, D3DFMT.A8R8G8B8, 0, 0, 1, at('target'), 0]);
        device('SetRenderTarget', [0, held('target')]);
        for (let round = 0; round < ROUNDS; round++)
        {
            clear(first(round));
            read('target', round * 4);
            read('target', round * 4 + 1);
            clear(second(round));
            made('memory');
            device('GetRenderTargetData', [held('target'), held('memory')]);
            if (round % 2 === 0)
            {
                read('memory', round * 4 + 2);
            }
            surface('memory', 'Release');
            made('next');
            lock('next');
            w.storeThrough('bits', (WIDTH * HEIGHT - 1) * 4, NEXT);
            surface('next', 'UnlockRect');
            clear(first(round));
            read('target', round * 4 + 3);
            read('next', round * 4 + 3);
            surface('next', 'Release');
        }
        w.call('CreateFileA', [at('logName'), 0x40000000, 0, 0, 2, 0, 0]);
        w.keep('file');
        w.call('WriteFile', [held('file'), at('pixels'), ROUNDS * 4 * 8, at('wrote'), 0]);
        w.call('CloseHandle', [held('file')]);
        w.exit();
    });
}
const first = (/** @type {number} */ round)=>(0xff000000 | 0x010203 * (round + 1)) >>> 0;
const second = (/** @type {number} */ round)=>(0x80000000 | 0x040506 * (round + 1)) >>> 0;

// The core in Rust addresses 32 bits: a 64-bit program is drawn in JavaScript (`drawnInRust`).
for (const [bits, rust] of /** @type {[32 | 64, boolean][]} */ ([[32, false], [32, true],
    [64, false]]))
{
    test(`${bits} bits: a target locked again undrawn is the same, and pixels on their way to a`
        + ' surface let go of never reach the next one\'s memory, drawn in '
        + (rust ? 'Rust' : 'JavaScript'), { timeout: 60_000 }, async t=>{
        const app = await drawnInWorker(t, targetProgram(bits), rust);
        await app.run();
        const log = await app.files.read('C:\\pixels.bin');
        const view = new DataView(log.buffer, log.byteOffset, log.byteLength);
        const seen = Array.from({ length: ROUNDS * 4 }, (_, index)=>
            view.getUint32(index * 8, true));
        assert.deepEqual(seen, Array.from({ length: ROUNDS }, (_, round)=>[first(round),
            first(round), round % 2 === 0 ? second(round) : 0, NEXT]).flat());
        await drawnBy(app, 'd3d9', rust);
        const said = readBackOf(app);
        // Three reads a round, and none for the lock of what was not drawn into since.
        assert.equal(said.sent + said.shared, ROUNDS * 3 * WIDTH * HEIGHT * 4,
            JSON.stringify(said));
        // The target's own go straight there; into a surface just made, whose pages the worker
        // may still read, the place may have to be asked for.
        assert.ok(said.shared >= ROUNDS * WIDTH * HEIGHT * 4, JSON.stringify(said));
        assert.ok(said.unused < ROUNDS, 'no place given each round for what is not read');
    });
}
