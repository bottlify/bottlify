/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 9 device puts on the queue, evaluated on the processor.
 *
 * These are the byte-exact kind: the frame is not looked at, it is recomputed
 * from the commands the device recorded and the bytes the backend actually sent
 * -- with the software reference in `webgpu/internal/reference.js` -- and
 * compared value for value. No tolerance, ever. What that proves is the
 * formula and the plumbing up to the queue: the channel order, the viewport
 * mapping, and that the bytes a program wrote through a lock are the bytes a
 * draw reads.
 *
 * Coverage is the one thing not asserted wholesale. A cleared frame is compared
 * as a whole image because every pixel of it is decided. A triangle is not: its
 * edge pixels are decided by a rasterisation rule this engine does not own, and
 * a stored image of one would freeze whatever rule the evaluator here happens
 * to use. So the triangle is asserted at named pixels, chosen so that no edge
 * passes through the centre of any of them and every rule agrees.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getHeapSnapshot } from 'node:v8';
import { bytesPerAwait } from '../../../../../../tools/fixtures/allocation.mjs';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import {
    D3DERR_INVALIDCALL, D3DERR_NOTAVAILABLE, D3DFMT, D3DPOOL, D3DRS, D3DRTYPE, D3DSWAPEFFECT,
    D3DUSAGE, D3D_OK,
} from './constants.js';
import {
    D3DCLEAR, D3DFMT_INDEX, D3DLOCK, D3DPT, D3DTA, D3DTEXF, D3DTOP, D3DTSS,
} from '../d3d8/constants.js';
import { D3DISSUE, D3DQUERYTYPE, createDirect3D9 } from './device.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { UNIFORM_AT } from '../d3d8/render.js';
import { commandSlot } from './commands.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';
import { D3DLOCK_NO_DIRTY_UPDATE } from './resources.js';
import {
    blendPixel, clear as referenceClear, createReferenceSurface, toBase64,
} from '../webgpu/internal/reference.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';

/** Where the harness's allocator hands storage out from, backed by real bytes. */
const RAM_BASE = 0x40000000;
const RAM_SIZE = 8 << 20;

/** x, y, z, rhw and a packed colour. */
const FVF_TRIANGLE = FVF.XYZRHW | FVF.DIFFUSE;
const TRIANGLE_STRIDE = 20;

/** @param {number} r @param {number} g @param {number} b @param {number} [a] */
const argb = (r, g, b, a = 255)=>((a << 24) | (r << 16) | (g << 8) | b) >>> 0;

/**
 * A device over the recording GPU, with guest memory it can read and an
 * allocator that hands out addresses inside it.
 *
 * The allocator is the point of the arrangement: a lock hands the program the
 * address it returns, and the unlock reads those bytes back through
 * `readMemory`. An address invented for the purpose would read back as zeroes
 * with nothing reporting a failure.
 *
 * @param {{ width?: number, height?: number, depth?: boolean,
 *     occlusionSamples?: (slot: number) => number,
 *     services?: import('./device.js').DeviceServices,
 *     read?: (address: number, length: number) => void }} [options]
 *     every read through a copy is kept in `reads`, every read in place in `windows`;
 *     `read` is told of each, before it is made
 */
function harness(options = {}){
    const gpu = createFakeDevice({ occlusionSamples: options.occlusionSamples });
    /** @type {any[]} */
    const presented = [];
    const backend = createBackend({
        scratches: testScratch,
        device: gpu.device,
        queue: gpu.queue,
        presentTo: frame=>presented.push({ ...frame }),
        now: ()=>0,
    });
    const ram = new Uint8Array(RAM_SIZE);
    let next = RAM_BASE;
    /** Every read of guest memory the device made, as [address, length]. @type {number[][]} */
    const reads = [];
    /** Every read in place, as [address, length]. @type {number[][]} */
    const windows = [];
    const d3d = createDirect3D9({ ...deviceRooms(), backend, ...options.services,
        guest: portOver(ram, {
            readBytes: (address, length)=>{
                options.read?.(address, length);
                reads.push([address, length]);
                return ram.slice(address - RAM_BASE, address - RAM_BASE + length);
            },
            window: (address, length)=>{
                options.read?.(address, length);
                windows.push([address, length]);
                return ram.subarray(address - RAM_BASE, address - RAM_BASE + length);
            },
        }, 4, RAM_BASE),
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        allocate: bytes=>{
            const address = next;
            next += bytes + 0x100;
            return address;
        },
    });
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD,
        backBufferCount: 1,
        backBufferWidth: options.width ?? 4,
        backBufferHeight: options.height ?? 4,
        backBufferFormat: D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: options.depth ?? true,
        autoDepthStencilFormat: D3DFMT.D24S8,
    }, out), D3D_OK);

    return {
        reads,
        windows,
        gpu,
        presented,
        device: out.device,
        /** Whether an address is one this harness's allocator handed out. */
        isGuestMemory: (/** @type {number} */ address)=>
            address >= RAM_BASE && address < RAM_BASE + RAM_SIZE,
        /** @param {number} address @param {Uint8Array} bytes */
        write(address, bytes){
            ram.set(bytes, address - RAM_BASE);
        },
        /** Draws the frame and waits for it to reach the queue. */
        async present(){
            assert.equal(out.device.Present(), D3D_OK);
            await out.device.idle();
        },
    };
}

/**
 * One pre-transformed vertex, as the guest lays it out.
 *
 * @param {number} x @param {number} y @param {number} color
 */
function vertex(x, y, color){
    const bytes = new DataView(new ArrayBuffer(TRIANGLE_STRIDE));
    bytes.setFloat32(0, x, true);
    bytes.setFloat32(4, y, true);
    bytes.setFloat32(8, 0.5, true);
    bytes.setFloat32(12, 1, true);
    bytes.setUint32(16, color >>> 0, true);
    return new Uint8Array(bytes.buffer);
}

/**
 * The bytes the queue received for a range of a buffer: the last write that
 * covered it.
 *
 * @param {any} gpu @param {{ gpu: any, offset: number }} at @param {number} length
 */
function queuedBytes(gpu, at, length){
    const writes = gpu.of('writeBuffer').filter((/** @type {any} */ call)=>
        call.buffer === at.gpu && call.bufferOffset <= at.offset
            && call.bufferOffset + call.size >= at.offset + length);
    assert.ok(writes.length > 0, 'the vertices this draw reads reached the queue');
    const write = writes[writes.length - 1];
    const from = at.offset - write.bufferOffset;
    return write.bytes.subarray(from, from + length);
}

/** @param {any} surface @param {number} x @param {number} y */
const pixelAt = (surface, x, y)=>
    [...surface.bytes.subarray((y * surface.width + x) * 4, (y * surface.width + x) * 4 + 4)];

/**
 * The three positions and the colour a draw actually sent, read back out of the
 * queue rather than out of what the test wrote.
 *
 * @param {ReturnType<typeof harness>} h @param {any} command
 * @param {Uint8Array} [bytes]  what the draw's buffer holds from its offset: by default what
 *     one write to the queue put there, through the first vertex and not from it, since the
 *     draw names its start as an index into the buffer, where an offset stream ends up
 */
function queuedTriangle(h, command, bytes = queuedBytes(
    h.gpu, command.vertices, (command.first + command.count) * TRIANGLE_STRIDE))
{
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const points = [];
    for (let index = 0; index < command.count; index++)
    {
        const at = (command.first + index) * TRIANGLE_STRIDE;
        points.push({
            x: view.getFloat32(at, true),
            y: view.getFloat32(at + 4, true),
            colour: view.getUint32(at + 16, true),
        });
    }
    return points;
}

/**
 * Fills the pixels whose centre is inside a triangle.
 *
 * The rule is the same half-space test on all three edges, taken in whichever
 * winding the triangle has, and strict -- so a centre exactly on an edge is
 * outside. Which way that boundary case falls is a rasteriser's own business;
 * the tests here only assert pixels no edge passes through.
 *
 * @param {any} surface
 * @param {{ x: number, y: number }[]} points
 * @param {{ r: number, g: number, b: number, a: number }} colour
 */
function fillTriangle(surface, points, colour){
    const [a, b, c] = points;
    /** @param {any} p @param {any} q @param {number} x @param {number} y */
    const edge = (p, q, x, y)=>((q.x - p.x) * (y - p.y)) - ((q.y - p.y) * (x - p.x));
    const winding = Math.sign(edge(a, b, c.x, c.y));
    for (let y = 0; y < surface.height; y++)
    {
        for (let x = 0; x < surface.width; x++)
        {
            const cx = x + 0.5;
            const cy = y + 0.5;
            const inside = [[a, b], [b, c], [c, a]].every(([p, q])=>
                Math.sign(edge(p, q, cx, cy)) === winding);
            if (inside)
            {
                blendPixel(surface, x, y, colour);
            }
        }
    }
}

/**
 * The software evaluation of the last frame the device replayed: the clear from
 * the pass, and every triangle from the vertices that reached the queue.
 *
 * @param {ReturnType<typeof harness>} h @param {number} width @param {number} height
 */
function rasterise(h, width, height){
    const surface = createReferenceSurface(width, height);
    for (const command of h.device.diagnostics().lastFrame)
    {
        if (command.kind === 'pass' && command.clearColor)
        {
            const c = command.clearColor;
            referenceClear(surface, {
                r: Math.round(c.r * 255), g: Math.round(c.g * 255), b: Math.round(c.b * 255),
            });
            continue;
        }
        if (command.kind !== 'draw')
        {
            continue;
        }
        assert.equal(command.state.fvf, FVF_TRIANGLE, 'the evaluator knows one format');
        assert.equal(command.count % 3, 0, 'and triangles only');
        const points = queuedTriangle(h, command);
        for (let first = 0; first < points.length; first += 3)
        {
            const colour = points[first].colour;
            assert.ok(points.slice(first, first + 3).every(point=>point.colour === colour),
                'one colour across the triangle: the evaluator interpolates nothing');
            fillTriangle(surface, points.slice(first, first + 3), {
                r: (colour >>> 16) & 0xff,
                g: (colour >>> 8) & 0xff,
                b: colour & 0xff,
                a: (colour >>> 24) & 0xff,
            });
        }
    }
    return surface;
}

test('byte-exact: a cleared frame is that colour in every pixel, blue byte first', async()=>{
    const h = harness();

    // Channels all different, because a channel swap is invisible in grey.
    assert.equal(h.device.Clear(0, null, D3DCLEAR.TARGET, argb(0x12, 0x34, 0x56), 1, 0), D3D_OK);
    await h.present();

    const surface = rasterise(h, 4, 4);
    // BGRX: the byte at the lowest address is blue. A D3DCOLOR is 0xaarrggbb
    // and a pixel is 0x00rrggbb, so the clear colour lands as 56 34 12.
    assert.deepEqual(pixelAt(surface, 0, 0), [0x56, 0x34, 0x12, 0xff]);
    assert.deepEqual(pixelAt(surface, 3, 3), [0x56, 0x34, 0x12, 0xff]);
    assert.equal(toBase64(surface),
        'VjQS/1Y0Ev9WNBL/VjQS/1Y0Ev9WNBL/VjQS/1Y0Ev9WNBL/VjQS/1Y0Ev9WNBL/VjQS/1Y0Ev9WNBL/VjQS/w==',
        'the whole image, every pixel of which the clear decides');
});

test('Clear with a count of zero clears nothing, and with no array clears the whole', ()=>{
    // Wine's d3d9 visual tests: Clear(0, rects) and Clear(1, NULL) both
    // succeed; the first leaves the target alone, the second clears all of it.
    const h = harness();
    const everything = [{ x1: 0, y1: 0, x2: 4, y2: 4 }];
    assert.equal(h.device.Clear(0, everything, D3DCLEAR.TARGET, argb(255, 0, 0), 0, 0), D3D_OK);
    assert.equal(h.device.diagnostics().clears, 0);
    assert.equal(h.device.Clear(1, null, D3DCLEAR.TARGET, argb(0, 255, 0), 0, 0), D3D_OK);
    assert.equal(h.device.diagnostics().clears, 1);
});

test('byte-exact: a triangle from a locked vertex buffer covers the pixels it names',
    async()=>{
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {{ buffer?: any }} */
        const created = {};
        assert.equal(device.CreateVertexBuffer(3 * TRIANGLE_STRIDE, D3DUSAGE.WRITEONLY,
            FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);

        // The program's own bytes, written through the address the lock reports.
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(created.buffer.Lock(0, 0, locked, 0), D3D_OK);
        const at = /** @type {number} */ (locked.pBits);
        assert.ok(h.isGuestMemory(at), 'a lock reports memory the guest can write through');
        // A right triangle whose third edge is x + 2y = 9: no pixel centre,
        // which is always at a half-integer, can satisfy that.
        const corners = [[1, 1], [7, 1], [1, 4]];
        corners.forEach(([x, y], index)=>
            h.write(at + index * TRIANGLE_STRIDE, vertex(x, y, argb(0, 0, 255))));
        assert.equal(created.buffer.Unlock(), D3D_OK);

        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(0x12, 0x34, 0x56), 1, 0), D3D_OK);
        assert.equal(device.SetStreamSource(0, created.buffer, 0, TRIANGLE_STRIDE), D3D_OK);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();

        const draws = h.device.diagnostics().lastFrame.filter(
            (/** @type {any} */ command)=>command.kind === 'draw');
        assert.equal(draws.length, 1);
        assert.deepEqual(queuedTriangle(h, draws[0]).map(point=>[point.x, point.y]), corners,
            'the vertices the program wrote through the lock are the ones the queue got');

        const surface = rasterise(h, 8, 8);
        assert.deepEqual(pixelAt(surface, 1, 1), [0xff, 0, 0, 0xff], 'the corner is covered');
        assert.deepEqual(pixelAt(surface, 5, 1), [0xff, 0, 0, 0xff], 'and the far end of the leg');
        assert.deepEqual(pixelAt(surface, 1, 3), [0xff, 0, 0, 0xff], 'and of the other');
        assert.deepEqual(pixelAt(surface, 6, 1), [0x56, 0x34, 0x12, 0xff],
            'past the sloped edge is the clear colour');
        assert.deepEqual(pixelAt(surface, 1, 4), [0x56, 0x34, 0x12, 0xff], 'and below it');
        assert.deepEqual(pixelAt(surface, 0, 1), [0x56, 0x34, 0x12, 0xff],
            'and left of the vertical edge');
    });

