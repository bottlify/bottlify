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
import { LOOKED } from './layers/graphics/remote/given-locks.js';
import { D3DFMT, D3DPOOL, surfaceBytes } from './layers/graphics/d3d9/constants.js';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSURFACE9_SLOTS, IDIRECT3DTEXTURE9_SLOTS,
} from './layers/graphics/d3d9/interfaces.js';
import { d3d8FramesProgram } from '../../../tools/fixtures/d3d8-frames-program.mjs';
import { FRAME, at, held, random, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const FRAMES = 40;

/**
 * An app of `executable` with its graphics in a worker over a card that keeps what it is given.
 *
 * @param {import('node:test').TestContext} t @param {Uint8Array} executable
 * @param {boolean} rust  drawn by the core in Rust
 * @param {{ cpu?: { cores: number }, graphics?: Record<string, any> }} [options]
 */
async function drawnInWorker(t, executable, rust, { cpu = { cores: 1 }, graphics } = {}){
    const { thread, openWorker } = graphicsThread({ frames: 'none' }, undefined, { keeps: true });
    t.after(()=>thread.terminate());
    const { device, queue, screen, canvas, finish } = createFakeDevice(
        { workDone: true, quiet: true });
    const finishing = setInterval(finish, 1);
    t.after(()=>clearInterval(finishing));
    const app = await createApp({ executable, exitNotice: false, cpu,
        graphics: { rust, ...graphics }, device: { device, queue, screen, canvas, openWorker } });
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
        // The first comes while the worker still reads the pages of the surface just made, and
        // the busier the machine the more often it is done before the place is given.
        assert.ok(asked < FRAMES && unused < FRAMES && shared > 0,
            `${asked} ${unused} ${sent} ${shared}`);
    });
}