test('a dynamic buffer written after its unlock draws what was written', async()=>{
    // A dynamic buffer's memory stays the buffer's after the unlock, as a
    // driver's does: a program that locks its skinning buffer once a frame
    // and writes each model's vertices through that address afterwards draws
    // them, where the bytes of the unlock drew every model a frame behind.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ buffer?: any }} */
    const created = {};
    assert.equal(device.CreateVertexBuffer(3 * TRIANGLE_STRIDE,
        D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
    /** @type {{ pBits?: number }} */
    const locked = {};
    assert.equal(created.buffer.Lock(0, 0, locked, D3DLOCK.DISCARD), D3D_OK);
    const at = /** @type {number} */ (locked.pBits);
    /** @param {number[][]} corners */
    const put = corners=>corners.forEach(([x, y], index)=>
        h.write(at + index * TRIANGLE_STRIDE, vertex(x, y, argb(0, 0, 255))));
    put([[0, 0], [1, 0], [0, 1]]);
    assert.equal(created.buffer.Unlock(), D3D_OK);
    const written = [[1, 1], [7, 1], [1, 4]];
    put(written);

    assert.equal(device.SetStreamSource(0, created.buffer, 0, TRIANGLE_STRIDE), D3D_OK);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    const draws = h.device.diagnostics().lastFrame.filter(
        (/** @type {any} */ command)=>command.kind === 'draw');
    assert.equal(draws.length, 1);
    assert.deepEqual(queuedTriangle(h, draws[0]).map(point=>[point.x, point.y]), written,
        'the draw reads what the program wrote after the unlock');
    created.buffer.release();
});

test('every vertex a draw reads of streams bound at offsets into a dynamic buffer written after its'
    + ' unlock is where the binding reads it', async()=>{
    // Direct3D 9 reads a stream's vertex v at the stream's offset plus v times
    // its stride, v the base vertex plus the index. The device folds the whole
    // vertices of stream zero's offset into the first vertex and each binding
    // takes them back; what a draw uploads of a buffer written after its unlock
    // has to be counted the same way, since only the draw sends those bytes --
    // counted from a further stream's own offset it lay that many vertices
    // past what the GPU read. Positions in stream zero and colours in stream
    // one, out of one buffer at offsets of their own, drawn indexed and not:
    // each vertex the GPU reads through what the device bound is compared with
    // what the program wrote where Direct3D says the vertex is.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    const BYTES = 64 << 10;
    /** @type {{ declaration?: any }} */
    const made = {};
    assert.equal(device.CreateVertexDeclaration([
        { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT4, Method: 0,
            Usage: D3DDECLUSAGE.POSITIONT, UsageIndex: 0 },
        { Stream: 1, Offset: 0, Type: D3DDECLTYPE.D3DCOLOR, Method: 0,
            Usage: D3DDECLUSAGE.COLOR, UsageIndex: 0 },
    ], made), D3D_OK);
    assert.equal(device.SetVertexDeclaration(made.declaration), D3D_OK);
    /** @type {{ buffer?: any }} */
    const created = {};
    assert.equal(device.CreateVertexBuffer(BYTES, D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, 0,
        D3DPOOL.DEFAULT, created), D3D_OK);
    /** @type {{ buffer?: any }} */
    const indices = {};
    assert.equal(device.CreateIndexBuffer(64, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, indices),
        D3D_OK);
    assert.equal(device.SetIndices(indices.buffer), D3D_OK);
    let seed = 0x2545f491;
    /** @param {number} n */
    const below = n=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % n;
    };
    /** @type {string[]} */
    const wrong = [];
    let folded = 0;
    for (let round = 0; round < 48; round++)
    {
        const strides = [16 + 4 * below(5), 4 * (1 + below(3))];
        // Stream zero in the buffer's first half, stream one in its second.
        const offsets = [4 * below(4096), (32 << 10) + 4 * below(4096)];
        const indexed = below(2) === 0;
        const count = 3 * (1 + below(3));
        const base = below(40);
        const low = below(10);
        /** The vertices Direct3D reads, in its numbering: base vertex plus each index. */
        const order = indexed ? Array.from({ length: count }, ()=>low + below(count))
            : Array.from({ length: count }, (unused, k)=>k);
        folded += Math.min(...offsets.map((offset, stream)=>
            Math.floor(offset / strides[stream]))) > 0 ? 1 : 0;
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(created.buffer.Lock(0, 0, locked, D3DLOCK.DISCARD), D3D_OK);
        assert.equal(created.buffer.Unlock(), D3D_OK);
        const at = /** @type {number} */ (locked.pBits);
        /** Each vertex's bytes in each stream, as written after the unlock. @type {Map<string, Uint8Array>} */
        const wrote = new Map();
        for (const index of order)
        {
            const v = base + index;
            strides.forEach((stride, stream)=>{
                const bytes = Uint8Array.from({ length: stride },
                    (unused, k)=>(round * 31 + v * 7 + stream * 101 + k * 13 + 1) & 0xff);
                if (stream === 0)
                {
                    // A position the stage can take: x, y in the target, z, rhw.
                    const view = new DataView(bytes.buffer);
                    view.setFloat32(0, 1 + (v % 6), true);
                    view.setFloat32(4, 1 + (v % 5), true);
                    view.setFloat32(8, 0.5, true);
                    view.setFloat32(12, 1, true);
                }
                h.write(at + offsets[stream] + v * stride, bytes);
                wrote.set(`${stream}:${v}`, bytes);
            });
        }
        if (indexed)
        {
            /** @type {{ pBits?: number }} */
            const out = {};
            assert.equal(indices.buffer.Lock(0, 0, out, 0), D3D_OK);
            h.write(/** @type {number} */ (out.pBits),
                new Uint8Array(Uint16Array.from(order).buffer));
            assert.equal(indices.buffer.Unlock(), D3D_OK);
        }
        strides.forEach((stride, stream)=>assert.equal(
            device.SetStreamSource(stream, created.buffer, offsets[stream], stride), D3D_OK));
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(indexed
            ? device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, base, low, count, 0, count / 3)
            : device.DrawPrimitive(D3DPT.TRIANGLELIST, base, count / 3), D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();

        const draws = device.diagnostics().lastFrame.filter(
            (/** @type {any} */ command)=>command.kind === 'draw');
        assert.equal(draws.length, 1, `round ${round}: the draw was made`);
        const [draw] = draws;
        /** Where the GPU reads each stream: the buffer and offset bound for it. */
        const bound = [draw.vertices, draw.streams?.[0]];
        order.forEach((index, k)=>{
            // The vertex the GPU fetches, numbered as the device bound it.
            const fetched = indexed ? draw.baseVertex + index : draw.first + k;
            strides.forEach((stride, stream)=>{
                const from = bound[stream].offset + fetched * stride;
                const read = /** @type {Uint8Array} */ (bound[stream].gpu.bytes)
                    .subarray(from, from + stride);
                if (!read.every((byte, i)=>byte === wrote.get(`${stream}:${base + index}`)?.[i]))
                {
                    wrong.push(`round ${round}: stream ${stream} (offset ${offsets[stream]},`
                        + ` stride ${stride}) vertex ${base + index} of a`
                        + ` ${indexed ? 'indexed' : 'plain'} draw`);
                }
            });
        });
    }
    assert.deepEqual(wrong.slice(0, 4), []);
    assert.ok(folded > 24, `stream zero's offset folded into the first vertex (${folded} of 48)`);
    created.buffer.release();
    indices.buffer.release();
});

test('models written one after another into a dynamic buffer after its unlock draw each its own'
    + ' vertices, and the buffer goes to the queue once a frame', async()=>{
    // A skinning buffer: locked with DISCARD and unlocked once a frame, then
    // each model's vertices written through the pointer and drawn. A write to
    // the queue at every draw was a trip to the GPU for every model.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    const MODELS = 6;
    /** @type {{ buffer?: any }} */
    const created = {};
    assert.equal(device.CreateVertexBuffer(MODELS * 3 * TRIANGLE_STRIDE,
        D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
    assert.equal(device.SetStreamSource(0, created.buffer, 0, TRIANGLE_STRIDE), D3D_OK);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    for (let frame = 0; frame < 2; frame++)
    {
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(created.buffer.Lock(0, 0, locked, D3DLOCK.DISCARD), D3D_OK);
        assert.equal(created.buffer.Unlock(), D3D_OK);
        const at = /** @type {number} */ (locked.pBits);
        const before = h.gpu.of('writeBuffer').length;
        /** @type {number[][][]} */
        const models = [];
        assert.equal(device.BeginScene(), D3D_OK);
        for (let model = 0; model < MODELS; model++)
        {
            const corners = [[1 + model % 3, 1], [7, 1 + frame], [1, 4 + model % 2]];
            corners.forEach(([x, y], index)=>h.write(at + (model * 3 + index) * TRIANGLE_STRIDE,
                vertex(x, y, argb(0, 0, 255))));
            models.push(corners);
            assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, model * 3, 1), D3D_OK);
        }
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        const draws = h.device.diagnostics().lastFrame.filter(
            (/** @type {any} */ command)=>command.kind === 'draw');
        assert.equal(draws.length, MODELS);
        draws.forEach((/** @type {any} */ draw, /** @type {number} */ model)=>assert.deepEqual(
            queuedTriangle(h, draw).map(point=>[point.x, point.y]), models[model],
            `frame ${frame}: model ${model} reads what was written for it`));
        const buffer = draws[0].vertices.gpu;
        const writes = h.gpu.of('writeBuffer').slice(before)
            .filter((/** @type {any} */ call)=>call.buffer === buffer);
        assert.equal(writes.length, 1, `frame ${frame}: one write of the buffer, not one a model`);
    }
    created.buffer.release();
});

test('a draw in a run of the command ring reads what another thread wrote after the draw before'
    + ' it read the same range', async()=>{
    // The program's other threads run while a run of the ring is played: a
    // range one draw compared is compared again by the next.
    /** What another thread writes once the first draw has read the buffer. @type {(() => void) | null} */
    let between = null;
    const h = harness({ width: 8, height: 8, read: ()=>{
        const write = between;
        between = null;
        write?.();
    } });
    const { device } = h;
    /** @type {{ buffer?: any }} */
    const created = {};
    assert.equal(device.CreateVertexBuffer(2 * 3 * TRIANGLE_STRIDE,
        D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
    /** @type {{ pBits?: number }} */
    const locked = {};
    assert.equal(created.buffer.Lock(0, 0, locked, D3DLOCK.DISCARD), D3D_OK);
    assert.equal(created.buffer.Unlock(), D3D_OK);
    const at = /** @type {number} */ (locked.pBits);
    /** @param {number[][]} corners @param {number} first */
    const triangle = (corners, first)=>corners.forEach(([x, y], index)=>
        h.write(at + (first + index) * TRIANGLE_STRIDE, vertex(x, y, argb(0, 0, 255))));
    triangle([[1, 1], [7, 1], [1, 4]], 0);
    triangle([[1, 1], [2, 1], [1, 2]], 3);
    const moved = [[3, 3], [7, 3], [3, 7]];
    assert.equal(device.SetStreamSource(0, created.buffer, 0, TRIANGLE_STRIDE), D3D_OK);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    /** @param {number[]} args */
    const draw = args=>[commandSlot('DrawPrimitive'), (2 + args.length) * 4, ...args];
    // The first draw reads both triangles, the second the second only.
    const records = new Uint32Array([...draw([D3DPT.TRIANGLELIST, 0, 2]),
        ...draw([D3DPT.TRIANGLELIST, 3, 1])]);
    between = ()=>{
        between = ()=>triangle(moved, 3);
    };
    assert.equal(device.commands(new Uint8Array(records.buffer)), 2);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();
    const draws = h.device.diagnostics().lastFrame.filter(
        (/** @type {any} */ command)=>command.kind === 'draw');
    assert.equal(draws.length, 2);
    // Each from its own copy of the buffer, the second's carried from the first's on the GPU.
    const drawn = (/** @type {any} */ command)=>queuedTriangle(h, command,
        command.vertices.gpu.bytes.subarray(command.vertices.offset))
        .map(point=>[point.x, point.y]);
    assert.deepEqual(drawn(draws[1]), moved,
        'the second draw reads the triangle as written after the first draw read it');
    assert.deepEqual(drawn(draws[0]).slice(3), [[1, 1], [2, 1], [1, 2]],
        'and the first as it was');
    created.buffer.release();
});

test('the frame record says what was cleared, what was drawn and where, and what is shown',
    async()=>{
        // The datum that decides a black or a frozen picture without a
        // screenshot: a frame that only cleared, or drew only into a target
        // that is not the one presented, reads as such in the history.
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {{ buffer?: any }} */
        const created = {};
        assert.equal(device.CreateVertexBuffer(3 * TRIANGLE_STRIDE, D3DUSAGE.WRITEONLY,
            FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(created.buffer.Lock(0, 0, locked, 0), D3D_OK);
        const at = /** @type {number} */ (locked.pBits);
        [[1, 1], [7, 1], [1, 4]].forEach(([x, y], index)=>
            h.write(at + index * TRIANGLE_STRIDE, vertex(x, y, argb(0, 0, 255))));
        assert.equal(created.buffer.Unlock(), D3D_OK);
        assert.equal(device.SetStreamSource(0, created.buffer, 0, TRIANGLE_STRIDE), D3D_OK);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);

        // Frame 1: a clear of the back buffer and nothing drawn.
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(0x12, 0x34, 0x56), 1, 0), D3D_OK);
        await h.present();

        // Frame 2: one draw into an offscreen target, then one into the back buffer.
        /** @type {{ surface?: any }} */
        const target = {};
        assert.equal(device.CreateRenderTarget(4, 4, D3DFMT.A8R8G8B8, false, target), D3D_OK);
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
        assert.equal(device.SetRenderTarget(0, target.surface), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(1, 2, 3), 1, 0), D3D_OK);
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
        assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
        assert.equal(device.SetViewport({ X: 2, Y: 2, Width: 4, Height: 4, MinZ: 0, MaxZ: 1 }),
            D3D_OK);
        assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();

        const frames = h.device.diagnostics().recentFrames;
        assert.equal(frames.length, 2);
        const pick = (/** @type {any} */ frame)=>({
            draws: frame.draws, clears: frame.clears, clearColor: frame.clearColor,
            offscreenDraws: frame.offscreenDraws, offscreenTargets: frame.offscreenTargets,
            viewport: frame.viewport, target: frame.target,
        });
        assert.deepEqual(pick(frames[0]), {
            draws: 0, clears: 1, clearColor: '#ff123456', offscreenDraws: 0,
            offscreenTargets: 0, viewport: '0,0 8x8', target: '8x8',
        });
        assert.deepEqual(pick(frames[1]), {
            // The offscreen clear is counted but its colour is not the back buffer's.
            draws: 2, clears: 1, clearColor: '', offscreenDraws: 1, offscreenTargets: 1,
            viewport: '2,2 4x4', target: '8x8',
        });
        back.surface.release();
        target.surface.release();
    });

test('a frame says how many of its draws went into each target, and through how many viewports',
    async()=>{
        // A shadow map is one target drawn through a viewport a cascade: a
        // frame that draws four times as much after a small turn of the
        // camera says by this whether the draws went into the picture or
        // into such a pass, which a count of draws off the back buffer
        // cannot.
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {{ buffer?: any }} */
        const created = {};
        assert.equal(device.CreateVertexBuffer(3 * TRIANGLE_STRIDE, D3DUSAGE.WRITEONLY,
            FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(created.buffer.Lock(0, 0, locked, 0), D3D_OK);
        const at = /** @type {number} */ (locked.pBits);
        [[1, 1], [7, 1], [1, 4]].forEach(([x, y], index)=>
            h.write(at + index * TRIANGLE_STRIDE, vertex(x, y, argb(0, 0, 255))));
        assert.equal(created.buffer.Unlock(), D3D_OK);
        assert.equal(device.SetStreamSource(0, created.buffer, 0, TRIANGLE_STRIDE), D3D_OK);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        /** @type {{ texture?: any }} */
        const map = {};
        assert.equal(device.CreateTexture(4, 8, 1, D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8,
            D3DPOOL.DEFAULT, map), D3D_OK);
        /** @type {{ surface?: any }} */
        const level = {};
        assert.equal(map.texture.GetSurfaceLevel(0, level), D3D_OK);
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);

        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.SetRenderTarget(0, level.surface), D3D_OK);
        for (const y of [0, 4, 4])
        {
            assert.equal(device.SetViewport({ X: 0, Y: y, Width: 4, Height: 4, MinZ: 0,
                MaxZ: 1 }), D3D_OK);
            assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
        }
        assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
        assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        // A frame that drew nothing names no target.
        await h.present();

        const frames = h.device.diagnostics().recentFrames;
        assert.deepEqual(frames.map((/** @type {any} */ frame)=>frame.targets),
            ['4x8 x3 in 2 views, back 8x8 x1', '']);
        back.surface.release();
        level.surface.release();
        map.texture.release();
    });

test('a stream bound at an offset draws from there, not from the start of the buffer',
    async()=>{
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {{ buffer?: any }} */
        const created = {};
        assert.equal(device.CreateVertexBuffer(
            6 * TRIANGLE_STRIDE, 0, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(created.buffer.Lock(0, 0, locked, 0), D3D_OK);
        const at = /** @type {number} */ (locked.pBits);
        // Three vertices of one colour, then the three the draw must find.
        [[0, 0], [1, 0], [0, 1]].forEach(([x, y], index)=>
            h.write(at + index * TRIANGLE_STRIDE, vertex(x, y, argb(255, 0, 0))));
        const wanted = [[1, 1], [7, 1], [1, 4]];
        wanted.forEach(([x, y], index)=>
            h.write(at + (3 + index) * TRIANGLE_STRIDE, vertex(x, y, argb(0, 0, 255))));
        assert.equal(created.buffer.Unlock(), D3D_OK);

        assert.equal(device.SetStreamSource(
            0, created.buffer, 3 * TRIANGLE_STRIDE, TRIANGLE_STRIDE), D3D_OK);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();

        const draw = h.device.diagnostics().lastFrame.find(
            (/** @type {any} */ command)=>command.kind === 'draw');
        assert.deepEqual(queuedTriangle(h, draw).map(point=>[point.x, point.y]), wanted);
    });

test('a reset puts the viewport back over the whole target', ()=>{
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ viewport?: any }} */
    const out = {};

    assert.equal(device.SetViewport({ X: 2, Y: 2, Width: 4, Height: 4, MinZ: 0, MaxZ: 1 }), D3D_OK);
    assert.equal(device.GetViewport(out), D3D_OK);
    assert.deepEqual([out.viewport.X, out.viewport.Width], [2, 4]);

    assert.equal(device.Reset(), D3D_OK);
    assert.equal(device.GetViewport(out), D3D_OK);
    assert.deepEqual(
        [out.viewport.X, out.viewport.Y, out.viewport.Width, out.viewport.Height], [0, 0, 8, 8],
        'a viewport left over from before the reset would misplace every vertex');
});

test('a reset gives the previous back buffer and depth back to the GPU', async()=>{
    // A program that resets its device a few times a second leaves a
    // screen-sized target and depth behind each time; the collector does not
    // watch the GPU's memory, so the renderer has to give them back itself.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, argb(1, 2, 3), 1, 0),
        D3D_OK);
    await h.present();
    const made = h.gpu.of('createTexture')
        .filter((/** @type {any} */ call)=>['target', 'depth'].includes(call.descriptor.label));
    assert.equal(made.length, 2, 'the frame made the back buffer and its depth');
    assert.equal(h.gpu.count('destroyTexture'), 0);

    // A frame recorded against the old target before the reset -- a program
    // clears, then resets on a message it pumps -- still draws into it: the
    // old pair is destroyed after that frame is presented, not before.
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(4, 5, 6), 1, 0), D3D_OK);
    assert.equal(device.Reset(), D3D_OK);
    await device.idle();
    assert.equal(h.gpu.count('destroyTexture'), 0, 'the frame in hand still holds them');
    assert.equal(device.Present(), D3D_OK);
    await device.idle();
    assert.deepEqual(h.gpu.of('destroyTexture').map((/** @type {any} */ call)=>call.texture),
        made.map((/** @type {any} */ call)=>call.texture),
        'both of the old ones are destroyed once that frame is submitted, and nothing else');

    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, argb(1, 2, 3), 1, 0),
        D3D_OK);
    await h.present();
    assert.equal(h.gpu.of('createTexture')
        .filter((/** @type {any} */ call)=>['target', 'depth'].includes(call.descriptor.label))
        .length, 4, 'the new back buffer and depth are new textures');
});

test('a target smaller than the bound depth surface draws through a colour stand-in over that'
    + ' depth', async()=>{
    // Direct3D binds a depth surface at least as large as the target and
    // uses its corner (Wine's d3d9 depth_buffer_test); WebGPU attaches equal
    // sizes only. The pass draws into a colour surface of the depth's size,
    // over the depth the program bound, and the target gets its corner back.
    // A quarter-size glow target drawn with the screen's depth still bound
    // is the ordinary case.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ surface?: any }} */
    const small = {};
    assert.equal(device.CreateRenderTarget(4, 4, D3DFMT.A8R8G8B8, false, small), D3D_OK);
    /** @type {{ surface?: any }} */
    const back = {};
    assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);

    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, argb(1, 2, 3), 1, 0),
        D3D_OK);
    assert.equal(device.SetRenderTarget(0, small.surface), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, argb(4, 5, 6), 0, 0),
        D3D_OK);
    assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(7, 8, 9), 1, 0), D3D_OK);
    await h.present();

    const passes = h.gpu.of('beginRenderPass').map((/** @type {any} */ call)=>call.descriptor);
    const depthOf = (/** @type {any} */ pass)=>pass.depthStencilAttachment.view.texture;
    const colourOf = (/** @type {any} */ pass)=>pass.colorAttachments[0].view.texture;
    assert.equal(passes.length, 3);
    assert.deepEqual(passes.map(pass=>[colourOf(pass).descriptor.size.width,
        depthOf(pass).descriptor.size.width]), [[8, 8], [8, 8], [8, 8]]);
    assert.equal(colourOf(passes[1]).descriptor.label, 'colour-stand-in');
    assert.equal(depthOf(passes[1]), depthOf(passes[0]), 'the depth the program bound');
    // The small target's clear of depth takes only its corner: drawn, not a
    // load clear of the whole depth surface.
    assert.equal(passes[1].depthStencilAttachment.depthLoadOp, 'load');
    const smallTexture = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.descriptor.label === 'target' && call.descriptor.size.width === 4).texture;
    const copies = h.gpu.of('copyTextureToTexture');
    const into = copies.filter((/** @type {any} */ call)=>call.destination.texture
        === colourOf(passes[1]));
    const back4 = copies.filter((/** @type {any} */ call)=>call.destination.texture
        === smallTexture);
    assert.equal(into.length, 1, 'the target\'s pixels into the stand-in as the pass opens');
    assert.equal(into[0].source.texture, smallTexture);
    assert.equal(back4.length, 1, 'and back as it closes');
    assert.deepEqual([back4[0].size.width, back4[0].size.height], [4, 4]);

    // The stand-in is kept, not remade per pass.
    assert.equal(device.SetRenderTarget(0, small.surface), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(4, 5, 6), 1, 0), D3D_OK);
    await h.present();
    assert.equal(h.gpu.of('createTexture')
        .filter((/** @type {any} */ call)=>call.descriptor.label === 'colour-stand-in').length, 1);
    assert.deepEqual(h.gpu.errors, []);

    assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
    back.surface.release();
    small.surface.release();
});

test('a viewport past its target is taken, and draws keep its mapping', async()=>{
    // Wine's d3d9 test_viewport: (0, 0, 1280, 960) and (100, 100, 640, 480) on
    // a 640x480 target are D3D_OK, and the picture is the viewport's mapping
    // cut to the target. Direct3D 8 refuses the same viewports.
    const h = harness({ width: 8, height: 8 });
    const wide = { X: 4, Y: 2, Width: 8, Height: 16, MinZ: 0, MaxZ: 1 };
    assert.equal(h.device.SetViewport(wide), D3D_OK);
    /** @type {{ viewport?: any }} */
    const out = {};
    assert.equal(h.device.GetViewport(out), D3D_OK);
    assert.deepEqual(out.viewport, wide);
    assert.notEqual(
        h.device.SetViewport({ X: 0, Y: 0, Width: 0, Height: 8, MinZ: 0, MaxZ: 1 }), D3D_OK,
        'an empty one is still refused');

    assert.equal(h.device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(h.device.BeginScene(), D3D_OK);
    assert.equal(h.device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, Uint8Array.from([
        ...vertex(4, 2, argb(255, 0, 0)), ...vertex(12, 2, argb(255, 0, 0)),
        ...vertex(4, 18, argb(255, 0, 0)),
    ]), TRIANGLE_STRIDE), D3D_OK);
    assert.equal(h.device.EndScene(), D3D_OK);
    await h.present();
    const viewports = h.gpu.of('setViewport').map((/** @type {any} */ call)=>call.rect);
    assert.ok(viewports.some((/** @type {number[]} */ args)=>args[0] === 4 && args[1] === 2
        && args[2] === 8 && args[3] === 16), 'the viewport reaches the pass as it was set');
});

test('Clear clips just the rectangles named by the count to both limits', async()=>{
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    assert.equal(device.SetScissorRect({ left: 2, top: 1, right: 20, bottom: 5 }), D3D_OK);
    assert.equal(device.SetRenderState(D3DRS.SCISSORTESTENABLE, 1), D3D_OK);
    const areas = [{ x1: 0, y1: 2, x2: 12, y2: 6 }, { x1: 2, y1: 1, x2: 4, y2: 4 }];
    assert.equal(device.Clear(1, areas, D3DCLEAR.TARGET, 0, 1, 0), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0, 1, 0), D3D_OK);
    await h.present();
    const cuts = device.diagnostics().lastFrame
        .filter((/** @type {any} */ command)=>command.kind === 'scissor')
        .map((/** @type {any} */ command)=>command.rect);
    const whole = { x: 0, y: 0, width: 8, height: 8 };
    assert.deepEqual(cuts, [{ x: 2, y: 2, width: 6, height: 3 }, whole,
        { x: 2, y: 1, width: 6, height: 4 }, whole]);
});

test('a draw under the scissor test is cut to the scissor rectangle, and only then', async()=>{
    // D3DRS_SCISSORTESTENABLE with SetScissorRect "defines the rendering area
    // within the render target" (Microsoft's IDirect3DDevice9::SetScissorRect)
    // for draws, not only for Clear: each draw runs under the scissor cut to
    // the viewport, and with the test off under the viewport's own again.
    const h = harness({ width: 8, height: 8 });
    const triangle = Uint8Array.from([
        ...vertex(0, 0, argb(255, 0, 0)), ...vertex(8, 0, argb(255, 0, 0)),
        ...vertex(0, 8, argb(255, 0, 0)),
    ]);
    const draw = ()=>assert.equal(
        h.device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE), D3D_OK);
    assert.equal(h.device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(h.device.SetScissorRect({ left: 2, top: 1, right: 20, bottom: 5 }), D3D_OK);
    assert.equal(h.device.BeginScene(), D3D_OK);
    draw();
    assert.equal(h.device.SetRenderState(D3DRS.SCISSORTESTENABLE, 1), D3D_OK);
    draw();
    draw();
    assert.equal(h.device.SetRenderState(D3DRS.SCISSORTESTENABLE, 0), D3D_OK);
    draw();
    assert.equal(h.device.EndScene(), D3D_OK);
    await h.present();

    const commands = h.device.diagnostics().lastFrame
        .filter((/** @type {any} */ command)=>command.kind === 'draw' || command.kind === 'scissor')
        .map((/** @type {any} */ command)=>(command.kind === 'draw' ? 'draw'
            : `${command.rect.x},${command.rect.y},${command.rect.width},${command.rect.height}`));
    assert.deepEqual(commands, ['draw', '2,1,6,4', 'draw', 'draw', '0,0,8,8', 'draw'],
        'the scissor cut to the viewport, set once for two draws and put back after');
    const scissors = h.gpu.of('setScissorRect').map((/** @type {any} */ call)=>call.rect);
    assert.deepEqual(scissors.slice(-2), [[2, 1, 6, 4], [0, 0, 8, 8]]);
});

test('a stream whose offset is part of a vertex in is bound there, by both kinds of draw',
    async()=>{
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {{ buffer?: any }} */
        const created = {};
        assert.equal(device.CreateVertexBuffer(
            8 * TRIANGLE_STRIDE, 0, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(created.buffer.Lock(0, 0, locked, 0), D3D_OK);
        // Three whole vertices and eight bytes in, which no first vertex can say alone.
        const offset = 3 * TRIANGLE_STRIDE + 8;
        const wanted = [[1, 1], [7, 1], [1, 4], [2, 2]];
        wanted.forEach(([x, y], index)=>h.write(/** @type {number} */ (locked.pBits) + offset
            + index * TRIANGLE_STRIDE, vertex(x, y, argb(0, 0, 255))));
        assert.equal(created.buffer.Unlock(), D3D_OK);
        /** @type {{ buffer?: any }} */
        const indexBuffer = {};
        assert.equal(device.CreateIndexBuffer(6, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.DEFAULT,
            indexBuffer), D3D_OK);
        /** @type {{ pBits?: number }} */
        const indexLock = {};
        assert.equal(indexBuffer.buffer.Lock(0, 0, indexLock, 0), D3D_OK);
        h.write(/** @type {number} */ (indexLock.pBits), new Uint8Array([0, 0, 1, 0, 2, 0]));
        assert.equal(indexBuffer.buffer.Unlock(), D3D_OK);

        assert.equal(device.SetStreamSource(0, created.buffer, offset, TRIANGLE_STRIDE), D3D_OK);
        assert.equal(device.SetIndices(indexBuffer.buffer), D3D_OK);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 1, 1), D3D_OK);
        assert.equal(device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 1, 0, 3, 0, 1), D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();

        const draws = h.device.diagnostics().lastFrame.filter(
            (/** @type {any} */ command)=>command.kind === 'draw');
        assert.equal(draws[0].vertices.offset, 8, 'bound at what is left past whole vertices');
        assert.equal(draws[0].first, 3 + 1, 'the whole vertices are in the first vertex');
        assert.deepEqual(queuedTriangle(h, draws[0]).map(point=>[point.x, point.y]),
            wanted.slice(1));
        assert.equal(draws[1].vertices.offset, 8);
        assert.equal(draws[1].baseVertex, 3 + 1, 'and in the base vertex of an indexed draw');
        const bound = h.gpu.of('setVertexBuffer').map((/** @type {any} */ call)=>call.offset);
        assert.ok(bound.length > 0 && bound.every(at=>at === 8), 'the GPU is given that offset');
    });

test('an indexed point list from a stream at an offset reads its vertices from there', async()=>{
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ buffer?: any }} */
    const created = {};
    assert.equal(device.CreateVertexBuffer(
        8 * TRIANGLE_STRIDE, 0, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
    /** @type {{ pBits?: number }} */
    const locked = {};
    assert.equal(created.buffer.Lock(0, 0, locked, 0), D3D_OK);
    const offset = 2 * TRIANGLE_STRIDE + 4;
    const points = [[1, 1], [3, 3], [5, 5], [6, 2]];
    points.forEach(([x, y], index)=>h.write(/** @type {number} */ (locked.pBits) + offset
        + index * TRIANGLE_STRIDE, vertex(x, y, argb(0, 255, 0))));
    assert.equal(created.buffer.Unlock(), D3D_OK);
    /** @type {{ buffer?: any }} */
    const indexBuffer = {};
    assert.equal(device.CreateIndexBuffer(4, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.DEFAULT,
        indexBuffer), D3D_OK);
    /** @type {{ pBits?: number }} */
    const indexLock = {};
    assert.equal(indexBuffer.buffer.Lock(0, 0, indexLock, 0), D3D_OK);
    h.write(/** @type {number} */ (indexLock.pBits), new Uint8Array([2, 0, 0, 0]));
    assert.equal(indexBuffer.buffer.Unlock(), D3D_OK);

    assert.equal(device.SetStreamSource(0, created.buffer, offset, TRIANGLE_STRIDE), D3D_OK);
    assert.equal(device.SetIndices(indexBuffer.buffer), D3D_OK);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    // Base vertex one: indices 2 and 0 are the fourth and second vertex past the offset.
    assert.equal(device.DrawIndexedPrimitive(D3DPT.POINTLIST, 1, 0, 3, 0, 2), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    const draw = h.device.diagnostics().lastFrame.find(
        (/** @type {any} */ command)=>command.kind === 'draw');
    const bytes = queuedBytes(h.gpu, draw.vertices, 2 * TRIANGLE_STRIDE);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.deepEqual([0, 1].map(at=>[view.getFloat32(at * TRIANGLE_STRIDE, true),
        view.getFloat32(at * TRIANGLE_STRIDE + 4, true)]), [points[3], points[1]],
    'the offset counted once: its whole vertices are the base vertex\'s already');
});

test('a stream whose offset leaves part of a word past whole vertices is refused', ()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ buffer?: any }} */
    const created = {};
    assert.equal(device.CreateVertexBuffer(
        6 * TRIANGLE_STRIDE, 0, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
    assert.equal(device.SetStreamSource(0, created.buffer, TRIANGLE_STRIDE + 2, TRIANGLE_STRIDE),
        D3D_OK);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);

    assert.notEqual(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK,
        'WebGPU binds a vertex buffer only at a multiple of four bytes');
    assert.equal(device.SetStreamSource(0, created.buffer, TRIANGLE_STRIDE + 4, TRIANGLE_STRIDE),
        D3D_OK);
    assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
});

test('a device with no backend answers every drawing call and records nothing', async()=>{
    const d3d = createDirect3D9(deviceRooms());
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD,
        backBufferWidth: 8,
        backBufferHeight: 8,
        enableAutoDepthStencil: true,
    }, out), D3D_OK);
    const device = out.device;

    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(1, 2, 3), 1, 0), D3D_OK);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(
        D3DPT.TRIANGLELIST, 1,
        new Uint8Array(3 * TRIANGLE_STRIDE), TRIANGLE_STRIDE), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    assert.equal(device.Present(), D3D_OK);

    assert.equal(device.diagnostics(), null, 'there is no renderer to report on');
    await device.idle();
});

test('a draw needs a position in its format, and neither a bound stream nor a scene', ()=>{
    const h = harness();
    const { device } = h;
    /** @type {{ buffer?: any }} */
    const created = {};
    assert.equal(device.CreateVertexBuffer(
        3 * TRIANGLE_STRIDE, 0, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);

    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.SetStreamSource(0, created.buffer, 0, TRIANGLE_STRIDE), D3D_OK);
    // Wine's d3d9 draws check no scene, and Titan Quest draws its loading
    // screen between two Presents with none.
    assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK,
        'outside a scene, drawn');

    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.SetFVF(FVF.DIFFUSE), D3D_OK);
    assert.notEqual(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK,
        'a format with no position is not a format');

    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.SetStreamSource(0, null, 0, 0), D3D_OK);
    // Not checked by Direct3D either (Wine's test_null_stream): answered, and
    // nothing is drawn from no buffer.
    assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK,
        'nothing bound to read vertices from is not refused');
});

test('a lock reports guest memory, and a second lock of the same buffer nests', ()=>{
    const h = harness();
    /** @type {{ buffer?: any }} */
    const created = {};
    assert.equal(
        h.device.CreateVertexBuffer(256, 0, FVF_TRIANGLE, D3DPOOL.DEFAULT, created), D3D_OK);
    /** @type {{ pBits?: number }} */
    const first = {};
    /** @type {{ pBits?: number }} */
    const second = {};

    assert.equal(created.buffer.Lock(64, 0, first, 0), D3D_OK);
    assert.ok(h.isGuestMemory(/** @type {number} */ (first.pBits)));
    // Locks of a buffer are counted, as the runtime counts them: a program
    // filling a dynamic buffer a piece at a time locks the next piece before
    // it unlocks the last.
    assert.equal(created.buffer.Lock(0, 16, second, 0), D3D_OK);
    assert.equal(created.buffer.Unlock(), D3D_OK);
    assert.equal(created.buffer.Unlock(), D3D_OK);
    assert.equal(created.buffer.Unlock(), 0x8876086c, 'and an unlock past the locks owes nothing');
    assert.equal(created.buffer.Lock(0, 16, second, 0), D3D_OK);
    assert.equal(second.pBits, /** @type {number} */ (first.pBits) - 64,
        'the range a lock reports is measured from the buffer, not from the last lock');
});

/** A triangle's three vertices, packed, for a DrawPrimitiveUP. */
const triangleUP = ()=>{
    const bytes = new Uint8Array(3 * TRIANGLE_STRIDE);
    [[0, 0], [4, 0], [0, 4]].forEach(([x, y], index)=>
        bytes.set(vertex(x, y, argb(255, 0, 0)), index * TRIANGLE_STRIDE));
    return bytes;
};

test('draws that change no state are prepared once, and a value set again is no change', async()=>{
    // Recorded commands. The device publishes its state version, so a run of
    // draws of one state reuses the preparation, and a program setting the
    // value already there -- which programs do constantly -- does not end it.
    const h = harness();
    const { device } = h;
    const geometry = triangleUP();
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    for (let index = 0; index < 20; index++)
    {
        assert.equal(device.SetRenderState(D3DRS.ALPHAREF, 0), D3D_OK);
        assert.equal(device.SetTexture(0, null), D3D_OK);
        assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, geometry, TRIANGLE_STRIDE),
            D3D_OK);
    }
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();
    assert.deepEqual(device.diagnostics().prepared, { built: 1, reused: 19 });
});

test('a state block applied between two draws is a new preparation for the second', async()=>{
    // Recorded commands. Apply writes the device's state behind the setters'
    // backs, so it has to raise the version itself, or the second draw is
    // served the first one's preparation.
    const h = harness();
    const { device } = h;
    const geometry = triangleUP();
    assert.equal(device.BeginStateBlock(), D3D_OK);
    assert.equal(device.SetRenderState(D3DRS.ALPHAREF, 5), D3D_OK);
    /** @type {{ block?: any }} */
    const recorded = {};
    assert.equal(device.EndStateBlock(recorded), D3D_OK);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, geometry, TRIANGLE_STRIDE), D3D_OK);
    assert.equal(recorded.block.Apply(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, geometry, TRIANGLE_STRIDE), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();
    assert.equal(device.diagnostics().prepared.built, 2);
    const refs = device.diagnostics().lastFrame
        .filter((/** @type {any} */ command)=>command.kind === 'draw')
        .map((/** @type {any} */ command)=>Math.round(command.uniforms.floats[UNIFORM_AT.alphaRef] * 255));
    assert.deepEqual(refs, [0, 5]);
});

/**
 * A declaration of a colour before a pre-transformed position: legal, and no
 * vertex format spells it, since a format puts the position first.
 *
 * @param {any} device @param {number} [colourStream]
 */
function colourFirstDeclaration(device, colourStream = 0){
    /** @type {{ declaration?: any }} */
    const made = {};
    assert.equal(device.CreateVertexDeclaration([
        { Stream: colourStream, Offset: 0, Type: D3DDECLTYPE.D3DCOLOR, Method: 0,
            Usage: D3DDECLUSAGE.COLOR, UsageIndex: 0 },
        { Stream: 0, Offset: 4, Type: D3DDECLTYPE.FLOAT4, Method: 0,
            Usage: D3DDECLUSAGE.POSITIONT, UsageIndex: 0 },
    ], made), D3D_OK);
    assert.equal(device.SetVertexDeclaration(made.declaration), D3D_OK);
}

test('a fixed-function draw reads a declaration no format spells at its offsets', async()=>{
    // Direct3D's fixed-function pipeline reads any declaration of the members
    // it knows. The colour is at offset 0 and the position at 4 here, where a
    // format would put them the other way round; the pipeline has to read
    // them where the declaration says.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    colourFirstDeclaration(device);
    const bytes = new DataView(new ArrayBuffer(60));
    [[1, 1], [7, 1], [1, 4]].forEach(([x, y], index)=>{
        bytes.setUint32(index * 20, argb(0, 0, 255), true);
        bytes.setFloat32(index * 20 + 4, x, true);
        bytes.setFloat32(index * 20 + 8, y, true);
        bytes.setFloat32(index * 20 + 12, 0.5, true);
        bytes.setFloat32(index * 20 + 16, 1, true);
    });
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(bytes.buffer), 20),
        D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    const diagnostics = device.diagnostics();
    assert.equal(diagnostics.skipped.layout, 0);
    const layout = h.gpu.of('createRenderPipeline')
        .map((/** @type {any} */ call)=>call.descriptor.vertex.buffers[0])
        .find((/** @type {any} */ buffer)=>buffer && buffer.arrayStride === 20);
    assert.ok(layout, 'a pipeline over the declared stride');
    assert.deepEqual(layout.attributes.map((/** @type {any} */ attribute)=>
        [attribute.offset, attribute.format]), [[0, 'unorm8x4'], [4, 'float32x4']]);
});

test('a declaration the fixed-function stage cannot read is dropped, not raised', async()=>{
    // A colour packed in ten-bit fields (UDEC3): this stage reads no packed
    // colour. The draw must not throw into the program's thread; it is counted and
    // said once.
    const h = harness();
    const { device } = h;
    /** @type {{ declaration?: any }} */
    const made = {};
    assert.equal(device.CreateVertexDeclaration([
        { Stream: 0, Offset: 0, Type: D3DDECLTYPE.UDEC3, Method: 0,
            Usage: D3DDECLUSAGE.COLOR, UsageIndex: 0 },
        { Stream: 0, Offset: 4, Type: D3DDECLTYPE.FLOAT4, Method: 0,
            Usage: D3DDECLUSAGE.POSITIONT, UsageIndex: 0 },
    ], made), D3D_OK);
    assert.equal(device.SetVertexDeclaration(made.declaration), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(60), 20), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();
    assert.equal(device.diagnostics().skipped.layout, 1);
});