const LONG = 200;
for (const [[what, looks, given, touched], rust] of byEither(
    /** @type {[string, number, number, number][]} */ ([
        ['never looks at', 0xffffffff, LONG - 8, 0],
        ['looks at once in four', 3, LONG - 8, (LONG - 8) / 4],
        ['always looks at', 0, LOOKED, LOOKED],
        ['has in memory others may see', 0xffffffff, 0, 0]])))
{
    test(`a back buffer a program locks every frame and ${what} waits for the card only then, ${
        rust ? 'Rust' : 'JavaScript'}`,
    { timeout: 60_000 }, async t=>{
        const size = /** @type {[number, number]} */ ([128, 64]);
        const app = await drawnInWorker(t, d3d8FramesProgram({ frames: LONG, draws: 2,
            readsBack: true, size, looks, onStack: !what.startsWith('has') }), rust);
        await app.run();
        const log = await app.files.read('C:\\locks.bin');
        const view = new DataView(log.buffer, log.byteOffset, log.byteLength);
        const seen = Array.from({ length: LONG }, (_, frame)=>
            view.getUint32(frame * 8 + 4, true) & 0xffffff);
        assert.deepEqual(seen, Array.from({ length: LONG }, (_, frame)=>
            ((LONG - frame & looks) === 0 ? LONG - frame : 0)), 'each look its frame\'s own');
        const said = readBackOf(app);
        assert.deepEqual([said.given, said.touched], [given, touched]);
        // What its locks held it to, its presents do from then on (`latency.js` `near`).
        assert.equal(said.near, given > 0 ? 1 : 0);
        assert.equal(said.sent + said.shared, (LONG - given + touched)
                * surfaceBytes(D3DFMT.X8R8G8B8, ...size), 'read back where it waited alone');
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

const FRAMES_TEXTURED = 24;
const TEXTURE_SIDE = 16;

/**
 * Each frame: cleared, one texture drawn with and another, the back buffer locked and looked at;
 * then, with a draw of the second waiting in the ring, the first locked, written and drawn with.
 * `reused` locks it with its own draw still waiting: that lock is the host's.
 *
 * @param {32 | 64} bits @param {boolean} reused
 */
function texturedProgram(bits, reused){
    const long = bits === 64;
    const pointer = long ? 8 : 4;
    return widthProgram(bits, {
        imports: {
            'USER32.dll': ['CreateWindowExA'],
            'D3D9.dll': ['Direct3DCreate9'],
            'KERNEL32.dll': ['ExitProcess', 'CreateFileA', 'WriteFile', 'CloseHandle'],
        },
        text: { className: 'STATIC', logName: 'C:\\textured.bin' },
        data: { hwnd: 8, root: 8, device: 8, back: 8, one: 8, two: 8, present: 72, rect: 16,
            bits: 8, file: 8, wrote: 8, vertices: 3 * 20, pixels: FRAMES_TEXTURED * 8 },
    }, w=>{
        const device = (/** @type {string} */ name, /** @type {any[]} */ args = [])=>
            w.method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), args);
        const texture = (/** @type {string} */ of, /** @type {string} */ name,
            /** @type {any[]} */ args = [])=>
            w.method(of, slotIn(IDIRECT3DTEXTURE9_SLOTS, name), args);
        const surface = (/** @type {string} */ name, /** @type {any[]} */ args = [])=>
            w.method('back', slotIn(IDIRECT3DSURFACE9_SLOTS, name), args);
        const given = ()=>{
            w.address('rect');
            w.put(...long ? [0x48] : [], 0x8b, 0x40, pointer);
            w.keep('bits');
        };
        const draw = (/** @type {string} */ of)=>{
            device('SetTexture', [0, held(of)]);
            device('DrawPrimitiveUP', [4, 1, at('vertices'), 20]);
        };
        const fill = (/** @type {string} */ of, /** @type {number} */ value)=>{
            texture(of, 'LockRect', [0, at('rect'), 0, 0]);
            given();
            w.storeThrough('bits', 4 * (TEXTURE_SIDE * TEXTURE_SIDE - 1), value);
            texture(of, 'UnlockRect', [0]);
        };
        w.call('CreateWindowExA', [0, at('className'), at('className'), 0x10cf0000, 0, 0, 200, 200,
            0, 0, 0, 0]);
        w.keep('hwnd');
        w.call('Direct3DCreate9', [32]);
        w.keep('root');
        [WIDTH, HEIGHT, D3DFMT.X8R8G8B8, 1, 0, 0, 1].forEach((value, index)=>
            w.store('present', index * 4, value));
        w.load('hwnd');
        w.keep('present', long ? 32 : 28);
        w.store('present', long ? 40 : 32, 1);
        // D3DPRESENTFLAG_LOCKABLE_BACKBUFFER
        w.store('present', long ? 52 : 44, 1);
        w.method('root', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'),
            [0, 1, held('hwnd'), 0x20, at('present'), at('device')]);
        device('GetBackBuffer', [0, 0, 0, at('back')]);
        ['one', 'two'].forEach(of=>{
            device('CreateTexture', [TEXTURE_SIDE, TEXTURE_SIDE, 1, 0, D3DFMT.A8R8G8B8,
                D3DPOOL.MANAGED, at(of), 0]);
            // The guest takes a level's lock from the third on.
            fill(of, 1);
            fill(of, 2);
        });
        // D3DFVF_XYZ | D3DFVF_TEX1
        device('SetFVF', [0x102]);
        for (let frame = 0; frame < FRAMES_TEXTURED; frame++)
        {
            device('Clear', [0, 0, 1, first(frame), { float: 1 }, 0]);
            device('BeginScene');
            draw('one');
            draw('two');
            device('EndScene');
            surface('LockRect', [at('rect'), 0, 0]);
            given();
            w.load('bits');
            w.put(0x8b, 0x80, ...u32((WIDTH * HEIGHT - 1) * 4)); // mov eax, [eax + last]
            w.keep('pixels', frame * 8);
            surface('UnlockRect');
            device('BeginScene');
            draw(reused ? 'one' : 'two');
            reused && device('SetTexture', [0, held('two')]);
            fill('one', frame + 3);
            draw('one');
            device('EndScene');
            device('Present', [0, 0, 0, 0]);
        }
        w.call('CreateFileA', [at('logName'), 0x40000000, 0, 0, 2, 0, 0]);
        w.keep('file');
        w.call('WriteFile', [held('file'), at('pixels'), FRAMES_TEXTURED * 8, at('wrote'), 0]);
        w.call('CloseHandle', [held('file')]);
        w.exit();
    });
}

for (const [bits, rust, reused] of /** @type {[32 | 64, boolean, boolean][]} */ ([
    [32, false, false], [32, true, false], [64, false, false],
    [32, false, true], [32, true, true], [64, false, true]]))
{
    test(`${bits} bits, ${rust ? 'Rust' : 'JavaScript'}: a texture written as ${reused
        ? 'its own draw waits is the host\'s to lock' : 'another\'s draw waits is the guest\'s'
    }, in a frame that locks the back buffer too`, { timeout: 60_000 }, async t=>{
        const app = await drawnInWorker(t, texturedProgram(bits, reused), rust);
        await app.run();
        const log = await app.files.read('C:\\textured.bin');
        const view = new DataView(log.buffer, log.byteOffset, log.byteLength);
        assert.deepEqual(Array.from({ length: FRAMES_TEXTURED }, (_, frame)=>
            view.getUint32(frame * 8, true) & 0xffffff),
        Array.from({ length: FRAMES_TEXTURED }, (_, frame)=>first(frame) & 0xffffff));
        await drawnBy(app, 'd3d9', rust);
        const said = JSON.stringify(await app.report());
        const waited = Number(said.match(/"hostLevelLocks":{[^}]*"pending":(\d+)/)?.[1]);
        assert.equal(waited, reused ? FRAMES_TEXTURED : 0);
    });
}

const [TURNS, SEEDS, READONLY, NO_MORE] = [140, 5, 0x10, 0x800];
/** Half a megabyte of pixels, which the heap gives pages of their own: with a smaller target's last
 * page shared, what is done to the block after it is a touch too, wherever that one lies. */
const [WIDE, HIGH] = [512, 256];
/** The places of a surface a program looks at and writes, in pixels: first, last and between. */
const PLACES = [0, 1, WIDE + 7, WIDE * HIGH / 2, WIDE * HIGH - 1];

/**
 * Turns of a program over a target and the back buffer: each cleared to a colour of its own, locked
 * to read or to write, and while it is so now and then read, written, handed to WriteFile and to
 * ReadFile, drawn into, presented past or asked of again; with what each call answered and each
 * look saw kept, and the whole target saved at the end.
 *
 * @param {32 | 64} bits @param {number} seed
 */
function turnsProgram(bits, seed){
    const long = bits === 64;
    const pointer = long ? 8 : 4;
    const draw = random(seed * 977);
    const LOG = TURNS * 24;
    return widthProgram(bits, {
        room: 0x40000,
        imports: {
            'USER32.dll': ['CreateWindowExA'],
            'D3D9.dll': ['Direct3DCreate9'],
            'KERNEL32.dll': ['ExitProcess', 'CreateFileA', 'ReadFile', 'WriteFile', 'CloseHandle',
                'SetFilePointer', 'GetTickCount'],
        },
        text: { className: 'STATIC', logName: 'C:\\turns.bin', bytesName: 'C:\\bytes.bin' },
        data: { hwnd: 8, root: 8, device: 8, target: 8, back: 8, present: 72, rect: 16, bits: 8,
            file: 8, bytes: 8, copied: 16, wrote: 8, log: LOG * 8 },
    }, w=>{
        let at8 = 0;
        /** EAX kept in the program's log. */
        const note = ()=>w.keep('log', at8++ * 8);
        const device = (/** @type {string} */ name, /** @type {any[]} */ args = [])=>
            w.method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), args);
        const surface = (/** @type {string} */ of, /** @type {string} */ name,
            /** @type {any[]} */ args = [])=>
            w.method(of, slotIn(IDIRECT3DSURFACE9_SLOTS, name), args);
        const look = (/** @type {number} */ place)=>{
            w.load('bits');
            w.put(0x8b, 0x80, ...u32(place * 4)); // mov eax, [eax + place]
            note();
        };
        const opened = (/** @type {string} */ name, /** @type {string} */ into)=>{
            w.call('CreateFileA', [at(name), 0xc0000000, 3, 0, 2, 0, 0]);
            w.keep(into);
        };
        w.call('CreateWindowExA', [0, at('className'), at('className'), 0x10cf0000, 0, 0, 200, 200,
            0, 0, 0, 0]);
        w.keep('hwnd');
        w.call('Direct3DCreate9', [32]);
        w.keep('root');
        [WIDE, HIGH, D3DFMT.X8R8G8B8, 1, 0, 0, 1].forEach((value, index)=>
            w.store('present', index * 4, value));
        w.load('hwnd');
        w.keep('present', long ? 32 : 28);
        w.store('present', long ? 40 : 32, 1);
        // D3DPRESENTFLAG_LOCKABLE_BACKBUFFER
        w.store('present', long ? 52 : 44, 1);
        w.method('root', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'),
            [0, 1, held('hwnd'), 0x20, at('present'), at('device')]);
        device('CreateRenderTarget', [WIDE, HIGH, D3DFMT.A8R8G8B8, 0, 0, 1, at('target'), 0]);
        device('GetBackBuffer', [0, 0, 0, at('back')]);
        opened('bytesName', 'bytes');
        for (let turn = 0; turn < TURNS; turn++)
        {
            const of = draw(3) ? 'target' : 'back';
            device('SetRenderTarget', [0, held(of)]);
            const clear = ()=>device('Clear', [0, 0, 1, (0xff000000 | draw(0x1000000)) >>> 0,
                { float: 1 }, 0]);
            // Each of the first waits, after which locks may be given.
            (turn < 10 || draw(8)) && clear();
            const reads = draw(3) > 0;
            // Now and then where another thread could find it.
            const answer = draw(10) ? FRAME : 'rect';
            surface(of, 'LockRect', [at(answer), 0, (reads ? READONLY : 0) | (draw(2) ? NO_MORE
                : 0)]);
            note();
            /** Their address into a data entry: by a register, or past them all. */
            const take = ()=>{
                if (answer === 'rect')
                {
                    w.address('rect');
                    w.put(...long ? [0x48] : [], 0x8b, 0x40, pointer); // mov eax, [eax + 4]
                }
                else if (draw(2))
                {
                    // push [ebp + 4]; pop [esp + 4 or, in long mode, rsp + 32]; mov eax, [it]
                    w.put(0xff, 0x75, pointer, 0x8f, 0x44, 0x24, long ? 0x20 : 0xf0,
                        ...long ? [0x48] : [], 0x8b, 0x44, 0x24, long ? 0x20 : 0xf0);
                }
                else
                {
                    w.put(...long ? [0x48] : [], 0x8b, 0x45, pointer); // mov eax, [ebp + 4]
                }
                w.keep('bits');
            };
            // Most touch nothing, as a program that only holds the card back; the rest are enough
            // by themselves, wherever the block after the pixels lies.
            for (let step = draw(5) > 1 ? 0 : 1 + draw(5); step > 0; step--)
            {
                const place = PLACES[draw(PLACES.length)];
                const what = draw(13);
                if (what < 4)
                {
                    take();
                    look(place);
                }
                else if (what === 4 && !reads)
                {
                    take();
                    w.storeThrough('bits', place * 4, (0xff000000 | draw(0x1000000)) >>> 0);
                }
                else if (what === 5)
                {
                    take();
                    w.call('SetFilePointer', [held('bytes'), 0, 0, 0]);
                    w.call('WriteFile', [held('bytes'), held('bits'), 64, at('wrote'), 0]);
                    w.call('SetFilePointer', [held('bytes'), 0, 0, 0]);
                    w.call('ReadFile', [held('bytes'), at('copied'), 16, at('wrote'), 0]);
                    w.foldWord('copied', 12);
                    w.put(0x89, 0xf8); // mov eax, edi
                    note();
                }
                else if (what === 6 && !reads)
                {
                    take();
                    w.call('SetFilePointer', [held('bytes'), 0, 0, 0]);
                    w.call('ReadFile', [held('bytes'), held('bits'), 32, at('wrote'), 0]);
                }
                else if (what < 11)
                {
                    clear();
                }
                else if (what === 11)
                {
                    device('Present', [0, 0, 0, 0]);
                }
                else
                {
                    surface(of, 'LockRect', [at('rect'), 0, READONLY]);
                    note();
                }
            }
            surface(of, 'UnlockRect');
            note();
            if (draw(8) === 0)
            {
                // What the card has of it now, by another way.
                surface(of, 'LockRect', [at('rect'), 0, READONLY]);
                w.address('rect');
                w.put(...long ? [0x48] : [], 0x8b, 0x40, pointer);
                w.keep('bits');
                PLACES.forEach(look);
                surface(of, 'UnlockRect');
            }
            device('Present', [0, 0, 0, 0]);
        }
        opened('logName', 'file');
        w.call('WriteFile', [held('file'), at('log'), LOG * 8, at('wrote'), 0]);
        w.call('CloseHandle', [held('file')]);
        w.exit();
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: programs see the same of their targets with locks given as with each`
        + ' waited for', { timeout: 240_000 }, async t=>{
        const sum = { given: 0, touched: 0 };
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const executable = turnsProgram(bits, seed);
            /** @type {Uint8Array[]} */
            const logs = [];
            for (const givenLocks of [false, true])
            {
                const app = await drawnInWorker(t, executable, seed % 2 === 0,
                    { graphics: { givenLocks } });
                await app.run();
                logs.push(await app.files.read('C:\\turns.bin'));
                const said = readBackOf(app);
                givenLocks || assert.equal(said.given, 0, 'the arm that waits');
                sum.given += said.given;
                sum.touched += said.touched;
            }
            const [waited, given] = logs.map(log=>new Uint32Array(log.slice().buffer));
            const word = waited.findIndex((one, k)=>one !== given[k]);
            assert.equal(word, -1, `seed ${seed}: word ${word} is 0x${
                given[word]?.toString(16)} with locks given, 0x${
                waited[word]?.toString(16)} waited for`);
        }
        assert.ok(sum.touched > SEEDS * 8 && sum.given - sum.touched > SEEDS * 8,
            JSON.stringify(sum));
        t.diagnostic(JSON.stringify(sum));
    });
}

const HANDED = 60;
/** How the address leaves the locking thread's stack for `shown`, which EDX has the address of. */
const WAYS = /** @type {const} */ ({
    // mov eax, [ebp + p]; mov [edx], eax
    'by a register': (/** @type {number[]} */ wide, /** @type {number} */ p)=>
        [...wide, 0x8b, 0x45, p, ...wide, 0x89, 0x02],
    // push [ebp + p]; pop [edx]
    'by a push and a pop': (/** @type {number[]} */ _, /** @type {number} */ p)=>
        [0xff, 0x75, p, 0x8f, 0x02],
    // movq xmm0, [ebp + p]; movq [edx], xmm0
    'by a vector': (/** @type {number[]} */ _, /** @type {number} */ p)=>
        [0xf3, 0x0f, 0x7e, 0x45, p, 0x66, 0x0f, 0xd6, 0x02],
    // mov eax, [ebp + p]; not eax; mov [edx], eax
    'changed first': (/** @type {number[]} */ wide, /** @type {number} */ p)=>
        [...wide, 0x8b, 0x45, p, ...wide, 0xf7, 0xd0, ...wide, 0x89, 0x02],
});

/**
 * A thread clears its target and locks it, hands the address over and sleeps till another has
 * looked there, some thousand times each, so that its code is translated, and kept what it saw.
 *
 * @param {32 | 64} bits @param {keyof typeof WAYS} way
 */
function handedProgram(bits, way){
    const long = bits === 64;
    const wide = long ? [0x48] : [];
    return widthProgram(bits, {
        imports: {
            'USER32.dll': ['CreateWindowExA'],
            'D3D9.dll': ['Direct3DCreate9'],
            'KERNEL32.dll': ['ExitProcess', 'CreateFileA', 'WriteFile', 'CloseHandle',
                'CreateThread', 'Sleep'],
        },
        text: { className: 'STATIC', logName: 'C:\\handed.bin' },
        data: { hwnd: 8, root: 8, device: 8, target: 8, present: 72, file: 8, wrote: 8, shown: 16,
            place: 8, seen: 8, looks: 8, log: HANDED * 8 },
        routines: { looks: { args: 1, body: w=>{
            w.label('again');
            w.call('Sleep', [0]);
            w.load('shown');
            w.test();
            w.jump('jz', 'again');
            way === 'changed first' && w.put(...wide, 0xf7, 0xd0); // not eax
            w.keep('place');
            w.store('looks', 0, 2000);
            w.label('look');
            w.load('place');
            w.put(0x8b, 0x00); // mov eax, [eax]
            w.keep('seen');
            w.add('looks', -1);
            w.jump('jnz', 'look');
            w.store('shown', 0, 0);
            w.store('shown', 4, 0);
            w.jump('jmp', 'again');
        } } },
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
        w.keep('present', long ? 32 : 28);
        w.store('present', long ? 40 : 32, 1);
        w.method('root', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'),
            [0, 1, held('hwnd'), 0x20, at('present'), at('device')]);
        device('CreateRenderTarget', [WIDTH, HEIGHT, D3DFMT.A8R8G8B8, 0, 0, 1, at('target'), 0]);
        device('SetRenderTarget', [0, held('target')]);
        w.call('CreateThread', [0, 0, at('looks'), 0, 0, 0]);
        for (let turn = 0; turn < HANDED; turn++)
        {
            device('Clear', [0, 0, 1, (0xff000000 | turn + 1) >>> 0, { float: 1 }, 0]);
            surface('LockRect', [at(FRAME), 0, READONLY]);
            // Every other one only holds the card back, or the rule is off for the program.
            if (turn < 8 || turn % 3 === 0)
            {
                w.address('shown');
                w.put(...wide, 0x89, 0xc2); // mov edx, eax
                w.put(...WAYS[way](wide, long ? 8 : 4));
                w.label(`wait${turn}`);
                w.call('Sleep', [0]);
                w.load('shown');
                w.test();
                w.jump('jnz', `wait${turn}`);
                w.load('seen');
                w.keep('log', turn * 8);
            }
            surface('UnlockRect');
            device('Present', [0, 0, 0, 0]);
        }
        w.call('CreateFileA', [at('logName'), 0x40000000, 0, 0, 2, 0, 0]);
        w.keep('file');
        w.call('WriteFile', [held('file'), at('log'), HANDED * 8, at('wrote'), 0]);
        w.call('CloseHandle', [held('file')]);
        w.exit();
    });
}

const HANDINGS = Object.keys(WAYS).flatMap(way=>[[way, 1], [way, 2]]);
for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [way, cores] of /** @type {[keyof typeof WAYS, number][]} */ (HANDINGS))
    {
        test(`${bits} bits: a thread given a locked target's address ${way} sees its picture,`
            + ` ${cores} executors`,
        { timeout: 60_000 }, async t=>{
            const app = await drawnInWorker(t, handedProgram(bits, way), bits === 32,
                { cpu: { cores } });
            await app.run();
            const log = await app.files.read('C:\\handed.bin');
            const view = new DataView(log.buffer, log.byteOffset, log.byteLength);
            const seen = Array.from({ length: HANDED }, (_, turn)=>
                view.getUint32(turn * 8, true));
            assert.deepEqual(seen, Array.from({ length: HANDED }, (_, turn)=>
                (turn < 8 || turn % 3 === 0 ? (0xff000000 | turn + 1) >>> 0 : 0)));
            const said = readBackOf(app);
            // Where its thread ran elsewhere the lock is made as ever.
            assert.ok(cores > 1 || said.given > HANDED / 2
                    && said.touched >= (HANDED - 8) / 3 - 1, JSON.stringify(said));
        });
    }
}