test('a fixed-function draw reads a member in another stream from that stream', async()=>{
    // Wine's d3d9 test_color_vertex: a declaration with its diffuse colour in
    // stream 1 draws through the fixed-function stage; with stream 1 bound the
    // colour is read from that buffer at its stride, and with nothing bound
    // there -- the Wine test's DrawPrimitiveUP -- it reads as zero, which is
    // what the test's lit colours come out as.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    colourFirstDeclaration(device, 1);
    const positions = new DataView(new ArrayBuffer(60));
    [[1, 1], [7, 1], [1, 4]].forEach(([x, y], index)=>{
        positions.setFloat32(index * 20 + 4, x, true);
        positions.setFloat32(index * 20 + 8, y, true);
        positions.setFloat32(index * 20 + 12, 0.5, true);
        positions.setFloat32(index * 20 + 16, 1, true);
    });
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1,
        new Uint8Array(positions.buffer), 20), D3D_OK);
    /** @type {{ buffer?: any }} */
    const colours = {};
    assert.equal(device.CreateVertexBuffer(12, 0, 0, D3DPOOL.MANAGED, colours), D3D_OK);
    assert.equal(device.SetStreamSource(1, colours.buffer, 0, 4), D3D_OK);
    /** @type {{ buffer?: any }} */
    const vertices = {};
    assert.equal(device.CreateVertexBuffer(60, 0, 0, D3DPOOL.MANAGED, vertices), D3D_OK);
    assert.equal(device.SetStreamSource(0, vertices.buffer, 0, 20), D3D_OK);
    assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    assert.equal(device.diagnostics().skipped.layout, 0);
    const pipelines = h.gpu.of('createRenderPipeline')
        .map((/** @type {any} */ call)=>call.descriptor.vertex.buffers)
        .filter((/** @type {any[]} */ buffers)=>buffers.length === 2);
    assert.deepEqual(pipelines.map((/** @type {any[]} */ buffers)=>buffers.map(buffer=>
        [buffer.arrayStride, buffer.attributes.map((/** @type {any} */ a)=>a.offset)])), [
        [[20, [4]], [0, [0]]],
        [[20, [4]], [4, [0]]],
    ], 'stream 1 as its own buffer: unbound at a stride of nothing, then at its own');
    const bound = h.gpu.of('setVertexBuffer')
        .filter((/** @type {any} */ call)=>call.slot === 1)
        .map((/** @type {any} */ call)=>call.buffer.descriptor.label);
    assert.equal(bound.length, 2);
    assert.match(bound[0], /zero/, 'nothing bound reads as zero');
    assert.doesNotMatch(bound[1], /zero/, 'and the bound buffer after');
    colours.buffer.release();
    vertices.buffer.release();
});

test('a stream zero deep in its buffer beside another at its start draws', async()=>{
    // Stream zero's offset is folded into the first vertex, which moves every
    // stream that steps with it; folded whole, a stream 1 bound at zero was
    // asked to start before its buffer and the draw was dropped.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    colourFirstDeclaration(device, 1);
    /** @type {{ buffer?: any }} */
    const colours = {};
    assert.equal(device.CreateVertexBuffer(12, 0, 0, D3DPOOL.MANAGED, colours), D3D_OK);
    assert.equal(device.SetStreamSource(1, colours.buffer, 0, 4), D3D_OK);
    /** @type {{ buffer?: any }} */
    const vertices = {};
    assert.equal(device.CreateVertexBuffer(120, 0, 0, D3DPOOL.MANAGED, vertices), D3D_OK);
    assert.equal(device.SetStreamSource(0, vertices.buffer, 60, 20), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    assert.equal(device.diagnostics().skipped.stream, 0, 'the draw is made');
    const draw = device.diagnostics().lastFrame.filter(
        (/** @type {any} */ command)=>command.kind === 'draw').at(-1);
    // Vertex v of the draw reads stream zero at 60 + 20 v and stream 1 at 4 v:
    // where each is bound, and the first vertex every stream steps from.
    const further = draw.streams.find((/** @type {any} */ one)=>one.slot === 1);
    assert.equal(draw.vertices.offset + draw.first * 20, 60, 'stream zero from its offset');
    assert.equal(further.offset + draw.first * 4, 0, 'stream 1 from its start');
    colours.buffer.release();
    vertices.buffer.release();
});

test('a NOOVERWRITE lock over what a queued draw reads from another stream renames it', async()=>{
    // A program that keeps vertices from frame to frame -- a skinning cache --
    // writes its next stretch under NOOVERWRITE, and a frame's draws read at
    // its submit, after every write it made: a lock over bytes a draw of the
    // frame reads from stream 1 must leave that draw its bytes, as one over
    // stream zero's does.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    colourFirstDeclaration(device, 1);
    /** @type {{ buffer?: any }} */
    const vertices = {};
    assert.equal(device.CreateVertexBuffer(60, 0, 0, D3DPOOL.MANAGED, vertices), D3D_OK);
    assert.equal(device.SetStreamSource(0, vertices.buffer, 0, 20), D3D_OK);
    /** @type {{ buffer?: any }} */
    const colours = {};
    assert.equal(device.CreateVertexBuffer(12, D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, 0,
        D3DPOOL.DEFAULT, colours), D3D_OK);
    assert.equal(device.SetStreamSource(1, colours.buffer, 0, 4), D3D_OK);
    /** @param {number} value */
    const fill = value=>{
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(colours.buffer.Lock(0, 12, locked, D3DLOCK.NOOVERWRITE), D3D_OK);
        h.write(/** @type {number} */ (locked.pBits), new Uint8Array(12).fill(value));
        assert.equal(colours.buffer.Unlock(), D3D_OK);
    };
    assert.equal(device.BeginScene(), D3D_OK);
    fill(0x11);
    assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
    fill(0x22);
    assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    const bound = h.gpu.of('setVertexBuffer')
        .filter((/** @type {any} */ call)=>call.slot === 1)
        .map((/** @type {any} */ call)=>call.buffer.descriptor.label);
    assert.equal(bound.length, 2);
    assert.notEqual(bound[0], bound[1], 'the first draw keeps the generation it read');
    colours.buffer.release();
    vertices.buffer.release();
});

/**
 * A draw of one textured triangle, the stage selecting the texture.
 *
 * @param {ReturnType<typeof harness>} h
 */
async function drawTextured(h){
    const { device } = h;
    assert.equal(device.SetTextureStageState(0, D3DTSS.COLOROP, D3DTOP.SELECTARG1), D3D_OK);
    assert.equal(device.SetTextureStageState(0, D3DTSS.COLORARG1, D3DTA.TEXTURE), D3D_OK);
    assert.equal(device.SetFVF(FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT)), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(84), 28), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();
}

/**
 * The passes that made a texture's levels, as the level each drew, the
 * level it read and the filter it read it through.
 *
 * @param {any} gpu @param {any} texture  The GPU texture.
 * @returns {any[][]}
 */
function mipPasses(gpu, texture){
    return gpu.of('beginRenderPass')
        .filter((/** @type {any} */ call)=>call.descriptor.label.startsWith('mips:')
            && call.descriptor.colorAttachments[0].view.texture === texture)
        .map((/** @type {any} */ call)=>{
            const binds = gpu.of('setBindGroup').filter(
                (/** @type {any} */ bound)=>bound.pass === call.pass);
            const source = binds[0].group.entries[0].resource;
            return [call.descriptor.colorAttachments[0].view.viewDescriptor.baseMipLevel,
                source.viewDescriptor.baseMipLevel, binds[0].group.entries[1].resource
                    .descriptor.magFilter];
        });
}

test('recorded: a texture that makes its own levels makes them before a draw samples them',
    async()=>{
        // Wine's d3d9 autogen_mipmap_test: the program writes the top level
        // alone, and a sample far enough away reads a level the device made
        // from it.
        const h = harness();
        const { device, gpu } = h;
        /** @type {{ texture?: any }} */
        const out = {};
        assert.equal(device.CreateTexture(8, 8, 0, D3DUSAGE.AUTOGENMIPMAP, D3DFMT.X8R8G8B8,
            D3DPOOL.MANAGED, out), D3D_OK);
        const texture = out.texture;
        assert.equal(texture.levels, 1, 'the program sees one level');
        const fill = (/** @type {number} */ value)=>{
            /** @type {{ pBits?: number }} */
            const locked = {};
            assert.equal(texture.LockRect(0, locked, null, 0), D3D_OK);
            h.write(/** @type {number} */ (locked.pBits), new Uint8Array(8 * 8 * 4).fill(value));
            assert.equal(texture.UnlockRect(0), D3D_OK);
        };
        fill(9);
        assert.equal(device.SetTexture(0, texture), D3D_OK);
        await drawTextured(h);

        const made = gpu.of('createTexture').find(
            (/** @type {any} */ call)=>call.descriptor.label === 'texture');
        assert.equal(made.descriptor.mipLevelCount, 4, 'the GPU holds the whole chain');
        const uploads = ()=>gpu.of('copyBufferToTexture').filter(
            (/** @type {any} */ call)=>call.destination.texture === made.texture).length;
        assert.equal(uploads(), 1, 'the top level alone goes up');
        assert.deepEqual(mipPasses(gpu, made.texture),
            [[1, 0, 'linear'], [2, 1, 'linear'], [3, 2, 'linear']],
            'each level from the one above');
        const order = gpu.calls.filter((/** @type {any} */ call)=>call.op === 'beginRenderPass'
            || call.op === 'draw').map((/** @type {any} */ call)=>(call.op === 'draw'
            ? 'draw' : call.descriptor.label.startsWith('mips:') ? 'mips' : 'pass'));
        assert.ok(order.lastIndexOf('mips') < order.lastIndexOf('draw'),
            'the levels are made before the draw that samples them');
        assert.equal(device.diagnostics().mipsGenerated, 1);

        await drawTextured(h);
        assert.equal(mipPasses(gpu, made.texture).length, 3, 'nothing changed, nothing made');

        // A new top level, or the program asking, makes them again; a point
        // filter makes them from one texel of each four.
        fill(12);
        await drawTextured(h);
        assert.equal(mipPasses(gpu, made.texture).length, 6);
        assert.equal(texture.SetAutoGenFilterType(D3DTEXF.POINT), D3D_OK);
        texture.GenerateMipSubLevels();
        await drawTextured(h);
        assert.deepEqual(mipPasses(gpu, made.texture).slice(6).map(each=>each[2]),
            ['nearest', 'nearest', 'nearest']);
    });

test('recorded: a render target that makes its own levels makes them from what was drawn',
    async()=>{
        const h = harness();
        const { device, gpu } = h;
        /** @type {{ texture?: any }} */
        const out = {};
        assert.equal(device.CreateTexture(4, 4, 0, D3DUSAGE.RENDERTARGET | D3DUSAGE.AUTOGENMIPMAP,
            D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT, out), D3D_OK);
        const texture = out.texture;
        /** @type {{ surface?: any }} */
        const level = {};
        assert.equal(texture.GetSurfaceLevel(0, level), D3D_OK);
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(device.GetRenderTarget(0, back), D3D_OK);
        const frame = async()=>{
            assert.equal(device.SetRenderTarget(0, level.surface), D3D_OK);
            assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0xff00ff00, 1, 0), D3D_OK);
            assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
            assert.equal(device.SetTexture(0, texture), D3D_OK);
            await drawTextured(h);
        };
        await frame();
        const made = gpu.of('createTexture').find((/** @type {any} */ call)=>
            call.descriptor.label === 'texture' && call.descriptor.mipLevelCount === 3);
        assert.ok(made, 'a chain of three behind a target the program sees one level of');
        assert.deepEqual(mipPasses(gpu, made.texture).map(each=>each.slice(0, 2)),
            [[1, 0], [2, 1]]);
        await frame();
        assert.equal(mipPasses(gpu, made.texture).length, 4, 'drawn into again, made again');
        level.surface.release();
        back.surface.release();
        assert.equal(device.SetTexture(0, null), D3D_OK);
        texture.release();
    });

test('a render-target texture starts out as the GPU makes it, and goes up only once written',
    async()=>{
        // What a target holds before it is drawn into is undefined, the
        // program cannot lock it, and the GPU's texture starts out as zeroes:
        // Crysis made four (2560x1600 down to 320x200) every frame of a view
        // toward the sea, and their 22 MB of zeroes went up each frame. A copy
        // into one still goes up.
        const h = harness();
        const { device, gpu } = h;
        /** @type {{ texture?: any }} */
        const out = {};
        assert.equal(device.CreateTexture(4, 4, 1, D3DUSAGE.RENDERTARGET, D3DFMT.X8R8G8B8,
            D3DPOOL.DEFAULT, out), D3D_OK);
        const texture = out.texture;
        /** @type {{ surface?: any }} */
        const level = {};
        assert.equal(texture.GetSurfaceLevel(0, level), D3D_OK);
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(device.GetRenderTarget(0, back), D3D_OK);
        assert.equal(device.SetRenderTarget(0, level.surface), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0xff00ff00, 1, 0), D3D_OK);
        assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
        assert.equal(device.SetTexture(0, texture), D3D_OK);
        await drawTextured(h);
        const made = gpu.of('createTexture').find(
            (/** @type {any} */ call)=>call.descriptor.label === 'texture');
        assert.ok(made, 'the target has its GPU texture');
        const uploads = ()=>[...gpu.of('copyBufferToTexture'), ...gpu.of('writeTexture')]
            .filter((/** @type {any} */ call)=>call.destination.texture === made.texture).length;
        assert.equal(uploads(), 0, 'drawn into and sampled, nothing went up');

        /** @type {{ texture?: any }} */
        const source = {};
        assert.equal(device.CreateTexture(4, 4, 1, 0, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM, source),
            D3D_OK);
        assert.equal(device.UpdateTexture(source.texture, texture), D3D_OK);
        await drawTextured(h);
        assert.equal(uploads(), 1, 'what a copy wrote goes up');
        level.surface.release();
        back.surface.release();
        assert.equal(device.SetTexture(0, null), D3D_OK);
        source.texture.release();
        texture.release();
    });

test('five updates before a draw go up each as it is made, straight to the queue, and the last is'
    + ' what is drawn', async()=>{
    const h = harness();
    const { device, gpu } = h;
    /** @type {{ texture?: any }} */
    const out = {};
    assert.equal(device.CreateTexture(8, 8, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.SYSTEMMEM, out),
        D3D_OK);
    const source = out.texture;
    assert.equal(device.CreateTexture(8, 8, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, out),
        D3D_OK);
    const { texture } = out;
    assert.equal(device.SetTexture(0, texture), D3D_OK);
    for (let turn = 1; turn <= 5; turn++)
    {
        /** @type {any} */
        const locked = {};
        assert.equal(source.LockRect(0, locked, null, 0), D3D_OK);
        h.write(locked.pBits, new Uint8Array(256).fill(turn));
        assert.equal(source.UnlockRect(0), D3D_OK);
        assert.equal(device.UpdateTexture(source, texture), D3D_OK);
        // None kept aside for the frame's end: no draw between them has read the texture.
        const writes = gpu.of('writeTexture').filter((/** @type {any} */ call)=>
            call.bytes.length === 256);
        assert.deepEqual([writes.length, writes.at(-1).bytes[0]], [turn, turn]);
    }
    await drawTextured(h);
    assert.deepEqual(device.diagnostics().failures, []);
});

test('recorded: an additional swap chain shown presents its own back buffer, and hidden keeps it',
    async()=>{
        const h = harness();
        const { device } = h;
        /** @type {{ swapChain?: any }} */
        const out = {};
        assert.equal(device.CreateAdditionalSwapChain({
            swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 8, backBufferHeight: 6,
            backBufferFormat: D3DFMT.X8R8G8B8, backBufferCount: 1, windowed: true,
        }, out), D3D_OK);
        const chain = out.swapChain;
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(chain.GetBackBuffer(0, 0, back), D3D_OK);
        const draw = ()=>{
            assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
            assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0xff00ff00, 1, 0), D3D_OK);
        };
        draw();
        assert.equal(chain.Present(true), D3D_OK);
        await device.idle();
        assert.equal(h.presented.length, 1);
        assert.deepEqual([h.presented[0].surface.width, h.presented[0].surface.height], [8, 6],
            'the chain\'s back buffer, not the device\'s');

        // Into a hidden window: drawn, submitted, not shown.
        draw();
        assert.equal(chain.Present(false), D3D_OK);
        await device.idle();
        assert.equal(h.presented.length, 1, 'nothing more reached the display');
        assert.ok(h.gpu.of('submit').length >= 2, 'the frame was drawn all the same');

        // The device's own chain likewise, into its window hidden and shown.
        assert.equal(device.Present(false), D3D_OK);
        await device.idle();
        assert.equal(h.presented.length, 1, 'a hidden device window shows nothing');
        assert.equal(device.Present(), D3D_OK);
        await device.idle();
        assert.equal(h.presented.length, 2);
        assert.notDeepEqual([h.presented[1].surface.width, h.presented[1].surface.height],
            [8, 6], 'the device\'s own back buffer, not the chain\'s');

        // A reset waits for the chain, a default-pool resource, to go.
        back.surface.release();
        assert.equal(device.Reset(), D3DERR_INVALIDCALL);
        assert.equal(chain.release(), 0);
        assert.equal(device.Reset(), D3D_OK);
    });

test('recorded: a GPU that says only that a sample passed is answered with what the draw reaches',
    async()=>{
        // WebGPU promises zero when no sample passed and something else when some did;
        // Dawn on D3D12 answers 1 whatever the number. A 1 stands for every pixel the
        // draw could reach -- its viewport, cut to the scissor -- so a program that
        // weighs the count against a threshold of a few pixels still sees what it
        // drew, and a 0 stays 0.
        const h = harness({ width: 8, height: 8, occlusionSamples: slot=>(slot === 2 ? 0 : 1) });
        const { device } = h;
        const queries = [0, 1, 2].map(()=>{
            /** @type {{ query?: any }} */
            const out = {};
            assert.equal(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, out), D3D_OK);
            return out.query;
        });
        const triangle = new Uint8Array(3 * TRIANGLE_STRIDE);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        /** @param {any} query */
        const counted = query=>{
            assert.equal(query.Issue(D3DISSUE.BEGIN), D3D_OK);
            assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle,
                TRIANGLE_STRIDE), D3D_OK);
            assert.equal(query.Issue(D3DISSUE.END), D3D_OK);
        };
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.SetViewport({ X: 1, Y: 1, Width: 6, Height: 5, MinZ: 0, MaxZ: 1 }),
            D3D_OK);
        counted(queries[0]);
        assert.equal(device.SetScissorRect({ left: 2, top: 2, right: 4, bottom: 5 }), D3D_OK);
        assert.equal(device.SetRenderState(D3DRS.SCISSORTESTENABLE, 1), D3D_OK);
        counted(queries[1]);
        counted(queries[2]);
        assert.equal(device.EndScene(), D3D_OK);
        const values = [];
        for (const query of queries)
        {
            /** @type {{ value?: number }} */
            const data = {};
            assert.equal(await query.GetData(data, 4, 1), D3D_OK);
            values.push(data.value);
        }
        assert.deepEqual(values, [30, 6, 0], 'the viewport, the scissor inside it, and nothing');
    });

test('recorded: an occlusion query counts the samples of the draws between its BEGIN and END',
    async()=>{
        // Wine's d3d9 test_occlusion_query: S_FALSE while the answer is on
        // its way, and a flush that waits for it. The recording GPU's query
        // at slot n of a frame counts 10 to the n + 1, so a count says which
        // draws it took in.
        const h = harness({ occlusionSamples: slot=>10 ** (slot + 1) });
        const { device, gpu } = h;
        /** @type {{ query?: any }} */
        const out = {};
        assert.equal(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, out), D3D_OK);
        const query = out.query;
        const triangle = new Uint8Array(3 * TRIANGLE_STRIDE);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        const draw = ()=>assert.equal(
            device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE), D3D_OK);

        assert.equal(device.BeginScene(), D3D_OK);
        draw();
        assert.equal(query.Issue(D3DISSUE.BEGIN), D3D_OK);
        draw();
        draw();
        assert.equal(query.Issue(D3DISSUE.END), D3D_OK);
        draw();
        assert.equal(device.EndScene(), D3D_OK);
        /** @type {{ value?: number }} */
        const data = {};
        assert.equal(query.GetData(data, 4, 0), 1, 'S_FALSE: nothing has gone to the GPU yet');
        const flushed = query.GetData(data, 4, 1);
        assert.ok(flushed instanceof Promise, 'a flush has the caller wait');
        assert.equal(await flushed, D3D_OK);
        assert.equal(data.value, 110, 'the two draws inside, not the two outside');
        assert.equal(gpu.of('createQuerySet')[0].descriptor.type, 'occlusion');
        assert.equal(query.GetData(data, 4, 0), D3D_OK, 'and it stays answered');
        assert.equal(data.value, 110);

        // Across a change of target and across a present, one count.
        /** @type {{ surface?: any }} */
        const other = {};
        assert.equal(device.CreateRenderTarget(4, 4, D3DFMT.X8R8G8B8, false, other), D3D_OK);
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(device.GetRenderTarget(0, back), D3D_OK);
        assert.equal(query.Issue(D3DISSUE.BEGIN), D3D_OK);
        assert.equal(device.BeginScene(), D3D_OK);
        draw();
        assert.equal(device.SetRenderTarget(0, other.surface), D3D_OK);
        draw();
        assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        assert.equal(query.GetData(data, 4, 0), 1, 'still open');
        assert.equal(device.BeginScene(), D3D_OK);
        draw();
        assert.equal(query.Issue(D3DISSUE.END), D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        assert.equal(await query.GetData(data, 4, 1), D3D_OK);
        assert.equal(data.value, 120,
            'three draws, in two passes of one frame and one of the next');
        const begun = gpu.of('beginOcclusionQuery').map((/** @type {any} */ call)=>call.index);
        assert.deepEqual(begun, [0, 1, 0, 1, 0], 'a query a draw, from the first slot each frame');
        assert.equal(gpu.count('endOcclusionQuery'), 5);

        other.surface.release();
        back.surface.release();
        assert.equal(query.release(), 0);
    });

/** The fake device maps a buffer a task later, and the counts are told some promises after. */
const countsBack = async()=>{
    for (let task = 0; task < 4; task++)
    {
        await new Promise(done=>setImmediate(done));
    }
};

test('recorded: queries begun, ended and begun again in any order each answer their own draws',
    async()=>{
        // A count that is told is written over by a later one: by none that is still asked for.
        const h = harness({ occlusionSamples: slot=>2 ** (slot + 1) });
        const { device } = h;
        const triangle = new Uint8Array(3 * TRIANGLE_STRIDE);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        let seed = 7;
        const below = (/** @type {number} */ most)=>{
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return Math.floor(seed / 2 ** 32 * most);
        };
        const queries = Array.from({ length: 5 }, ()=>{
            /** @type {{ query?: any }} */
            const out = {};
            assert.equal(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, out), D3D_OK);
            return { query: out.query, open: /** @type {{ sum: number } | null} */ (null),
                last: /** @type {{ sum: number } | null} */ (null) };
        });
        /** What the renderer counts in: the last one begun. @type {{ sum: number } | null} */
        let counting = null;
        let told = 0;
        const answers = ()=>queries.forEach(({ query, open, last }, index)=>{
            if (last && !open)
            {
                /** @type {{ value?: number }} */
                const data = {};
                assert.equal(query.GetData(data, 4, 0), D3D_OK);
                assert.equal(data.value, last.sum, `query ${index}`);
                told++;
            }
        });
        for (let frame = 0; frame < 120; frame++)
        {
            assert.equal(device.BeginScene(), D3D_OK);
            let slot = 0;
            for (let step = below(24); step > 0; step--)
            {
                const one = queries[below(queries.length)];
                const what = below(3);
                if (what === 0)
                {
                    assert.equal(one.query.Issue(D3DISSUE.BEGIN), D3D_OK);
                    counting = one.open = { sum: 0 };
                }
                else if (what === 1)
                {
                    assert.equal(one.query.Issue(D3DISSUE.END), D3D_OK);
                    counting = counting === one.open ? null : counting;
                    one.last = one.open ?? { sum: 0 };
                    one.open = null;
                }
                else
                {
                    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle,
                        TRIANGLE_STRIDE), D3D_OK);
                    counting && (counting.sum += 2 ** ++slot);
                }
            }
            assert.equal(device.EndScene(), D3D_OK);
            assert.equal(device.Present(), D3D_OK);
            if (below(3) === 0)
            {
                await device.idle();
                await countsBack();
                answers();
            }
        }
        assert.ok(told > 50, `${told} answers`);
        const { occlusionTrace } = device.diagnostics();
        assert.equal(occlusionTrace.length, 64, 'the last ones\' times are kept');
        assert.ok(occlusionTrace.every((/** @type {number[]} */ [ended, replayed, back])=>
            ended > 0 && ended <= replayed && replayed <= back));
        assert.deepEqual(occlusionTrace, occlusionTrace.toSorted(
            (/** @type {number[]} */ a, /** @type {number[]} */ b)=>a[2] - b[2]));
        queries.forEach(({ query })=>query.release());
    });

test('textures and targets are read off the GPU by the names a dump gives them',
    async()=>{
        /** @type {Map<string, any>} */
        const shots = new Map();
        /** @type {any} */
        const liveDump = { dumpFrames: 1,
            snapped: (/** @type {string} */ id, /** @type {any} */ shot)=>void shots.set(id, shot),
            written: (/** @type {string[]} */ lines)=>
                void (liveDump.lines = lines) };
        const h = harness({ width: 8, height: 8, services: { liveDump } });
        const { device } = h;
        /** @type {{ texture?: any, surface?: any }} */
        const made = {};
        assert.equal(device.CreateTexture(8, 8, 1, D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8,
            D3DPOOL.DEFAULT, made), D3D_OK);
        made.texture.GetSurfaceLevel(0, made);
        const frame = async()=>{
            device.SetTexture(0, made.texture);
            await drawTextured(h);
            await device.idle();
        };
        await frame();
        const said = liveDump.lines.join();
        const target = /target=(s\d+)/.exec(said)?.[1] ?? '';
        const sampled = /#0:(t\d+):/.exec(said)?.[1] ?? '';
        for (const id of [target, sampled])
        {
            liveDump.snapshot = id;
            await frame();
            const { width, height, format, data } = shots.get(id);
            assert.deepEqual([width, height, format, data.length], [8, 8, 'bgra8unorm', 256], id);
        }
        liveDump.snapshot = 't99';
        await frame();
        assert.match(shots.get('t99').info, /no texture or target/);
        // What a read-back failed on is said where it was asked for.
        const { createBuffer } = h.gpu.device;
        h.gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
            if (descriptor.label === 'snapshot')
            {
                throw new Error('no room for it');
            }
            return createBuffer(descriptor);
        };
        shots.clear();
        liveDump.snapshot = `${sampled},${target}`;
        await frame();
        assert.match(shots.get(sampled).info, /no room for it/);
    });

test('a frame shown again tells no count: its query may count another by then', async()=>{
    /** @type {any} */
    const liveDump = { dumpFrames: 0 };
    /** @type {number[][]} */
    const stored = [];
    const h = harness({ occlusionSamples: ()=>7, services: { liveDump,
        storeCount: (/** @type {number[]} */ ...count)=>stored.push(count) } });
    const { device } = h;
    /** @type {{ query?: any }} */
    const out = {};
    assert.equal(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, out), D3D_OK);
    const { query } = out;
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(query.Issue(D3DISSUE.BEGIN), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1,
        new Uint8Array(3 * TRIANGLE_STRIDE), TRIANGLE_STRIDE), D3D_OK);
    query.countInto(0x1000, 2);
    assert.equal(query.Issue(D3DISSUE.END), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();
    await countsBack();
    assert.deepEqual(stored, [[0x1000, 2, 7]]);
    assert.equal(liveDump.replayLast(), true);
    await device.idle();
    await countsBack();
    assert.deepEqual(stored, [[0x1000, 2, 7]]);
    query.release();
});

test('a query begun and ended in every frame makes nothing', async()=>{
    const { device } = harness({ occlusionSamples: ()=>1 });
    /** @type {{ query?: any }} */
    const out = {};
    assert.equal(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, out), D3D_OK);
    const frame = async(/** @type {number} */ times)=>{
        for (let time = 0; time < times; time++)
        {
            out.query.Issue(D3DISSUE.BEGIN);
            out.query.countInto(0x1000, time);
            out.query.Issue(D3DISSUE.END);
        }
        device.Present();
        await device.idle();
    };
    const made = await bytesPerAwait(()=>frame(100), { calls: 1500, empty: ()=>frame(1) });
    assert.ok(made < 99 * 8, `${made} bytes by 99 queries`);
    out.query.release();
});

test('StretchRect scales one target over another on the GPU, filtered as asked', async()=>{
    // A program that draws its interface into a small target and stretches it over the
    // back buffer: the stretch is drawn, its viewport the destination's rectangle.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ surface?: any }} */
    const small = {};
    assert.equal(device.CreateRenderTarget(4, 4, D3DFMT.A8R8G8B8, false, small), D3D_OK);
    /** @type {{ surface?: any }} */
    const back = {};
    assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
    assert.equal(device.SetRenderTarget(0, small.surface), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(4, 5, 6), 1, 0), D3D_OK);
    assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
    assert.equal(device.StretchRect(small.surface, null, back.surface,
        { left: 0, top: 0, right: 8, bottom: 6 }, D3DTEXF.LINEAR), D3D_OK);
    await h.present();
    const stretch = h.device.diagnostics().lastFrame
        .find((/** @type {any} */ command)=>command.kind === 'stretch');
    assert.ok(stretch, 'a stretch was recorded');
    assert.deepEqual([stretch.destRect, stretch.linear],
        [{ left: 0, top: 0, right: 8, bottom: 6 }, true]);
    const viewports = h.gpu.of('setViewport').map((/** @type {any} */ call)=>call.rect ?? call);
    assert.ok(viewports.some((/** @type {any} */ v)=>JSON.stringify(v).includes('8')
        && JSON.stringify(v).includes('6')), JSON.stringify(viewports));
});

test('StretchRect copies between two levels of one texture, and a surface onto itself, on the GPU',
    async()=>{
        // Both were answered as copied and brought from the target's guest bytes, which hold
        // nothing of what was drawn.
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {any} */
        const out = {};
        assert.equal(device.CreateTexture(8, 8, 2, D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8,
            D3DPOOL.DEFAULT, out), D3D_OK);
        const { texture } = out;
        const levels = [0, 1].map(level=>{
            assert.equal(texture.GetSurfaceLevel(level, out), D3D_OK);
            return out.surface;
        });
        assert.equal(device.SetRenderTarget(0, levels[0]), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(4, 5, 6), 1, 0), D3D_OK);
        const [first, aside] = [{ left: 0, top: 0, right: 4, bottom: 4 },
            { left: 1, top: 2, right: 5, bottom: 6 }];
        assert.equal(device.StretchRect(levels[0], first, levels[1], null, D3DTEXF.NONE), D3D_OK);
        assert.equal(device.StretchRect(levels[0], first, levels[0], aside, D3DTEXF.NONE), D3D_OK);
        await h.present();
        const copies = h.gpu.of('copyTextureToTexture');
        const end = (/** @type {any} */ { texture: of, mipLevel, origin })=>
            [of, mipLevel ?? 0, origin.x ?? origin[0], origin.y ?? origin[1]];
        assert.equal(copies.length, 3);
        const [down, out1, back] = copies.map((/** @type {any} */ { source, destination })=>
            [...end(source), ...end(destination)]);
        const own = down[0];
        assert.deepEqual(down, [own, 0, 0, 0, own, 1, 0, 0]);
        assert.notEqual(out1[4], own, 'by way of another texture');
        assert.deepEqual(out1, [own, 0, 0, 0, out1[4], 0, 0, 0]);
        assert.deepEqual(back, [out1[4], 0, 0, 0, own, 0, 1, 2]);
    });

test('an update of a part of a render target sends that part, and leaves what is drawn around it',
    async()=>{
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {any} */
        const out = {};
        assert.equal(device.CreateRenderTarget(8, 8, D3DFMT.A8R8G8B8, false, out), D3D_OK);
        const target = out.surface;
        assert.equal(device.CreateOffscreenPlainSurface(2, 3, D3DFMT.A8R8G8B8,
            D3DPOOL.SYSTEMMEM, out), D3D_OK);
        const update = out.surface;
        assert.equal(device.SetRenderTarget(0, target), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, argb(4, 5, 6), 1, 0), D3D_OK);
        assert.equal(device.UpdateSurface(update, null, target, { x: 3, y: 4 }), D3D_OK);
        await h.present();
        const sent = h.gpu.of('copyBufferToTexture').map((/** @type {any} */ { destination, size })=>
            [destination.origin.x ?? destination.origin[0],
                destination.origin.y ?? destination.origin[1],
                size.width ?? size[0], size.height ?? size[1]]);
        assert.deepEqual(sent, [[3, 4, 2, 3]]);
    });

test('a present moves the back buffers\' contents one place down', async()=>{
    // Wine's d3d9 test_flip: three back buffers, each surface the object it
    // was, the first holding what the second held after a present and the
    // last what was presented.
    const gpu = createFakeDevice({});
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    let next = RAM_BASE;
    const d3d = createDirect3D9({ ...deviceRooms(), backend,
        guest: portOver(new Uint8Array(4 << 20), {}, 4, RAM_BASE),
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        allocate: bytes=>{
            const address = next;
            next += bytes + 0x100;
            return address;
        },
    });
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 3,
        backBufferWidth: 4, backBufferHeight: 4, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    const device = out.device;
    const buffers = [0, 1, 2].map(index=>{
        /** @type {{ surface?: any }} */
        const held = {};
        assert.equal(device.GetBackBuffer(0, index, 0, held), D3D_OK);
        return held.surface;
    });
    /** The GPU texture each back buffer is drawn into, by clearing it. */
    const behind = async()=>{
        const seen = [];
        for (const surface of buffers)
        {
            assert.equal(device.SetRenderTarget(0, surface), D3D_OK);
            assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0, 1, 0), D3D_OK);
        }
        assert.equal(device.SetRenderTarget(0, buffers[0]), D3D_OK);
        const before = gpu.of('beginRenderPass').length;
        assert.equal(device.Present(), D3D_OK);
        await device.idle();
        for (const call of gpu.of('beginRenderPass').slice(before))
        {
            seen.push(call.descriptor.colorAttachments[0].view.texture);
        }
        return seen;
    };
    const first = await behind();
    const second = await behind();
    assert.equal(first.length, 3);
    assert.deepEqual(second, [first[1], first[2], first[0]]);
    buffers.forEach(surface=>surface.release());
});

test('StretchRect copies a depth surface whole into another on the GPU, and refuses a part',
    async()=>{
        // Wine's d3d9 depth_blit_test: whole into whole of one size, filtered
        // or not; a part, a flip or another size refused.
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {{ surface?: any }} */
        const into = {};
        assert.equal(device.GetDepthStencilSurface(into), D3D_OK);
        /** @type {{ surface?: any }} */
        const from = {};
        assert.equal(device.CreateDepthStencilSurface(8, 8, D3DFMT.D24S8, from), D3D_OK);
        /** @type {{ surface?: any }} */
        const small = {};
        assert.equal(device.CreateDepthStencilSurface(4, 4, D3DFMT.D24S8, small), D3D_OK);
        // The device's depth made first, on the GPU.
        assert.equal(device.Clear(0, null, D3DCLEAR.ZBUFFER, 0, 1, 0), D3D_OK);
        const half = { left: 0, top: 0, right: 4, bottom: 4 };
        assert.equal(device.StretchRect(from.surface, half, into.surface, half, D3DTEXF.POINT),
            D3DERR_INVALIDCALL, 'a part');
        assert.equal(device.StretchRect(from.surface, null, into.surface,
            { left: 0, top: 8, right: 8, bottom: 0 }, D3DTEXF.POINT), D3DERR_INVALIDCALL, 'a flip');
        assert.equal(device.StretchRect(small.surface, null, into.surface, null, D3DTEXF.POINT),
            D3DERR_INVALIDCALL, 'another size');
        assert.equal(device.StretchRect(from.surface, null, into.surface, null, D3DTEXF.LINEAR),
            D3D_OK);
        await h.present();
        const [deviceDepth, madeDepth] = h.gpu.of('createTexture')
            .filter((/** @type {any} */ call)=>call.descriptor.label === 'depth')
            .map((/** @type {any} */ call)=>call.texture);
        // Whole, both aspects: what WebGPU copies of a depth and stencil texture.
        const copies = h.gpu.of('copyTextureToTexture');
        assert.equal(copies.length, 1);
        assert.equal(copies[0].source.texture, madeDepth);
        assert.equal(copies[0].destination.texture, deviceDepth);
        assert.equal(copies[0].source.aspect ?? 'all', 'all');
        assert.deepEqual([copies[0].size.width, copies[0].size.height], [8, 8]);
        assert.deepEqual(h.gpu.errors, []);
        from.surface.release();
        small.surface.release();
        into.surface.release();
    });

test('a managed texture takes up only the rectangle AddDirtyRect names, and all of it again'
    + ' after EvictManagedResources', async()=>{
    // Wine's d3d9 add_dirty_rect_test: writes under D3DLOCK_NO_DIRTY_UPDATE
    // reach the GPU through the rectangle the program adds, or an eviction.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ texture?: any }} */
    const made = {};
    assert.equal(device.CreateTexture(8, 8, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made),
        D3D_OK);
    const triangle = Uint8Array.from([
        ...vertex(0, 0, argb(255, 0, 0)), ...vertex(8, 0, argb(255, 0, 0)),
        ...vertex(0, 8, argb(255, 0, 0)),
    ]);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.SetTexture(0, made.texture), D3D_OK);
    const drawn = async()=>{
        const before = h.gpu.of('writeTexture').length;
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE),
            D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        return h.gpu.of('writeTexture').slice(before).map((/** @type {any} */ call)=>[
            call.destination.origin?.x ?? 0, call.destination.origin?.y ?? 0,
            call.size.width ?? call.size[0], call.size.height ?? call.size[1]]);
    };
    assert.deepEqual(await drawn(), [[0, 0, 8, 8]], 'the first use takes it all up');
    /** @type {{ pBits?: number }} */
    const locked = {};
    assert.equal(made.texture.LockRect(0, locked, null, D3DLOCK_NO_DIRTY_UPDATE), D3D_OK);
    assert.equal(made.texture.UnlockRect(0), D3D_OK);
    assert.deepEqual(await drawn(), [], 'no dirty update');
    assert.equal(made.texture.AddDirtyRect({ left: 2, top: 2, right: 4, bottom: 5 }), D3D_OK);
    assert.deepEqual(await drawn(), [[2, 2, 2, 3]], 'the rectangle alone');
    assert.equal(made.texture.LockRect(0, locked, null, D3DLOCK_NO_DIRTY_UPDATE), D3D_OK);
    assert.equal(made.texture.UnlockRect(0), D3D_OK);
    assert.equal(device.EvictManagedResources(), D3D_OK);
    assert.deepEqual(await drawn(), [[0, 0, 8, 8]], 'evicted: all of it again');
    assert.equal(device.SetTexture(0, null), D3D_OK);
    made.texture.release();
});

test('a lock of a rectangle takes up it alone, through the texture or its level', async()=>{
    // Wine's d3d9 add_dirty_rect_test: LockRect with a rectangle adds it to the
    // dirty region as AddDirtyRect would; with none, the whole level.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ texture?: any }} */
    const made = {};
    assert.equal(device.CreateTexture(8, 8, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made),
        D3D_OK);
    const triangle = Uint8Array.from([
        ...vertex(0, 0, argb(255, 0, 0)), ...vertex(8, 0, argb(255, 0, 0)),
        ...vertex(0, 8, argb(255, 0, 0)),
    ]);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.SetTexture(0, made.texture), D3D_OK);
    const drawn = async()=>{
        const before = h.gpu.of('writeTexture').length;
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE),
            D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        return h.gpu.of('writeTexture').slice(before).map((/** @type {any} */ call)=>[
            call.destination.origin?.x ?? 0, call.destination.origin?.y ?? 0,
            call.size.width ?? call.size[0], call.size.height ?? call.size[1]]);
    };
    assert.deepEqual(await drawn(), [[0, 0, 8, 8]], 'the first use takes it all up');
    /** @type {{ pBits?: number }} */
    const locked = {};
    assert.equal(made.texture.LockRect(0, locked, { left: 1, top: 2, right: 5, bottom: 4 }, 0),
        D3D_OK);
    assert.equal(made.texture.UnlockRect(0), D3D_OK);
    assert.deepEqual(await drawn(), [[1, 2, 4, 2]], 'the texture lock: its rectangle alone');
    /** @type {{ surface?: any }} */
    const level = {};
    assert.equal(made.texture.GetSurfaceLevel(0, level), D3D_OK);
    assert.equal(level.surface.LockRect(locked, { left: 6, top: 6, right: 8, bottom: 8 }, 0),
        D3D_OK);
    assert.equal(level.surface.UnlockRect(), D3D_OK);
    assert.deepEqual(await drawn(), [[6, 6, 2, 2]], 'the level lock: its rectangle alone');
    assert.equal(made.texture.LockRect(0, locked, null, 0), D3D_OK);
    assert.equal(made.texture.UnlockRect(0), D3D_OK);
    assert.deepEqual(await drawn(), [[0, 0, 8, 8]], 'no rectangle: the whole level');
    level.surface.release();
    assert.equal(device.SetTexture(0, null), D3D_OK);
    made.texture.release();
});

test('a clear under SRGBWRITEENABLE writes its colour encoded, as a draw does', async()=>{
    // Wine's d3d9 clear_test: 0x7f7f7f7f clears as 0xbbbbbb.
    const h = harness();
    const { device } = h;
    assert.equal(device.SetRenderState(D3DRS.SRGBWRITEENABLE, 1), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0x7f7f7f7f, 1, 0), D3D_OK);
    await h.present();
    const pass = h.gpu.of('beginRenderPass')[0].descriptor;
    const value = pass.colorAttachments[0].clearValue;
    assert.equal(Math.round(value.r * 255), 0xbb);
    assert.equal(Math.round(value.b * 255), 0xbb);
    assert.equal(device.SetRenderState(D3DRS.SRGBWRITEENABLE, 0), D3D_OK);
});

test('a draw into a luminance target writes its red into all three colours', async()=>{
    // Wine's d3d9 pixelshader_blending_test, L8: the GPU's copy has four
    // channels, read back and sampled as one.
    const h = harness();
    const { device } = h;
    /** @type {{ surface?: any }} */
    const target = {};
    assert.equal(device.CreateRenderTarget(4, 4, D3DFMT.L8, false, target), D3D_OK);
    assert.equal(device.SetRenderTarget(0, target.surface), D3D_OK);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(60), 20), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();
    const code = h.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
        /** @type {string} */ (call.descriptor.code)).join('\n');
    assert.ok(code.includes('current = vec4f(current.rrr, current.a);'));
    /** @type {{ surface?: any }} */
    const back = {};
    assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
    assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
    back.surface.release();
    target.surface.release();
});

test('StretchRect scales an offscreen plain surface into a target, from its bytes', async()=>{
    // Wine's d3d9 stretchrect_test: offscreenplain into a render target,
    // scaling, is allowed. The plain surface's pixels are its guest bytes,
    // taken up for the stretch.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ surface?: any }} */
    const plain = {};
    assert.equal(device.CreateOffscreenPlainSurface(2, 2, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT,
        plain), D3D_OK);
    h.write(plain.surface.base, new Uint8Array(16).fill(0x5a));
    /** @type {{ surface?: any }} */
    const back = {};
    assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
    assert.equal(device.StretchRect(plain.surface, null, back.surface, null, D3DTEXF.POINT),
        D3D_OK);
    await h.present();
    const stretch = h.device.diagnostics().lastFrame
        .find((/** @type {any} */ command)=>command.kind === 'stretch');
    assert.ok(stretch, 'the stretch was drawn');
    const made = h.gpu.of('createTexture').find((/** @type {any} */ call)=>
        call.descriptor.label === 'plain');
    assert.ok(made, 'the plain surface was given a GPU copy');
    assert.equal(stretch.source.texture, made.texture, 'and the stretch draws from it');
    const taken = [...h.reads, ...h.windows]
        .some(([address, length])=>address === plain.surface.base && length >= 16);
    assert.ok(taken, 'its bytes were taken up');
    assert.deepEqual(h.gpu.errors, []);
});

test('StretchRect takes a render-target texture\'s level as its source, on the GPU', async()=>{
    // D3DDEVCAPS2_CAN_STRETCHRECT_FROM_TEXTURES, which the caps claim: a
    // texture drawn into is stretched as a target surface is.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ texture?: any }} */
    const made = {};
    assert.equal(device.CreateTexture(4, 4, 1, D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8,
        D3DPOOL.DEFAULT, made), D3D_OK);
    /** @type {{ surface?: any }} */
    const level = {};
    assert.equal(made.texture.GetSurfaceLevel(0, level), D3D_OK);
    /** @type {{ surface?: any }} */
    const back = {};
    assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
    assert.equal(device.StretchRect(level.surface, null, back.surface, null, D3DTEXF.LINEAR),
        D3D_OK);
    await h.present();
    const stretch = h.device.diagnostics().lastFrame
        .find((/** @type {any} */ command)=>command.kind === 'stretch');
    assert.ok(stretch, 'the stretch from the texture was drawn');
    assert.deepEqual(h.gpu.errors, []);
});

test('a texture left bound while it is the target samples a copy of it taken before the draw,'
    + ' and the frame is drawn', async()=>{
    // Direct3D draws a stage bound to the texture being rendered into, and a
    // card gives each pixel what the target held before the draw: a post
    // effect blending a glow into the scene copy it reads relies on it, and the
    // placeholder made its picture black. WebGPU refuses the pass that does
    // both, and with it the frame's command buffer.
    const h = harness({ width: 8, height: 8 });
    const device = h.device;
    /** @type {{ texture?: any }} */
    const made = {};
    assert.equal(device.CreateTexture(8, 8, 1, D3DUSAGE.RENDERTARGET, D3DFMT.X8R8G8B8,
        D3DPOOL.DEFAULT, made), D3D_OK);
    /** @type {{ surface?: any }} */
    const level = {};
    assert.equal(made.texture.GetSurfaceLevel(0, level), D3D_OK);
    /** @type {{ surface?: any }} */
    const back = {};
    assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
    const triangle = Uint8Array.from([
        ...vertex(0, 0, argb(255, 0, 0)), ...vertex(8, 0, argb(255, 0, 0)),
        ...vertex(0, 8, argb(255, 0, 0)),
    ]);
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.SetTexture(0, made.texture), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    // Into the texture with it bound, then onto the back buffer reading it.
    assert.equal(device.SetRenderTarget(0, level.surface), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE),
        D3D_OK);
    assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE),
        D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    assert.deepEqual(h.gpu.errors, [], 'the device took the frame');
    const draws = h.device.diagnostics().lastFrame
        .filter((/** @type {any} */ command)=>command.kind === 'draw');
    assert.equal(draws.length, 2);
    const snapshot = draws[0].stageBindings[0].view;
    assert.ok(!draws[0].stageBindings[0].placeholder, 'not the placeholder');
    assert.equal(snapshot.texture.descriptor.label, 'target-snapshot');
    assert.equal(draws[1].stageBindings[0].placeholder, false,
        'drawn elsewhere, the texture is sampled as bound');
    const order = h.gpu.calls.filter((/** @type {any} */ call)=>call.op === 'draw'
        || call.op === 'copyTextureToTexture');
    assert.deepEqual(order.map((/** @type {any} */ call)=>call.op),
        ['copyTextureToTexture', 'draw', 'draw'], 'copied before the draw that reads it');
    assert.equal(order[0].destination.texture, snapshot.texture);
    assert.equal(order[0].source.texture, draws[1].stageBindings[0].view.texture,
        'the copy is of the bound texture');
});

test('a depth texture is drawn into as the depth buffer and sampled as a shadow map: its depth'
    + ' compared with the reference, by a shader and by the fixed stages', async()=>{
    // Wine's d3d9 visual.c shadow_test: D24S8 made with D3DUSAGE_DEPTHSTENCIL,
    // its level the depth buffer of one draw, then bound to stage 0.
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ texture?: any }} */
    const made = {};
    assert.equal(device.CreateTexture(8, 8, 1, D3DUSAGE.DEPTHSTENCIL, D3DFMT.D24S8,
        D3DPOOL.DEFAULT, made), D3D_OK);
    /** @type {{ surface?: any }} */
    const level = {};
    assert.equal(made.texture.GetSurfaceLevel(0, level), D3D_OK);
    /** @type {{ surface?: any }} */
    const original = {};
    assert.equal(device.GetDepthStencilSurface(original), D3D_OK);
    const triangle = new Uint8Array([vertex(0, 0, 0), vertex(8, 0, 0), vertex(0, 8, 0)]
        .flatMap(bytes=>[...bytes]));
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.SetDepthStencilSurface(level.surface), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE),
        D3D_OK);
    assert.equal(device.SetDepthStencilSurface(original.surface), D3D_OK);
    assert.equal(device.SetTexture(0, made.texture), D3D_OK);
    // ps_2_0: dcl_2d s0; dcl t0; texld r0, t0, s0; texldp r1, t0, s0;
    // mov r0.y, r1.x; mov oC0, r0.
    /** @type {{ shader?: any }} */
    const ps = {};
    assert.equal(device.CreatePixelShader([0xffff0200, 0x0200001f, 0x90000000, 0xa00f0800,
        0x0200001f, 0x80000000, 0xb00f0000, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800,
        0x03010042, 0x800f0001, 0xb0e40000, 0xa0e40800, 0x02000001, 0x80020000, 0x80000001,
        0x02000001, 0x800f0800, 0x80e40000, 0x0000ffff], ps), D3D_OK);
    assert.equal(device.SetFVF(FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT)), D3D_OK);
    assert.equal(device.SetPixelShader(ps.shader), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(84), 28), D3D_OK);
    assert.equal(device.SetPixelShader(null), D3D_OK);
    assert.equal(device.SetTextureStageState(0, D3DTSS.COLOROP, D3DTOP.SELECTARG1), D3D_OK);
    assert.equal(device.SetTextureStageState(0, D3DTSS.COLORARG1, D3DTA.TEXTURE), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(84), 28), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    assert.deepEqual(h.gpu.errors, [], 'the device took the frame');
    const attachedDepths = new Set(h.gpu.of('beginRenderPass').map((/** @type {any} */ call)=>
        call.descriptor.depthStencilAttachment?.view.texture));
    const draws = h.device.diagnostics().lastFrame
        .filter((/** @type {any} */ command)=>command.kind === 'draw');
    assert.equal(draws.length, 3);
    for (const draw of draws.slice(1))
    {
        const [view, sampler] = draw.program?.set.resources
            ?? [draw.stageBindings[0].view, draw.stageBindings[0].sampler];
        assert.ok(attachedDepths.has(view.texture),
            'the texture drawn into as the depth buffer');
        assert.equal(view.texture.descriptor.label, 'texture');
        assert.equal(view.viewDescriptor?.aspect, 'depth-only');
        assert.equal(sampler.descriptor.compare, 'less-equal');
    }
    const modules = h.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
        call.descriptor.code).join('\n');
    assert.match(modules, /var tex0: texture_depth_2d;\n.* var samp0: sampler_comparison;/,
        'the shader\'s sampler');
    assert.match(modules, /var texture0: texture_depth_2d;/, 'the fixed stage\'s');
    assert.equal((modules.match(/textureSampleCompareLevel\(tex0, samp0,/g) ?? []).length, 2,
        'texld and texldp, the second over w');
    assert.match(modules, /textureSampleCompareLevel\(texture0, sampler0,/);
    // The layouts the pipelines are made with say the same, or WebGPU
    // refuses the pipeline: the shader's sampler group and the fixed stages'.
    const layouts = h.gpu.of('createBindGroupLayout').map((/** @type {any} */ call)=>
        call.descriptor);
    for (const prefix of ['samplers:', 'fixed-function:'])
    {
        const layout = layouts.find((/** @type {any} */ one)=>one.label.startsWith(prefix)
            && one.entries.some((/** @type {any} */ entry)=>entry.sampler?.type === 'comparison'));
        assert.ok(layout, `a ${prefix} layout with a comparison sampler`);
        assert.ok(layout.entries.some((/** @type {any} */ entry)=>
            entry.texture?.sampleType === 'depth'), 'and a depth texture');
    }
});

test('an INTZ texture is read as the depth it holds, unfiltered, in the frame it was drawn and'
    + ' while the draw is tested against it', async()=>{
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ texture?: any, surface?: any, shader?: any }} */
    const made = {};
    assert.equal(device.CreateTexture(8, 8, 1, D3DUSAGE.DEPTHSTENCIL, D3DFMT.INTZ,
        D3DPOOL.DEFAULT, made), D3D_OK);
    assert.equal(made.texture.GetSurfaceLevel(0, made), D3D_OK);
    const triangle = new Uint8Array([vertex(0, 0, 0), vertex(8, 0, 0), vertex(0, 8, 0)]
        .flatMap(bytes=>[...bytes]));
    // ps_2_0: dcl_2d s0; dcl t0; texld r0, t0, s0; mov oC0, r0.
    assert.equal(device.CreatePixelShader([0xffff0200, 0x0200001f, 0x90000000, 0xa00f0800,
        0x0200001f, 0x80000000, 0xb00f0000, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800,
        0x02000001, 0x800f0800, 0x80e40000, 0x0000ffff], made), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.SetDepthStencilSurface(made.surface), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.ZBUFFER | D3DCLEAR.STENCIL, 0, 1, 0), D3D_OK,
        'its stencil too');
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    const plain = ()=>assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle,
        TRIANGLE_STRIDE), D3D_OK);
    const reading = ()=>{
        assert.equal(device.SetTexture(0, made.texture), D3D_OK);
        assert.equal(device.SetPixelShader(made.shader), D3D_OK);
        assert.equal(device.SetFVF(FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT)), D3D_OK);
        assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(84), 28),
            D3D_OK);
        assert.equal(device.SetPixelShader(null), D3D_OK);
        assert.equal(device.SetTexture(0, null), D3D_OK);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    };
    plain();
    assert.equal(device.SetRenderState(D3DRS.ZWRITEENABLE, 0), D3D_OK);
    reading();
    assert.equal(device.SetRenderState(D3DRS.ZWRITEENABLE, 1), D3D_OK);
    plain();
    // Read and written by one draw: what it held before the draw, a copy.
    reading();
    plain();
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    assert.deepEqual(h.gpu.errors, [], 'the device took the frame');
    /** @param {any} call */
    const said = call=>(call.op === 'copyTextureToTexture' ? 'copy' : call.op === 'draw' ? 'draw'
        : call.op !== 'beginRenderPass' ? ''
            : call.descriptor.depthStencilAttachment?.depthReadOnly ? 'read-only' : 'pass');
    const calls = h.gpu.calls.map(said).filter(Boolean);
    assert.deepEqual(calls.join(' ').replace(/^(?:pass )+/, 'pass '),
        'pass draw read-only draw pass draw copy pass draw draw');
    const modules = h.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
        call.descriptor.code).join('\n');
    assert.match(modules, /var tex0: texture_2d<f32>;/);
    assert.match(modules, /vec4f\(textureSample\(tex0, samp0, [^;]*\)\.x\)/, 'in every channel');
    const layout = h.gpu.of('createBindGroupLayout').map((/** @type {any} */ call)=>
        call.descriptor).find((/** @type {any} */ one)=>one.entries.some(
        (/** @type {any} */ entry)=>entry.sampler?.type === 'non-filtering'));
    assert.ok(layout?.entries.some((/** @type {any} */ entry)=>
        entry.texture?.sampleType === 'unfilterable-float'));
});

test('a depth buffer is drawn beside a NULL target, which is none to the GPU, cleared and all',
    async()=>{
        const h = harness({ width: 8, height: 8 });
        const { device } = h;
        /** @type {{ surface?: any }} */
        const made = {};
        assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.NULL, false, made), D3D_OK);
        const depth = {};
        assert.equal(device.CreateDepthStencilSurface(32, 32, D3DFMT.D24S8, depth), D3D_OK);
        const triangle = new Uint8Array([vertex(0, 0, 0), vertex(8, 0, 0), vertex(0, 8, 0)]
            .flatMap(bytes=>[...bytes]));
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        assert.equal(device.BeginScene(), D3D_OK);
        const draw = ()=>assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle,
            TRIANGLE_STRIDE), D3D_OK);
        /** @type {{ surface?: any }} */
        const back = {};
        assert.equal(device.GetRenderTarget(0, back), D3D_OK);
        assert.equal(device.SetRenderTarget(0, made.surface), D3D_OK);
        // A depth buffer larger than the target, where a real one is drawn through a stand-in.
        assert.equal(device.SetDepthStencilSurface(/** @type {any} */ (depth).surface), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0xff112233, 1, 0),
            D3D_OK);
        draw();
        // With no depth buffer either, nothing is there to draw into.
        assert.equal(device.SetDepthStencilSurface(null), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0, 1, 0), D3D_OK);
        draw();
        assert.equal(device.StretchRect(made.surface, null, back.surface, null, 1),
            D3DERR_INVALIDCALL);
        assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
        draw();
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        assert.deepEqual(h.gpu.errors, [], 'the device took the frame');
        assert.equal(h.gpu.of('draw').length, 3,
            'the clear under the target\'s corner, the draw beside it, the last into the screen');
        assert.ok(h.gpu.of('beginRenderPass').some((/** @type {any} */ call)=>
            call.descriptor.colorAttachments.every((/** @type {any} */ one)=>one === null)));
        assert.ok(!h.gpu.of('createTexture').some((/** @type {any} */ call)=>
            call.descriptor.size?.width === 16 || call.descriptor.label === 'colour-stand-in'),
        'no texture stands for it');
    });

test('a NULL target is locked where it was made to be, and one is a texture\'s level, drawn into'
    + ' and read as empty', async()=>{
    // Wine's d3d9 device.c test_surface_format_null, and what a shadow map's program draws.
    const h = harness({ width: 16, height: 16 });
    const { device } = h;
    /** @type {{ surface?: any }} */
    const locked = {};
    assert.equal(device.CreateRenderTarget(128, 128, D3DFMT.NULL, true, locked), D3D_OK);
    /** @type {{ surface?: any }} */
    const back = {};
    assert.equal(device.GetRenderTarget(0, back), D3D_OK);
    /** @type {{ surface?: any }} */
    const depth = {};
    assert.equal(device.CreateDepthStencilSurface(16, 16, D3DFMT.D24S8, depth), D3D_OK);
    assert.equal(device.SetRenderTarget(0, locked.surface), D3D_OK);
    assert.equal(device.SetDepthStencilSurface(null), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0, 0, 0), D3D_OK);
    /** @type {{ desc?: any }} */
    const described = {};
    assert.equal(locked.surface.GetDesc(described), D3D_OK);
    assert.deepEqual([described.desc.Width, described.desc.Height, described.desc.Format],
        [128, 128, D3DFMT.NULL]);
    /** @type {{ Pitch?: number, pBits?: number }} */
    const bits = {};
    assert.equal(await locked.surface.LockRect(bits, null, 0), D3D_OK);
    assert.equal(bits.Pitch, 128 * 4);
    assert.ok(bits.pBits);
    assert.equal(locked.surface.UnlockRect(), D3D_OK);

    /** @type {{ texture?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture(16, 16, 0, D3DUSAGE.RENDERTARGET, D3DFMT.NULL,
        D3DPOOL.DEFAULT, texture), D3D_OK);
    assert.equal(texture.texture.levels, 5);
    assert.equal(device.CreateTexture(16, 16, 1, 0, D3DFMT.NULL, D3DPOOL.DEFAULT, {}),
        D3DERR_INVALIDCALL, 'as a target alone');
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    const triangle = new Uint8Array([vertex(0, 0, 0), vertex(8, 0, 0), vertex(0, 8, 0)]
        .flatMap(bytes=>[...bytes]));
    const draw = ()=>assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle,
        TRIANGLE_STRIDE), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    for (const level of [0, 2])
    {
        /** @type {{ surface?: any }} */
        const into = {};
        assert.equal(texture.texture.GetSurfaceLevel(level, into), D3D_OK);
        assert.equal(device.SetRenderTarget(0, into.surface), D3D_OK);
        assert.equal(device.SetDepthStencilSurface(depth.surface), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0, 1, 0), D3D_OK);
        draw();
    }
    assert.equal(device.SetRenderTarget(0, back.surface), D3D_OK);
    // Beside a real target at index 1, and sampled.
    assert.equal(device.SetRenderTarget(1, locked.surface), D3D_OK);
    draw();
    assert.equal(device.SetRenderTarget(1, null), D3D_OK);
    assert.equal(device.SetTexture(0, texture.texture), D3D_OK);
    draw();
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();
    assert.deepEqual(h.gpu.errors, [], 'the device took the frame');
    assert.ok(!h.gpu.of('createTexture').some((/** @type {any} */ call)=>
        call.descriptor.size?.width === 128 || (call.descriptor.label === 'texture')),
    'no texture stands for either');
});

test('a draw into a target smaller than its depth buffer writes no depth past the target, and one'
    + ' into a NULL target writes what the depth buffer has of the viewport', async()=>{
    // Wine's d3d9 visual.c test_null_format.
    const h = harness({ width: 16, height: 16 });
    const { device } = h;
    const NONE = D3DFMT.NULL;
    /** @param {number} width @param {number} height @param {number} format */
    const target = (width, height, format)=>{
        /** @type {{ surface?: any }} */
        const made = {};
        assert.equal(device.CreateRenderTarget(width, height, format, false, made), D3D_OK);
        return made.surface;
    };
    /** @param {number} width @param {number} height */
    const depth = (width, height)=>{
        /** @type {{ surface?: any }} */
        const made = {};
        assert.equal(device.CreateDepthStencilSurface(width, height, D3DFMT.D24S8, made), D3D_OK);
        return made.surface;
    };
    const [large, small] = [depth(16, 16), depth(8, 6)];
    const triangle = new Uint8Array([vertex(0, 0, 0), vertex(8, 0, 0), vertex(0, 8, 0)]
        .flatMap(bytes=>[...bytes]));
    assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
    /**
     * What a draw's pass attaches and where it may write.
     *
     * @param {any} into @param {any} beside
     * @param {{ X: number, Y: number, Width: number, Height: number }} viewport
     */
    const drawn = async(into, beside, viewport)=>{
        h.gpu.reset();
        assert.equal(device.BeginScene(), D3D_OK);
        assert.equal(device.SetRenderTarget(0, into), D3D_OK);
        assert.equal(device.SetDepthStencilSurface(beside), D3D_OK);
        assert.equal(device.SetViewport({ ...viewport, MinZ: 0, MaxZ: 1 }), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.ZBUFFER, 0, 1, 0), D3D_OK);
        assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE),
            D3D_OK);
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        assert.deepEqual(h.gpu.errors, []);
        const calls = h.gpu.calls.filter((/** @type {any} */ call)=>
            ['setScissorRect', 'draw'].includes(call.op));
        // The last call of all is the program's draw, the one before what it is cut to.
        assert.equal(calls.pop().op, 'draw');
        const { rect } = calls.filter((/** @type {any} */ call)=>
            call.op === 'setScissorRect').at(-1);
        const attached = h.gpu.of('beginRenderPass').at(-1).descriptor.depthStencilAttachment;
        const { size, label } = attached.view.texture.descriptor;
        return { cut: rect, depth: [size.width, size.height, label] };
    };
    const whole = { X: 0, Y: 0, Width: 16, Height: 16 };
    const low = { X: 0, Y: 2, Width: 16, Height: 14 };
    assert.deepEqual(await drawn(target(8, 6, D3DFMT.A8R8G8B8), large, low),
        { cut: [0, 2, 8, 4], depth: [16, 16, 'depth'] }, 'cut at the target\'s edge');
    assert.deepEqual(await drawn(target(8, 6, NONE), large, low),
        { cut: [0, 2, 16, 14], depth: [16, 16, 'depth'] }, 'and at none where it is none');
    assert.deepEqual(await drawn(target(16, 16, NONE), small, whole),
        { cut: [0, 0, 8, 6], depth: [8, 6, 'depth'] }, 'its own depth buffer, though smaller');
    assert.deepEqual((await drawn(target(16, 16, D3DFMT.A8R8G8B8), small, whole)).depth,
        [16, 16, 'depth-stand-in']);
});

test('INTZ is a depth texture alone and NULL a target alone, beside a card that has them', ()=>{
    for (const driverFormats of [['INTZ', 'NULL'], ['NULL'], []])
    {
        const root = createDirect3D9({ ...deviceRooms(), driverFormats });
        for (const [name, format, use, kinds] of /** @type {const} */ ([
            ['INTZ', D3DFMT.INTZ, D3DUSAGE.DEPTHSTENCIL, [D3DRTYPE.TEXTURE]],
            ['NULL', D3DFMT.NULL, D3DUSAGE.RENDERTARGET,
                [D3DRTYPE.SURFACE, D3DRTYPE.TEXTURE]]]))
        {
            for (const usage of [0, D3DUSAGE.DEPTHSTENCIL, D3DUSAGE.RENDERTARGET, use | 0x20000])
            {
                for (const type of [D3DRTYPE.TEXTURE, D3DRTYPE.SURFACE, D3DRTYPE.CUBETEXTURE])
                {
                    assert.equal(root.CheckDeviceFormat(usage, type, format),
                        driverFormats.includes(name) && usage === use
                            && /** @type {readonly number[]} */ (kinds).includes(type)
                            ? D3D_OK : D3DERR_NOTAVAILABLE, `${name} ${usage} ${type}`);
                }
            }
        }
    }
});

test('a pixel shader\'s oC1 is drawn into the target at index 1, a target it does not write is'
    + ' left as it was, and a clear clears every target', async()=>{
    // Wine's d3d9 visual.c multiple_rendertargets_test.
    const h = harness({ width: 16, height: 16 });
    const { device } = h;
    /** @param {number} index */
    const targetAt = index=>{
        /** @type {{ texture?: any }} */
        const made = {};
        assert.equal(device.CreateTexture(16, 16, 1, D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8,
            D3DPOOL.DEFAULT, made), D3D_OK);
        /** @type {{ surface?: any }} */
        const level = {};
        assert.equal(made.texture.GetSurfaceLevel(0, level), D3D_OK);
        assert.equal(device.SetRenderTarget(index, level.surface), D3D_OK);
        return level.surface;
    };
    targetAt(0);
    targetAt(1);
    /** @type {{ shader?: any }} */
    const vs = {};
    assert.equal(device.CreateVertexShader([0xfffe0300, 0x0200001f, 0x80000000, 0x900f0000,
        0x0200001f, 0x80000000, 0xe00f0000, 0x02000001, 0xe00f0000, 0x90e40000, 0x0000ffff], vs),
    D3D_OK);
    /** @type {{ shader?: any }} */
    const ps1 = {};
    assert.equal(device.CreatePixelShader([0xffff0300, 0x05000051, 0xa00f0000, 0, 0x3f800000, 0,
        0, 0x02000001, 0x800f0800, 0xa0e40000, 0x0000ffff], ps1), D3D_OK);
    /** @type {{ shader?: any }} */
    const ps2 = {};
    assert.equal(device.CreatePixelShader([0xffff0300, 0x05000051, 0xa00f0000, 0, 0x3f800000, 0,
        0, 0x05000051, 0xa00f0001, 0, 0, 0x3f800000, 0, 0x02000001, 0x800f0800, 0xa0e40000,
        0x02000001, 0x800f0801, 0xa0e40001, 0x0000ffff], ps2), D3D_OK);
    assert.equal(device.SetVertexShader(vs.shader), D3D_OK);
    assert.equal(device.SetFVF(FVF.XYZ), D3D_OK);
    const quad = new Uint8Array(new Float32Array([-1, -1, 0.1, -1, 1, 0.1, 1, -1, 0.1, 1, 1, 0.1])
        .buffer);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0xff0000ff, 0, 0), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.SetPixelShader(ps1.shader), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLESTRIP, 2, quad, 12), D3D_OK);
    assert.equal(device.SetPixelShader(ps2.shader), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLESTRIP, 2, quad, 12), D3D_OK);
    // A part of the targets: the quad a clear draws writes every one.
    assert.equal(device.Clear(1, [{ x1: 0, y1: 0, x2: 8, y2: 8 }], D3DCLEAR.TARGET, 0xff00ff00,
        0, 0), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    await h.present();

    assert.deepEqual(h.gpu.errors, [], 'the device took the frame');
    const passes = h.gpu.of('beginRenderPass').filter((/** @type {any} */ call)=>
        call.descriptor.colorAttachments.length === 2);
    assert.ok(passes.length > 0, 'both targets attached to one pass');
    assert.deepEqual(passes[0].descriptor.colorAttachments.map((/** @type {any} */ one)=>
        [one.loadOp, one.clearValue?.b]), [['clear', 1], ['clear', 1]], 'both cleared');
    const pipelines = h.gpu.of('createRenderPipeline').map((/** @type {any} */ call)=>
        call.descriptor.fragment.targets);
    // Built in their own order: one draw's mask, two that write it.
    const masks = pipelines.filter((/** @type {any[]} */ targets)=>targets.length === 2)
        .map((/** @type {any[]} */ targets)=>targets[1].writeMask).sort((a, b)=>a - b);
    assert.deepEqual(masks, [0, 0xf, 0xf],
        'ps1 leaves the second as it was; ps2 and the part clear write it');
    const modules = h.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
        call.descriptor.code).join('\n');
    assert.match(modules, /@location\(1\) oC1: vec4f/);
    assert.match(modules, /struct Fanned/, 'the clear\'s quad fans its colour out');

    // Let go of, the second target is in no later pass.
    assert.equal(device.SetRenderTarget(1, null), D3D_OK);
    const before = h.gpu.of('beginRenderPass').length;
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0, 0, 0), D3D_OK);
    await h.present();
    assert.ok(h.gpu.of('beginRenderPass').slice(before).every((/** @type {any} */ call)=>
        call.descriptor.colorAttachments.length === 1));
});

test('targets smaller than the depth buffer are each drawn through a stand-in of its size and'
    + ' given back', async()=>{
    // Wine's multiple_rendertargets_test draws 16x16 targets beside the
    // device's 640x480 depth buffer.
    const h = harness({ width: 32, height: 32 });
    const { device } = h;
    /** @type {any[]} */
    const levels = [0, 1].map(index=>{
        /** @type {{ texture?: any }} */
        const made = {};
        assert.equal(device.CreateTexture(16, 16, 1, D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8,
            D3DPOOL.DEFAULT, made), D3D_OK);
        /** @type {{ surface?: any }} */
        const level = {};
        assert.equal(made.texture.GetSurfaceLevel(0, level), D3D_OK);
        assert.equal(device.SetRenderTarget(index, level.surface), D3D_OK);
        return level.surface;
    });
    assert.ok(levels.length === 2);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0xff0000ff, 0, 0), D3D_OK);
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    const pass = h.gpu.of('beginRenderPass').find((/** @type {any} */ call)=>
        call.descriptor.colorAttachments.length === 2);
    assert.ok(pass, 'both targets in one pass');
    const standIns = pass.descriptor.colorAttachments.map((/** @type {any} */ one)=>
        one.view.texture);
    assert.deepEqual(standIns.map((/** @type {any} */ texture)=>[texture.descriptor.label,
        texture.descriptor.size.width]), [['colour-stand-in', 32], ['colour-stand-in', 32]]);
    const back = h.gpu.of('copyTextureToTexture').filter((/** @type {any} */ call)=>
        standIns.includes(call.source.texture));
    assert.equal(back.length, 2, 'each given back to its target');
    assert.notEqual(back[0].destination.texture, back[1].destination.texture);
});

test('a stand-in is any target\'s of its format, and a depth surface\'s goes with it', async()=>{
    // One a target was a surface of the whole depth's size for each small target a program made,
    // and none was ever destroyed.
    const h = harness({ width: 32, height: 32 });
    const { device } = h;
    /** @type {any} */
    const made = {};
    assert.equal(device.GetRenderTarget(0, made), D3D_OK);
    const own = made.target ?? made.surface;
    assert.equal(device.GetDepthStencilSurface(made), D3D_OK);
    const ownDepth = made.depthStencil ?? made.surface;
    for (let turn = 0; turn < 4; turn++)
    {
        assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.A8R8G8B8, false, made), D3D_OK);
        const target = made.surface;
        assert.equal(device.SetRenderTarget(0, target), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0xff0000ff, 0, 0), D3D_OK);
        await h.present();
        assert.equal(device.CreateDepthStencilSurface(8, 8, D3DFMT.D24S8, made), D3D_OK);
        const depth = made.surface;
        assert.equal(device.SetDepthStencilSurface(depth), D3D_OK);
        assert.equal(device.Clear(0, null, D3DCLEAR.ZBUFFER, 0, 1, 0), D3D_OK);
        await h.present();
        assert.equal(device.SetRenderTarget(0, own), D3D_OK);
        assert.equal(device.SetDepthStencilSurface(ownDepth), D3D_OK);
        target.release();
        depth.release();
        await h.present();
    }
    /** @param {string} op @param {string} label */
    const of = (op, label)=>h.gpu.of(op).filter((/** @type {any} */ call)=>
        (call.descriptor ?? call.texture.descriptor).label === label).length;
    assert.equal(of('createTexture', 'colour-stand-in'), 1);
    assert.deepEqual([of('createTexture', 'depth-stand-in'), of('destroyTexture',
        'depth-stand-in')], [4, 4]);
    assert.deepEqual(h.gpu.errors, []);
});

test('a pass through stand-ins is the frame\'s one more time, not a new one for each', async()=>{
    const h = harness({ width: 32, height: 32 });
    const { device } = h;
    /** @type {any[]} */
    const targets = [0, 1, 2].map(()=>{
        /** @type {{ surface?: any }} */
        const made = {};
        assert.equal(device.CreateRenderTarget(16, 16, D3DFMT.A8R8G8B8, false, made), D3D_OK);
        return made.surface;
    });
    const frame = async()=>{
        for (let pass = 0; pass < 40; pass++)
        {
            device.SetRenderTarget(0, targets[pass % 2]);
            // A second target beside every other pair of passes, and none after it.
            device.SetRenderTarget(1, (pass & 2) === 0 ? targets[2] : null);
            assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0xff0000ff, 0, 0), D3D_OK);
        }
        await h.present();
    };
    await frame();
    assert.equal(await bytesMadeIn('/d3d8/render.js', frame, { named: ['widened', 'standInOf'] }),
        0);
    assert.deepEqual(h.gpu.errors, []);
    // Each pass has the targets bound to it, whatever the pass before was filled with.
    const passes = h.gpu.of('beginRenderPass').filter((/** @type {any} */ { descriptor })=>
        descriptor.colorAttachments[0].view.texture.descriptor.label === 'colour-stand-in');
    assert.deepEqual(passes.slice(0, 8).map((/** @type {any} */ call)=>
        call.descriptor.colorAttachments.length), [2, 2, 1, 1, 2, 2, 1, 1]);
});

test('a texture written and a second target bound and let go of in every pass make nothing',
    async()=>{
        const h = harness({ width: 32, height: 32 });
        const { device } = h;
        const targets = [0, 1, 2].map(()=>{
            /** @type {{ surface?: any }} */
            const made = {};
            assert.equal(device.CreateRenderTarget(32, 32, D3DFMT.A8R8G8B8, false, made), D3D_OK);
            return made.surface;
        });
        /** @type {{ texture?: any }} */
        const made = {};
        assert.equal(device.CreateTexture(16, 16, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made),
            D3D_OK);
        const { texture } = made;
        assert.equal(device.SetTexture(0, texture), D3D_OK);
        const triangle = new Uint8Array(3 * TRIANGLE_STRIDE);
        assert.equal(device.SetFVF(FVF_TRIANGLE), D3D_OK);
        const part = { left: 1, top: 2, right: 5, bottom: 6 };
        const lock = {};
        const frame = async()=>{
            device.BeginScene();
            for (let pass = 0; pass < 40; pass++)
            {
                device.SetRenderTarget(0, targets[pass % 2]);
                device.SetRenderTarget(1, (pass & 2) === 0 ? targets[2] : null);
                texture.LockRect(0, lock, part, 0);
                texture.UnlockRect(0);
                device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, TRIANGLE_STRIDE);
            }
            device.EndScene();
            await h.present();
        };
        await frame();
        const uploads = h.gpu.count('copyBufferToTexture') + h.gpu.count('writeTexture');
        await frame();
        assert.equal(h.gpu.count('copyBufferToTexture') + h.gpu.count('writeTexture') - uploads,
            40, 'each write goes up');
        assert.equal(await bytesMadeIn(['/d3d8/render.js', '/d3d8/dirty-levels.js',
            '/d3d8/frame-commands.js'], frame, { named: ['soil', 'soiled', 'add', 'part',
            'uploadTexels', 'readTexels', 'sendTexels', 'uploadKept', 'upload', 'uploadIfDirty',
            'formatsOf', 'extraSurfacesOf', 'beginPass', 'ensurePass'] }), 0);
        assert.deepEqual(h.gpu.errors, []);
        texture.release();
        targets.forEach(surface=>surface.release());
    });

test('a small volume updated in every frame, as a game keeps its light in one, makes nothing',
    async()=>{
        const h = harness({ width: 32, height: 32 });
        const { device } = h;
        const [source, destination] = [D3DPOOL.SYSTEMMEM, D3DPOOL.DEFAULT].map(pool=>{
            /** @type {{ texture?: any }} */
            const made = {};
            assert.equal(device.CreateVolumeTexture(16, 16, 16, 5, 0, D3DFMT.L8, pool, made),
                D3D_OK);
            return made.texture;
        });
        const out = {};
        const frame = async()=>{
            for (let time = 0; time < 20; time++)
            {
                source.AddDirtyBox(null);
                assert.equal(device.UpdateTexture(source, destination, out), D3D_OK);
            }
            await h.present();
        };
        await frame();
        assert.equal(await bytesMadeIn(['/d3d9/resources.js', '/d3d8/render.js'], frame,
            { named: ['between', 'volumeOf', 'uploadVolumeLevel', 'uploadTexels', 'readTexels',
                'sendTexels'] }), 0);
        assert.deepEqual(h.gpu.errors, []);
        source.release();
        destination.release();
    });

test('a clear clears a target of another size than the first in a pass of its own', async()=>{
    // Wine's d3d9 test_clear_different_size_surfaces.
    const h = harness({ width: 16, height: 16 });
    const { device } = h;
    /** @type {{ surface?: any }} */
    const other = {};
    assert.equal(device.CreateRenderTarget(8, 4, D3DFMT.A8R8G8B8, true, other), D3D_OK);
    assert.equal(device.SetRenderTarget(1, other.surface), D3D_OK);
    assert.equal(device.Clear(0, null, D3DCLEAR.TARGET, 0xff00ff00, 0, 0), D3D_OK);
    await h.present();
    assert.deepEqual(h.gpu.errors, []);
    const cleared = h.gpu.of('beginRenderPass').filter((/** @type {any} */ call)=>
        call.descriptor.colorAttachments.some((/** @type {any} */ one)=>one
            && one.view.texture.descriptor.size.width === 8 && one.loadOp === 'clear'
            && one.clearValue.g === 1));
    assert.equal(cleared.length, 1, 'the 8x4 target cleared, alone');
    assert.equal(cleared[0].descriptor.colorAttachments.length, 1);
});

test('a plain surface a stretch draws from is taken up from where its bytes lie', async()=>{
    const h = harness({ width: 8, height: 8 });
    const { device } = h;
    /** @type {{ surface?: any }} */
    const plain = {};
    assert.equal(device.CreateOffscreenPlainSurface(4, 4, D3DFMT.X8R8G8B8, D3DPOOL.DEFAULT,
        plain), D3D_OK);
    h.write(plain.surface.base, new Uint8Array(64).fill(0x5a));
    /** @type {{ surface?: any }} */
    const back = {};
    assert.equal(device.GetBackBuffer(0, 0, 0, back), D3D_OK);
    assert.equal(device.StretchRect(plain.surface, null, back.surface, null, D3DTEXF.POINT),
        D3D_OK);
    await h.present();
    const at = plain.surface.base;
    assert.ok(h.windows.some(([address])=>address === at), 'read in place');
    assert.ok(!h.reads.some(([address])=>address === at), 'not copied out first');
    const upload = h.gpu.of('copyBufferToTexture').concat(h.gpu.of('writeTexture'))
        .find((/** @type {any} */ call)=>call.size?.width === 4 && call.size?.height === 4);
    assert.ok(upload, 'its texels went up');
    assert.deepEqual(h.gpu.errors, []);
});

test('a report says what the textures take of the program\'s memory, by pool and by whether the'
    + ' program can lock them', ()=>{
    const { device } = harness();
    /** @param {number} usage @param {number} pool @param {number} [levels] */
    const texture = (usage, pool, levels = 1)=>{
        /** @type {any} */
        const out = {};
        assert.equal(device.CreateTexture(64, 64, levels, usage, D3DFMT.A8R8G8B8, pool, out),
            D3D_OK);
        return out.texture;
    };
    const plain = texture(0, D3DPOOL.DEFAULT, 2);
    const again = texture(0, D3DPOOL.DEFAULT);
    texture(D3DUSAGE.DYNAMIC, D3DPOOL.DEFAULT);
    texture(D3DUSAGE.RENDERTARGET, D3DPOOL.DEFAULT);
    texture(0, D3DPOOL.MANAGED);
    texture(0, D3DPOOL.SYSTEMMEM);
    /** @type {any} */
    const cube = {};
    assert.equal(device.CreateCubeTexture(16, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, cube),
        D3D_OK);
    again.release();
    const top = 64 * 64 * 4;
    assert.deepEqual(device.diagnostics().textureStorage, {
        'default, never locked': { count: 1, bytes: top + top / 4 },
        'default, dynamic': { count: 1, bytes: top },
        'default, drawn into': { count: 1, bytes: top },
        managed: { count: 2, bytes: top + 6 * 16 * 16 * 4 },
        system: { count: 1, bytes: top },
    });
    plain.release();
    assert.deepEqual(device.diagnostics().textureStorage['default, never locked'],
        { count: 0, bytes: 0 });
});

test('the report counts a managed texture\'s bytes apart from a default one\'s, till it goes', ()=>{
    const h = harness();
    const said = ()=>h.device.diagnostics().held;
    /** @param {number} pool */
    const texture = pool=>{
        /** @type {{ texture?: any }} */
        const out = {};
        assert.equal(h.device.CreateTexture(512, 512, 1, 0, D3DFMT.A8R8G8B8, pool, out), 0);
        return out.texture;
    };
    const managed = texture(1);
    texture(0);
    assert.match(said(), /texture-managed 1: 1\.00 MiB/);
    assert.match(said(), /texture-default 1: 1\.00 MiB/);
    managed.release();
    assert.match(said(), /texture-managed 0: 0\.00 MiB \(most 1\.00\)/);
});

test('the report counts what an update carried and the program writes no more, till it does', ()=>{
    const h = harness();
    const [from, to] = [D3DPOOL.SYSTEMMEM, D3DPOOL.DEFAULT].map(pool=>{
        /** @type {{ texture?: any }} */
        const out = {};
        assert.equal(h.device.CreateTexture(512, 512, 1, 0, D3DFMT.A8R8G8B8, pool, out), D3D_OK);
        return out.texture;
    });
    const idle = ()=>/texture-systemmem-idle (\d+): ([\d.]+)/.exec(h.device.diagnostics().held)
        ?.slice(1).join();
    assert.equal(idle(), undefined);
    assert.equal(h.device.UpdateTexture(from, to), D3D_OK);
    assert.equal(h.device.UpdateTexture(from, to), D3D_OK);
    assert.equal(idle(), '1,1.00');
    assert.equal(from.LockRect(0, {}, null, 0), D3D_OK);
    assert.equal(from.UnlockRect(0), D3D_OK);
    assert.equal(idle(), '0,0.00', 'written again');
    assert.equal(h.device.UpdateTexture(from, to), D3D_OK);
    assert.equal(idle(), '1,1.00');
    from.release();
    assert.equal(idle(), '0,0.00', 'gone');
});

test('the report counts a default buffer by its being dynamic, and the copy kept beside it', ()=>{
    const h = harness();
    /** @param {number} usage @param {number} pool */
    const buffer = (usage, pool)=>{
        /** @type {any} */
        const out = {};
        assert.equal(h.device.CreateVertexBuffer(1 << 20, usage, 0, pool, out), 0);
        const made = out.buffer ?? out.vertexBuffer;
        /** @type {any} */
        const lock = {};
        assert.equal(made.Lock(0, 0, lock, 0), 0);
        made.Unlock();
        return made;
    };
    const [fixed] = [buffer(0, 0), buffer(0x200, 0), buffer(0, 1)];
    const { held, shadows } = h.device.diagnostics();
    for (const kind of ['buffer-default-static', 'buffer-default-dynamic', 'buffer-managed'])
    {
        assert.match(held, new RegExp(`${kind} 1: 1\\.00 MiB`));
    }
    assert.match(shadows, /buffer-default-static 1: 1\.00 MiB/);
    assert.match(shadows, /buffer-default-dynamic 1: 1\.00 MiB/);
    fixed.release();
    assert.match(h.device.diagnostics().held, /buffer-default-static 0: 0\.00 MiB/);
});

test('a texture written between two draws of a frame is sampled by the first as it was, in a frame'
    + ' after others that drew with it', async()=>{
    const h = harness({ width: 8, height: 8 });
    const { device, gpu } = h;
    /** @type {{ texture?: any }} */
    const made = {};
    assert.equal(device.CreateTexture(4, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made), D3D_OK);
    /** @type {{ shader?: any }} */
    const shader = {};
    // ps_2_0: dcl t0; dcl_2d s0; texld r0, t0, s0; mov oC0, r0.
    assert.equal(device.CreatePixelShader(Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000,
        0xb00f0000, 0x0200001f, 0x90000000, 0xa00f0800, 0x03000042, 0x800f0000, 0xb0e40000,
        0xa0e40800, 0x02000001, 0x800f0800, 0x80e40000, 0x0000ffff), shader), D3D_OK);
    assert.equal(device.SetPixelShader(shader.shader), D3D_OK);
    assert.equal(device.SetTexture(0, made.texture), D3D_OK);
    assert.equal(device.SetFVF(FVF.XYZRHW | 1 << FVF.TEXCOUNT_SHIFT), D3D_OK);
    const triangle = new Uint8Array(3 * 24);
    const draw = ()=>assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, 24),
        D3D_OK);
    for (let frame = 0; frame < 4; frame++)
    {
        const before = gpu.calls.length;
        assert.equal(device.BeginScene(), D3D_OK);
        draw();
        /** @type {{ data?: any }} */
        const lock = {};
        assert.equal(made.texture.LockRect(0, lock, null, 0), D3D_OK);
        assert.equal(made.texture.UnlockRect(0), D3D_OK);
        draw();
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        const order = gpu.calls.slice(before).map((/** @type {any} */ { op })=>op)
            .filter((/** @type {string} */ op)=>['draw', 'writeTexture', 'copyBufferToTexture']
                .includes(op));
        const last = order.lastIndexOf('draw');
        assert.deepEqual(order.slice(order.indexOf('draw'), last + 1),
            ['draw', 'copyBufferToTexture', 'draw'], `frame ${frame}: ${order}`);
    }
});

test('a light enabled between two draws lights the second, before a pixel shader as without one',
    async()=>{
        const h = harness({ width: 8, height: 8 });
        const { device, gpu } = h;
        /** @type {{ shader?: any }} */
        const made = {};
        // ps_2_0: dcl v0; mov oC0, v0: the colour the fixed function lights.
        assert.equal(device.CreatePixelShader(Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000,
            0x900f0000, 0x02000001, 0x800f0800, 0x90e40000, 0x0000ffff), made), D3D_OK);
        assert.equal(device.SetPixelShader(made.shader), D3D_OK);
        assert.equal(device.SetFVF(FVF.XYZ | FVF.NORMAL), D3D_OK);
        assert.equal(device.SetRenderState(D3DRS.LIGHTING, 1), D3D_OK);
        const colour = { r: 1, g: 1, b: 1, a: 1 };
        const none = { r: 0, g: 0, b: 0, a: 0 };
        const light = (/** @type {number} */ Type)=>({ Type, Diffuse: colour, Specular: none,
            Ambient: none, Position: { x: 0, y: 0, z: 0 }, Direction: { x: 0, y: 0, z: 1 },
            Range: 10, Falloff: 1, Attenuation0: 1, Attenuation1: 0, Attenuation2: 0,
            Theta: 0.5, Phi: 1 });
        const triangle = new Uint8Array(3 * 24);
        const draw = ()=>assert.equal(
            device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, 24), D3D_OK);
        assert.equal(device.BeginScene(), D3D_OK);
        draw();
        assert.equal(device.SetLight(0, light(3)), D3D_OK);
        assert.equal(device.LightEnable(0, true), D3D_OK);
        draw();
        assert.equal(device.SetLight(0, light(1)), D3D_OK);
        draw();
        assert.equal(device.LightEnable(0, false), D3D_OK);
        draw();
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        const pipelines = gpu.of('setPipeline').map((/** @type {any} */ call)=>call.pipeline);
        const modules = gpu.of('setPipeline').map((/** @type {any} */ call)=>
            call.pipeline.descriptor.vertex.module.descriptor.code);
        assert.equal(new Set(modules).size, 3, `none, a directional one, a point: ${
            pipelines.length} pipelines set`);
    });

test('a DXT1 texture with no storage, on a device of ASTC, given the fourth colour after others is'
    + ' drawn over into one of texels, all it held with it', async()=>{
    // Three stops, the last texel of the fourth; and one red all over.
    const fourth = Uint8Array.of(0x1f, 0x00, 0x00, 0xf8, 0, 0, 0, 0xc0);
    const red = Uint8Array.of(0x00, 0xf8, 0x00, 0xf8, 0, 0, 0, 0);
    const h = harness({ services: /** @type {any} */ ({ astcTextures: true,
        takesSources: true }) });
    const { device, gpu } = h;
    const [from, to] = [D3DPOOL.SYSTEMMEM, D3DPOOL.DEFAULT].map(pool=>{
        /** @type {{ texture?: any }} */
        const made = {};
        assert.equal(device.CreateTexture(8, 8, 1, 0, D3DFMT.DXT1, pool, made), D3D_OK);
        return made.texture;
    });
    /** @param {any} rect @param {Uint8Array[]} blocks */
    const update = (rect, blocks)=>{
        /** @type {any} */
        const locked = {};
        assert.equal(from.LockRect(0, locked, rect, 0), D3D_OK);
        blocks.forEach((block, k)=>h.write(locked.pBits + k * 8, block));
        assert.equal(from.UnlockRect(0), D3D_OK);
        assert.equal(device.UpdateTexture(from, to), D3D_OK);
    };
    /** The textures made of the program's. */
    const images = ()=>gpu.of('createTexture').filter((/** @type {any} */ { descriptor })=>
        descriptor.label === 'texture').map((/** @type {any} */ { descriptor })=>descriptor.format);
    update(null, [red, red, red, red]);
    assert.deepEqual(images(), ['astc-4x4-unorm']);
    update({ left: 4, top: 4, right: 8, bottom: 8 }, [fourth]);
    assert.deepEqual(images(), ['astc-4x4-unorm', 'bgra8unorm']);
    await h.present();
    const pass = gpu.of('beginRenderPass').find((/** @type {any} */ { descriptor })=>
        [...descriptor.colorAttachments].some(one=>one?.view?.texture?.descriptor?.label
            === 'texture'));
    assert.ok(pass, 'what it held is drawn into the new one');
    assert.deepEqual(device.diagnostics().failures, []);
    assert.deepEqual(gpu.errors, []);
    assert.equal(to.kept, false);
});

test('UpdateTexture sends each level of a new texture once', async()=>{
    const h = harness({ width: 8, height: 8 });
    const { device, gpu } = h;
    const [from, to] = [D3DPOOL.SYSTEMMEM, D3DPOOL.DEFAULT].map(pool=>{
        /** @type {{ texture?: any }} */
        const made = {};
        assert.equal(device.CreateTexture(8, 8, 4, 0, D3DFMT.A8R8G8B8, pool, made), D3D_OK);
        return made.texture;
    });
    assert.equal(device.UpdateTexture(from, to), D3D_OK);
    await h.present();
    assert.deepEqual(gpu.of('writeTexture').map((/** @type {any} */ { destination })=>
        destination.mipLevel), [0, 1, 2, 3]);
});

/** The objects alive now: records, lists and their stores, not strings, numbers or code. */
const objectsAlive = async()=>{
    const { snapshot, nodes } = await new Response(/** @type {any} */ (getHeapSnapshot())).json();
    const { node_fields: fields, node_types: types } = snapshot.meta;
    const at = fields.indexOf('type');
    const [object, array] = ['object', 'array'].map(type=>types[at].indexOf(type));
    let alive = 0;
    for (let node = at; node < nodes.length; node += fields.length)
    {
        alive += nodes[node] === object || nodes[node] === array ? 1 : 0;
    }
    return alive;
};

/**
 * How many objects more are alive after fifty frames than after two, whose draws sample one
 * texture to eight: as many draws of each in every frame, or another share in each.
 *
 * @param {boolean} changing
 */
const objectsGrown = async changing=>{
    const h = harness({ width: 8, height: 8 });
    const { device, gpu } = h;
    /** @type {{ texture?: any }} */
    const made = {};
    assert.equal(device.CreateTexture(4, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made), D3D_OK);
    // ps_2_0 of `count` samplers: dcl t0; dcl_2d sN; texld r0, t0, sN; mov oC0, r0.
    const shaders = [1, 2, 4, 8].map(count=>{
        /** @type {{ shader?: any }} */
        const shader = {};
        const stages = Array.from({ length: count }, (_, stage)=>stage);
        assert.equal(device.CreatePixelShader(Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000,
            0xb00f0000, ...stages.flatMap(stage=>[0x0200001f, 0x90000000, 0xa00f0800 + stage]),
            ...stages.flatMap(stage=>[0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800 + stage]),
            0x02000001, 0x800f0800, 0x80e40000, 0x0000ffff), shader), D3D_OK);
        stages.forEach(stage=>assert.equal(device.SetTexture(stage, made.texture), D3D_OK));
        return shader.shader;
    });
    assert.equal(device.SetFVF(FVF.XYZRHW | 1 << FVF.TEXCOUNT_SHIFT), D3D_OK);
    const triangle = new Uint8Array(3 * 24);
    const frame = async(/** @type {number} */ index)=>{
        assert.equal(device.BeginScene(), D3D_OK);
        for (let draw = 0; draw < 64; draw++)
        {
            device.SetPixelShader(shaders[changing && draw < index * 13 % 64 ? index % 4
                : draw % 4]);
            device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, 24);
        }
        assert.equal(device.EndScene(), D3D_OK);
        await h.present();
        gpu.reset();
    };
    /** @type {number[]} */
    const alive = [];
    for (let index = 0; index < 50; index++)
    {
        await frame(index);
        index === 1 || index === 49 ? alive.push(await objectsAlive()) : null;
    }
    assert.deepEqual(gpu.errors, []);
    return alive[1] - alive[0];
};

test('draws that sample now one texture and now eight keep no more objects than those that always'
    + ' sample as many', async()=>{
    await objectsGrown(true);
    // What a frame's figures are kept in, for a while, is in both.
    const [changing, steady] = [await objectsGrown(true), await objectsGrown(false)];
    assert.ok(changing < steady + 200, `${changing} and ${steady}`);
});
