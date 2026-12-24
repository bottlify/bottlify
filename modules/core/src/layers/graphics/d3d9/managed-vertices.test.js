/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A buffer's bytes lie in guest memory once, unless it is dynamic, and its copy on the GPU is
 * written from there: a seeded program that locks, writes, draws and presents must have
 * the GPU draw the vertices its memory held at each draw, on a device of its own and on
 * one played a while after the program went on. The same program over dynamic buffers,
 * which keep a copy to upload from, shows the count of copies sees one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoRoom } from '../../cache/scratch.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { D3DCLEAR, D3DFILL, D3DFMT_INDEX, D3DLOCK, D3DPT, D3DRS } from '../d3d8/constants.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { createReceiver, createSender } from '../remote/channel.js';
import { playedDirect3D, recordedDirect3D } from '../remote/direct3d.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { random } from '../remote/played-fixtures.js';
import { placeRings } from '../remote/ring.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from './constants.js';
import { commandSlot } from './commands.js';
import { createDirect3D9 } from './device.js';
import { D3DLOCK_NO_DIRTY_UPDATE } from './resources.js';

const STRIDE = 16;
/** Of the buffers' vertices: under a diffed unlock's 64 KB, past it, and between pages. */
const SIZES = [300, 6000, 1111];
const INDICES = 600;
const DYNAMIC = D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY;
/** The pools whose buffers keep no copy, unless they are dynamic. */
const ALONE = [D3DPOOL.MANAGED, D3DPOOL.DEFAULT, D3DPOOL.SYSTEMMEM];
/** A write lock's flags; what a discard leaves undefined on a dynamic buffer a managed one keeps. */
const WRITE_FLAGS = [0, 0, D3DLOCK.NOOVERWRITE, D3DLOCK.DISCARD, D3DLOCK.NOSYSLOCK,
    D3DLOCK_NO_DIRTY_UPDATE];

/** The rooms of a device whose dynamic buffers' copies on the processor are counted. */
/** @param {boolean} refused  the cache has no room for those of the program's buffers */
function countedRooms(refused){
    const rooms = deviceRooms();
    /** @type {Map<object, number>} */
    const copies = new Map();
    return { copies, services: { ...rooms, scratches: (/** @type {string} */ name)=>{
        const room = rooms.scratches(name);
        return { shown: room.shown, release: ()=>{
            copies.delete(room);
            room.release();
        }, bytes: (/** @type {number} */ length)=>{
            if (name === 'webgpu/dynamic-buffer')
            {
                if (refused && SIZES.includes(length / STRIDE))
                {
                    throw new NoRoom(name, length);
                }
                copies.set(room, length);
            }
            return room.bytes(length);
        } };
    } } };
}

/**
 * What each draw's vertices held, in the order the GPU was given the draws.
 *
 * @param {{ calls: any[] }} gpu @param {any} queue  wrapped: read as each submit lands,
 *     before anything is written over what its draws read
 * @param {boolean} ofIndices  what the draws' indices held instead
 */
function drawnBytes(gpu, queue, ofIndices){
    /** @type {string[]} */
    const drawn = [];
    let from = 0;
    /** @type {any} */
    let vertices = null;
    /** @type {any} */
    let indices = null;
    /** Whether the pipeline steps a vertex an instance: a point list, a quad a point. */
    let points = false;
    const submit = queue.submit.bind(queue);
    queue.submit = (/** @type {any} */ buffers)=>{
        submit(buffers);
        for (; from < gpu.calls.length; from++)
        {
            const call = gpu.calls[from];
            if (call.op === 'setVertexBuffer' && call.slot === 0)
            {
                vertices = call;
            }
            else if (call.op === 'setPipeline')
            {
                points = call.pipeline.descriptor.vertex.buffers[0]?.stepMode === 'instance';
            }
            else if (call.op === 'setIndexBuffer')
            {
                indices = call;
            }
            else if ((call.op === 'draw' || call.op === 'drawIndexed') && call.args[0] > 0)
            {
                const [corners, instances = 1, start = 0, base = 0] = call.args;
                if (ofIndices && call.op === 'draw')
                {
                    // Points gathered in their indices' order, a vertex an instance.
                    drawn.push(`points ${Buffer.from(vertices.buffer.bytes.buffer,
                        (vertices.offset ?? 0) + base * STRIDE, instances * STRIDE)
                        .toString('hex')}`);
                    continue;
                }
                if (ofIndices)
                {
                    drawn.push(Buffer.from(indices.buffer.bytes.buffer, (indices.offset ?? 0)
                        + start * 2, corners * 2).toString('hex'));
                    continue;
                }
                const count = points ? instances : corners;
                const first = points ? base : start;
                const named = call.op === 'drawIndexed' ? new Uint16Array(
                    indices.buffer.bytes.buffer, indices.offset ?? 0).subarray(first, first + count)
                    : Uint16Array.from({ length: count }, (_, k)=>first + k);
                const at = (vertices.offset ?? 0)
                    + (call.op === 'drawIndexed' ? base * STRIDE : 0);
                drawn.push(Array.from(named, vertex=>Buffer.from(vertices.buffer.bytes.buffer,
                    at + vertex * STRIDE, STRIDE).toString('hex')).join());
            }
        }
    };
    return drawn;
}

/**
 * The write watch of the program's own stores, as the memory layer's is: the run's table
 * (`sharedGuest`) also marks what is lent, and every lend would read as a store.
 */
function storeWatch(){
    /** @type {Map<number, number>} */
    const pages = new Map();
    let stores = 0;
    /** @param {number} at @param {number} size @param {(page: number) => void} each */
    const eachPage = (at, size, each)=>{
        for (let page = at >>> 12; page < Math.ceil((at + size) / 4096); page++)
        {
            each(page);
        }
    };
    return {
        /** @param {number} at @param {number} size */
        mark: (at, size)=>eachPage(at, size, page=>pages.set(page, ++stores)),
        watch: ()=>{
            /** @type {Map<number, number>} */
            const seen = new Map(pages);
            return { take: (/** @type {number} */ from, /** @type {number} */ bytes)=>{
                /** @type {number[]} */
                const found = [];
                eachPage(from, bytes, page=>{
                    if (pages.get(page) !== seen.get(page))
                    {
                        found.push(page);
                        seen.set(page, /** @type {number} */ (pages.get(page)));
                    }
                });
                return found;
            } };
        },
    };
}

/**
 * A device over buffers of `pool` and what a program does with them.
 *
 * @param {ReturnType<typeof random>} next @param {number} pool
 * @param {boolean} lagging  recorded, and played only at `take`
 * @param {8 | 9} [version]  Direct3D's
 * @param {{ usage?: number, ofIndices?: boolean, atDraw?: (() => void) | null,
 *     verifyDynamic?: boolean, refused?: boolean }} [made]  `refused`: as `countedRooms` has it
 *     `ofIndices`: index buffers of the same sizes, whose draws are told by their indices;
 *     `atDraw`: told each draw the played device is about to make, for a program that
 *     stores meanwhile
 */
async function program(next, pool, lagging, version = 9, { usage = 0, ofIndices = false,
    atDraw = null, verifyDynamic = false, refused = false } = {})
{
    const factory = version === 8 ? createDirect3D8 : createDirect3D9;
    /** The played device. @type {any} */
    let played = null;
    /** @param {any} options */
    const observed = options=>{
        /** @type {any} */
        const root = factory({ ...options, verifyDynamic });
        const create = root.CreateDevice;
        root.CreateDevice = (/** @type {any} */ asked, /** @type {any} */ out)=>{
            const hr = create.call(root, asked, out);
            played = out.device;
            const draw = out.device.DrawPrimitive;
            out.device.DrawPrimitive = (/** @type {number[]} */ ...args)=>{
                atDraw?.();
                return draw.apply(out.device, args);
            };
            return hr;
        };
        return root;
    };
    const shared = await sharedGuest({ ramBytes: 4 << 20 });
    const { ram } = shared;
    const gpu = createFakeDevice();
    const { copies, services: rooms } = countedRooms(refused);
    const drawn = drawnBytes(gpu, gpu.queue, ofIndices);
    let heap = 0x10000;
    const services = { ...rooms, guest: shared.guest, watchWrites: shared.watchWrites,
        backend: createBackend({ scratches: rooms.scratches, device: gpu.device,
            queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        allocate: (/** @type {number} */ bytes)=>{
            const at = heap;
            heap += (bytes + 0xfff) & ~0xfff;
            return at;
        } };
    const stored = storeWatch();
    let take = ()=>{};
    let close = ()=>{};
    let lentBytes = ()=>0;
    /** The calls that waited for the played side. */
    let fences = 0;
    /** @type {any} */
    let d3d;
    if (lagging)
    {
        const rings = placeRings(shared.run);
        const receiver = createReceiver({ rings, run: shared.run, played: playedDirect3D(
            observed, { ...services, borrower: shared.borrower,
                writeBack: shared.raw.setBytes }) });
        const sender = createSender({ rings, run: shared.run, lending: shared.lent,
            whileFull: ()=>receiver.take() });
        take = ()=>{
            sender.flush();
            receiver.take();
        };
        const { fence } = sender;
        sender.fence = ()=>{
            fences++;
            fence();
        };
        lentBytes = ()=>Object.values(sender.lentBy()).reduce((sum, bytes)=>sum + bytes, 0);
        close = ()=>{
            sender.close();
            receiver.close();
            shared.borrower.close();
        };
        d3d = recordedDirect3D(factory, { ...services, holdPages: shared.holdPages,
            watchWrites: stored.watch }, sender);
    }
    else
    {
        d3d = factory(services);
    }
    const ok = (/** @type {number} */ hr)=>assert.equal(hr, D3D_OK);
    /** @type {any} */
    const made = {};
    const parameters = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: D3DFMT.X8R8G8B8 };
    ok(d3d.CreateDevice(parameters, made));
    const device = made.device;
    /** @param {any} buffer @param {number} from @param {number} size @param {number} [flags] */
    const lock = (buffer, from, size, flags = 0)=>{
        /** @type {{ pBits?: number }} */
        const out = {};
        ok(buffer.Lock(from, size, out, flags));
        return /** @type {number} */ (out.pBits);
    };
    let fill = 0;
    /** The program stores `size` bytes no other store of its made. @param {number} at @param {number} size */
    const store = (at, size)=>{
        // A device played behind is told of a store by its lend alone: the run's table, which
        // the fixture's `writing` marks too, is the one it reads those from.
        (lagging ? shared.holds : shared).writing(at, size);
        stored.mark(at, size);
        for (let k = at; k < at + size; k++)
        {
            // The low byte of one count, then the high one of the same.
            ram[k] = (k & 1) === 0 ? ++fill : fill >>> 8;
        }
    };
    /** @type {any[]} */
    const buffers = [];
    for (const count of SIZES)
    {
        ok(ofIndices
            ? device.CreateIndexBuffer(count * STRIDE, usage, D3DFMT_INDEX.INDEX16, pool, made)
            : device.CreateVertexBuffer(count * STRIDE, usage, 0, pool, made));
        store(lock(made.buffer, 0, 0), count * STRIDE);
        ok(made.buffer.Unlock());
        buffers.push(made.buffer);
    }
    ok(device.CreateIndexBuffer(INDICES * 2, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, made));
    const indexed = made.buffer;
    const at = lock(indexed, 0, 0);
    shared.writing(at, INDICES * 2);
    const order = Uint16Array.from({ length: INDICES }, ()=>next.below(200));
    ram.set(new Uint8Array(order.buffer), at);
    ok(indexed.Unlock());
    /** A scene begun with the states its draws take, which a Reset sets back. */
    const begin = ()=>{
        const fvf = FVF.XYZ | FVF.DIFFUSE;
        ok(version === 8 ? device.SetVertexShader(fvf) : device.SetFVF(fvf));
        ok(version === 8 ? device.SetIndices(indexed, 0) : device.SetIndices(indexed));
        ok(device.SetRenderState(D3DRS.LIGHTING, 0));
        ok(device.BeginScene());
    };
    begin();
    /** What the program's memory held of each draw's vertices as it drew. @type {string[]} */
    const wanted = [];
    /**
     * @param {any} buffer @param {number} offset @param {number} first  in vertices
     * @param {number} primitives @param {number} [start]  the first index, of an indexed draw
     * @param {number} [type]
     */
    const draw = (buffer, offset, first, primitives, start = -1, type = D3DPT.TRIANGLELIST)=>{
        const byIndex = start >= 0;
        if (version === 8)
        {
            // Direct3D 8 has no stream offset, and its base vertex is set with the indices.
            first += offset;
            offset = 0;
            ok(device.SetStreamSource(0, buffer, STRIDE));
            ok(device.SetIndices(indexed, first));
        }
        else
        {
            ok(device.SetStreamSource(0, buffer, offset * STRIDE, STRIDE));
        }
        ok(byIndex ? version === 8
            ? device.DrawIndexedPrimitive(type, 0, 200, start, primitives)
            : device.DrawIndexedPrimitive(type, first, 0, 200, start, primitives)
            : device.DrawPrimitive(type, first, primitives));
        const vertices = type === D3DPT.POINTLIST ? primitives : primitives * 3;
        wanted.push(Array.from({ length: vertices }, (_, k)=>{
            const vertex = offset + first + (byIndex ? order[start + k] : k);
            return Buffer.from(ram.buffer, ram.byteOffset + buffer.base + vertex * STRIDE, STRIDE)
                .toString('hex');
        }).join());
    };
    /** The vertices of the draws told by their indices, which name any of them. */
    const behind = (()=>{
        ok(device.CreateVertexBuffer(STRIDE, 0, 0, D3DPOOL.MANAGED, made));
        return made.buffer;
    })();
    /** A draw through the first indices of a buffer of them. @param {any} buffer @param {number} count */
    const drawThrough = (buffer, count)=>{
        ok(device.SetStreamSource(0, behind, 0, STRIDE));
        ok(device.SetIndices(buffer));
        ok(device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 0, 1, 0, count / 3));
        wanted.push(Buffer.from(ram.buffer, ram.byteOffset + buffer.base, count * 2)
            .toString('hex'));
    };
    /**
     * Draws the device's command ring carried, one call of the played side: triangles, or
     * indexed points the processor gathers.
     *
     * @param {[buffer: any, first: number, count: number, points?: boolean][]} draws
     */
    const drawRun = draws=>{
        /** @type {number[]} */
        const records = [];
        const objects = [];
        const record = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            void records.push(commandSlot(name), (2 + args.length) * 4, ...args);
        for (const [buffer, first, count, points] of draws)
        {
            record('SetStreamSource', 0, buffer.base, 0, STRIDE);
            objects.push(buffer);
            if (points)
            {
                record('DrawIndexedPrimitive', D3DPT.POINTLIST, first, 0, 200, 0, count);
            }
            else
            {
                record('DrawPrimitive', D3DPT.TRIANGLELIST, first, count / 3);
            }
            wanted.push(Array.from({ length: count }, (_, k)=>Buffer.from(ram.buffer,
                ram.byteOffset + buffer.base + (first + (points ? order[k] : k)) * STRIDE, STRIDE)
                .toString('hex')).join());
        }
        assert.equal(device.commands(new Uint8Array(new Uint32Array(records).buffer), objects),
            draws.length * 2);
    };
    return { device, drawRun, parameters, order, ram, lentBytes: ()=>lentBytes(),
        fences: ()=>fences, buffers, ok, lock, store, draw, drawThrough, begin, take: ()=>take(),
        /** What the probe of a device played later found (`verifyDynamic`). */
        probed: ()=>played.diagnostics().verifyDynamic,
        /** The last frame shown: what each draw read, and the copies its buffers kept. */
        finish: async()=>{
            ok(device.EndScene());
            const shown = device.Present();
            take();
            await shown;
            await device.idle?.();
            close();
            assert.deepEqual(gpu.errors, []);
            return { drawn, wanted, kept: [...copies.values()] };
        } };
}

/**
 * One seeded program over buffers of `pool`.
 *
 * @param {number} seed @param {number} pool
 * @param {{ lagging: boolean, points: boolean, version: 8 | 9, usage?: number,
 *     refused?: boolean }} how
 *     `points`: some draws are indexed point lists, whose vertices the processor gathers
 */
async function run(seed, pool, { lagging, points, version, usage = 0, refused = false }){
    const next = random(seed);
    const { device, buffers, ok, lock, store, draw, take, finish } =
        await program(next, pool, lagging, version, { usage, refused });
    /** @param {any} buffer @param {number} count */
    const drawSome = (buffer, count)=>{
        ok(device.SetRenderState(D3DRS.FILLMODE, next.pick([D3DFILL.SOLID, D3DFILL.POINT])));
        const gathered = points && next.below(3) === 0;
        draw(buffer, next.below(3), next.below(count - 210), 1 + next.below(9),
            gathered || next.below(2) === 0 ? next.below(100) * 3 : -1,
            gathered ? D3DPT.POINTLIST : D3DPT.TRIANGLELIST);
    };
    for (let step = 0; step < 120; step++)
    {
        const which = next.below(SIZES.length);
        const buffer = buffers[which];
        const count = SIZES[which];
        const does = next.below(10);
        if (does < 4)
        {
            const first = next.below(count);
            // Now and then from and to the middle of a word, which the queue takes whole.
            const skew = next.below(2) * next.below(4);
            const size = next.below(4) === 0 ? 0
                : (1 + next.below(count - first)) * STRIDE - skew - next.below(2) * skew;
            const from = size === 0 ? 0 : first * STRIDE + skew;
            if (next.below(5) === 0)
            {
                lock(buffer, from, size, D3DLOCK.READONLY);
                if (next.below(2) === 0)
                {
                    // One to write inside it, the same bytes or more.
                    store(lock(buffer, next.pick([from, 0]), size), STRIDE);
                    ok(buffer.Unlock());
                }
                ok(buffer.Unlock());
                continue;
            }
            const bits = lock(buffer, from, size, next.pick(WRITE_FLAGS));
            const room = size || count * STRIDE;
            // Some of the lock's range, in two places: what lies between was not written.
            store(bits, Math.min(room, next.below(3) * STRIDE));
            store(bits + room - Math.min(room, STRIDE), Math.min(room, STRIDE));
            const during = next.below(4);
            if (during === 0)
            {
                // Another buffer locked and let go meanwhile, larger or smaller.
                const other = (which + 1) % SIZES.length;
                store(lock(buffers[other], 0, 0), STRIDE * 5);
                ok(buffers[other].Unlock());
            }
            else if (during === 1)
            {
                // Drawn while locked, which Direct3D 9 does not allow and drivers draw.
                drawSome(buffer, count);
                store(bits, STRIDE);
                drawSome(buffer, count);
            }
            else if (during === 2)
            {
                store(lock(buffer, 0, STRIDE * 2), STRIDE * 2);
                ok(buffer.Unlock());
            }
            ok(buffer.Unlock());
        }
        else if (does < 9)
        {
            drawSome(buffer, count);
        }
        else
        {
            ok(device.EndScene());
            device.Present();
            await Promise.resolve();
            ok(device.BeginScene());
            ok(device.Clear(0, null, D3DCLEAR.TARGET, step, 1, 0));
        }
        if (next.below(6) === 0)
        {
            take();
        }
    }
    return finish();
}

test('a managed buffer\'s unlock sends none of what lies between the parts written, which the'
    + ' program may have gone on to write', async()=>{
    const { buffers, ok, lock, store, draw, take, finish } =
        await program(random(1), D3DPOOL.MANAGED, true);
    const large = buffers[1];
    const page = 4096;
    const middle = 5 * page / STRIDE;
    take();
    const bits = lock(large, 0, 0);
    store(bits, page);
    store(bits + 10 * page, page);
    ok(large.Unlock());
    draw(large, 0, middle, 4);
    store(lock(large, 5 * page, page), page);
    ok(large.Unlock());
    draw(large, 0, middle, 4);
    const { drawn, wanted } = await finish();
    assert.notEqual(wanted[0], wanted[1]);
    assert.deepEqual(drawn, wanted);
});

/**
 * What a program locked and wrote, its draw, and what it went on to write before a device
 * played behind it read anything: each case is one an unlock read bytes nothing had lent it.
 *
 * @type {Record<string, (p: Awaited<ReturnType<typeof program>>, buffer: any) => void>}
 */
const WENT_ON = {
    'two locks, let go of one after the other': ({ ok, lock, store }, buffer)=>{
        store(lock(buffer, 0, 0), 256);
        store(lock(buffer, 0, 64), 64);
        ok(buffer.Unlock());
        ok(buffer.Unlock());
    },
    'a lock to read inside one to write': ({ ok, lock, store }, buffer)=>{
        store(lock(buffer, 0, 0), 256);
        lock(buffer, 0, 0, D3DLOCK.READONLY);
        ok(buffer.Unlock());
        ok(buffer.Unlock());
    },
    'a lock to write inside one to read': ({ ok, lock, store }, buffer)=>{
        lock(buffer, 0, 0, D3DLOCK.READONLY);
        store(lock(buffer, 0, 256), 256);
        ok(buffer.Unlock());
        ok(buffer.Unlock());
    },
    'a page sent in part before': ({ ok, lock, store, take }, buffer)=>{
        store(lock(buffer, 0, 128), 128);
        ok(buffer.Unlock());
        take();
        lock(buffer, 0, 0);
        ok(buffer.Unlock());
    },
    'a page sent in part, then locked to read': ({ ok, lock, store, take }, buffer)=>{
        store(lock(buffer, 0, 128), 128);
        ok(buffer.Unlock());
        lock(buffer, 0, 0, D3DLOCK.READONLY);
        ok(buffer.Unlock());
        take();
        lock(buffer, 0, 0);
        ok(buffer.Unlock());
    },
    'a page locked and not written': ({ ok, lock }, buffer)=>{
        lock(buffer, 0, 0);
        ok(buffer.Unlock());
    },
    'the middle of a word': ({ ok, lock, store }, buffer)=>{
        store(lock(buffer, 5, 123), 123);
        ok(buffer.Unlock());
    },
};

/** Every kind of buffer an unlock sends, two sizes of each. */
const KINDS = Object.entries({
    managed: { pool: D3DPOOL.MANAGED },
    default: { pool: D3DPOOL.DEFAULT },
    system: { pool: D3DPOOL.SYSTEMMEM },
    dynamic: { pool: D3DPOOL.DEFAULT, usage: DYNAMIC },
}).flatMap(([kind, made])=>[false, true].flatMap(ofIndices=>[0, 1].map(which=>
    ({ kind: `${kind} ${ofIndices ? 'index' : 'vertex'}`, usage: 0, ...made, ofIndices, which }))));

for (const [name, write] of Object.entries(WENT_ON))
{
    for (const { kind, pool, usage, ofIndices, which } of KINDS)
    {
        test(`a ${kind} buffer of ${SIZES[which] * STRIDE} bytes, ${name}, is drawn as it was at`
            + ' the draw', async()=>{
            const made = await program(random(3), pool, true, 9, { usage, ofIndices });
            const { buffers, ok, lock, store, draw, drawThrough, take, finish } = made;
            const buffer = buffers[which];
            // The first 240 bytes, as vertices or as indices.
            const drawFirst = ()=>(ofIndices ? drawThrough(buffer, 120) : draw(buffer, 0, 0, 5));
            take();
            write(made, buffer);
            drawFirst();
            store(lock(buffer, 0, 5), 5);
            ok(buffer.Unlock());
            store(lock(buffer, 16, 240), 240);
            ok(buffer.Unlock());
            drawFirst();
            const { drawn, wanted } = await finish();
            assert.equal(drawn.length, 2);
            assert.deepEqual(drawn, wanted);
        });
    }
}

/**
 * Draws from a buffer the program still holds locked, which Direct3D does not allow and
 * drivers draw from the memory the lock handed out: `drawFirst` draws the first 240 bytes.
 *
 * @type {Record<string, (p: Awaited<ReturnType<typeof program>>, buffer: any,
 *     drawFirst: () => void) => void>}
 */
const HELD = {
    'drawn while locked and written again inside the lock': (p, buffer, drawFirst)=>{
        const { ok, lock, store } = p;
        const bits = lock(buffer, 0, 0);
        store(bits, 256);
        drawFirst();
        store(bits + 32, 64);
        drawFirst();
        drawFirst();
        ok(buffer.Unlock());
        drawFirst();
    },
    'drawn before the lock, and in it before and after a write': (p, buffer, drawFirst)=>{
        const { ok, lock, store } = p;
        drawFirst();
        const bits = lock(buffer, 0, 256);
        drawFirst();
        store(bits, 240);
        drawFirst();
        ok(buffer.Unlock());
        store(lock(buffer, 0, 256), 256);
        ok(buffer.Unlock());
        drawFirst();
    },
    'drawn in part from what is locked and in part from what is not': (p, buffer, drawFirst)=>{
        const { ok, lock, store } = p;
        const bits = lock(buffer, 100, 60);
        store(bits, 60);
        drawFirst();
        store(bits, 30);
        drawFirst();
        ok(buffer.Unlock());
    },
    'drawn inside a lock within a lock': (p, buffer, drawFirst)=>{
        const { ok, lock, store } = p;
        const outer = lock(buffer, 0, 0);
        store(outer, 256);
        const inner = lock(buffer, 64, 64);
        store(inner, 64);
        drawFirst();
        ok(buffer.Unlock());
        store(outer + 16, 64);
        drawFirst();
        ok(buffer.Unlock());
        drawFirst();
    },
};

for (const [name, does] of Object.entries(HELD))
{
    for (const { kind, pool, usage, ofIndices, which } of KINDS)
    {
        for (const lagging of [false, true])
        {
            test(`a ${kind} buffer of ${SIZES[which] * STRIDE} bytes ${name} shows each draw what`
                + ` memory held at it, ${lagging ? 'played later' : 'drawn at once'}`, async()=>{
                const made = await program(random(5), pool, lagging, 9, { usage, ofIndices });
                const { buffers, ok, lock, store, draw, drawThrough, take, finish } = made;
                const buffer = buffers[which];
                take();
                does(made, buffer, ()=>(ofIndices ? drawThrough(buffer, 120)
                    : draw(buffer, 0, 0, 5)));
                // What the program goes on to write, before a device played later has read.
                store(lock(buffer, 0, 0), 256);
                ok(buffer.Unlock());
                const { drawn, wanted } = await finish();
                assert.deepEqual(drawn, wanted);
            });
        }
    }
}

for (const version of /** @type {const} */ ([8, 9]))
{
    test(`Direct3D ${version}: dynamic vertex buffers played after the program went on draw what`
        + ' memory held', async()=>{
        // The last three drew a vertex of a later store, read with a range its draw declared
        // and its indices did not name.
        for (const seed of [1, 2, 3, 4, 5, 6, 9, 132, 234])
        {
            const { drawn, wanted } = await run(seed, D3DPOOL.DEFAULT,
                { lagging: true, points: false, version, usage: DYNAMIC });
            assert.deepEqual(drawn, wanted, `seed ${seed}`);
        }
    });

    test(`Direct3D ${version}: an indexed draw played later reads the vertices its indices name,`
        + ' not those it declares', async()=>{
        const { buffers: [buffer], order, ok, lock, store, draw, take, finish } =
            await program(random(6), D3DPOOL.DEFAULT, true, version, { usage: DYNAMIC });
        take();
        const start = Array.from({ length: 199 }, (_, k)=>k * 3).find(at=>
            Math.max(...order.subarray(at, at + 3)) < 150) ?? 0;
        draw(buffer, 0, 180, 5);
        // Stored with no lock, as a dynamic buffer may be: sent with the draw that reads it.
        store(buffer.base + order[start] * STRIDE, STRIDE);
        draw(buffer, 0, 0, 1, start);
        store(lock(buffer, 180 * STRIDE, 15 * STRIDE), 15 * STRIDE);
        ok(buffer.Unlock());
        draw(buffer, 0, 180, 5);
        const { drawn, wanted } = await finish();
        assert.deepEqual(drawn, wanted);
    });
}

test('a buffer moved between its storages draws what each holds, with none of it written again',
    async()=>{
        for (const which of [0, 1])
        {
            const { buffers, ok, lock, store, draw, take, finish } =
                await program(random(8), D3DPOOL.DEFAULT, true, 9, { usage: DYNAMIC });
            const buffer = buffers[which];
            take();
            const first = buffer.base;
            draw(buffer, 0, 0, 9);
            const second = buffer.AddStorage();
            assert.notEqual(second, 0);
            ok(buffer.Rename(second));
            store(lock(buffer, 0, 0), SIZES[which] * STRIDE);
            ok(buffer.Unlock());
            draw(buffer, 0, 0, 9);
            for (const storage of [first, second, first])
            {
                // Back on one the played side was sent all of before its copy moved on.
                ok(buffer.Rename(storage));
                draw(buffer, 0, 0, 3);
                draw(buffer, 0, 6, 9);
                take();
            }
            const { drawn, wanted } = await finish();
            assert.deepEqual(drawn, wanted);
        }
    });

for (const lagging of [true, false])
{
    test(`a buffer going round its storages at random draws what each holds, the device ${
        lagging ? 'played behind' : 'drawing itself'}`, async()=>{
        for (let seed = 1; seed <= 12; seed++)
        {
            const next = random(seed);
            const { buffers: [buffer], ok, store, draw, take, finish } =
                await program(next, D3DPOOL.DEFAULT, lagging, 9, { usage: DYNAMIC });
            const vertices = SIZES[0];
            const storages = [buffer.base, buffer.AddStorage(), buffer.AddStorage()];
            storages.slice(1).forEach(storage=>store(storage, vertices * STRIDE));
            for (let step = 0; step < 40; step++)
            {
                const storage = storages[next.below(3)];
                const from = next.below(vertices);
                if (next.below(3) > 0)
                {
                    // As the guest's DISCARD: written first, and the buffer put on it after.
                    store(storage + from * STRIDE, (1 + next.below(vertices - from)) * STRIDE);
                }
                ok(buffer.Rename(storage));
                for (let draws = next.below(3); draws >= 0; draws--)
                {
                    const first = next.below(vertices - 3);
                    draw(buffer, 0, first, 1 + next.below(Math.floor((vertices - first) / 3)));
                }
                next.below(4) === 0 && take();
            }
            const { drawn, wanted } = await finish();
            assert.deepEqual(drawn, wanted, `seed ${seed}`);
        }
    });
}

test('bytes brought to a draw that is not drawn are there for the next that reads them', async()=>{
    const { device, buffers: [buffer], ok, store, draw, take, finish } =
        await program(random(9), D3DPOOL.DEFAULT, true, 9, { usage: DYNAMIC });
    take();
    store(buffer.base, 240);
    // A stride shorter than a vertex: accepted, and nothing is drawn.
    ok(device.SetStreamSource(0, buffer, 0, 8));
    ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 10));
    take();
    draw(buffer, 0, 0, 5);
    const { drawn, wanted } = await finish();
    assert.deepEqual(drawn, wanted);
});

test('a range of a page sent in part is lent alone, and nothing sent before with it', async()=>{
    for (const { pool, usage } of [{ pool: D3DPOOL.DEFAULT, usage: DYNAMIC },
        { pool: D3DPOOL.MANAGED, usage: 0 }])
    {
        const { buffers: [buffer], ok, lock, store, draw, take, finish, lentBytes } =
            await program(random(7), pool, true, 9, { usage });
        take();
        const before = lentBytes();
        // Stored once: the engine's watch says of a page only that it was written.
        store(buffer.base, 2400);
        for (let reach = 240; reach <= 2400; reach += 240)
        {
            // Each reaches all the ones before did, and 240 bytes more.
            if (usage === 0)
            {
                lock(buffer, 0, reach);
                ok(buffer.Unlock());
            }
            draw(buffer, 0, 0, reach / STRIDE / 3);
        }
        const lent = lentBytes() - before;
        const { drawn, wanted } = await finish();
        assert.equal(lent, 2400);
        assert.deepEqual(drawn, wanted);
    }
});

test('an indexed point list draws the vertices of its draw, though its buffer was'
    + ' written again before a device played later gathered them', async()=>{
    for (const [lagging, pool] of [true, false].flatMap(later=>ALONE.map(one=>
        /** @type {const} */ ([later, one]))))
    {
        const { buffers: [buffer], ok, lock, store, draw, take, finish } =
            await program(random(4), pool, lagging);
        take();
        draw(buffer, 0, 0, 9, 0, D3DPT.POINTLIST);
        store(lock(buffer, 0, 0), SIZES[0] * STRIDE);
        ok(buffer.Unlock());
        draw(buffer, 0, 0, 9, 0, D3DPT.POINTLIST);
        const { drawn, wanted } = await finish();
        assert.notEqual(wanted[0], wanted[1]);
        assert.deepEqual(drawn, wanted);
    }
});

/**
 * What the GPU is given of draws of every type, fill and shading through index buffers of
 * `pool`, which the program writes before each and goes on to write after.
 *
 * @param {number} seed @param {number} pool @param {boolean} lagging @param {8 | 9} version
 * @param {number} [usage]
 */
async function throughIndices(seed, pool, lagging, version, usage = 0){
    const next = random(seed);
    const { device, buffers, ok, ram, lock, store, take, finish } =
        await program(next, pool, lagging, version, { usage, ofIndices: true });
    /** @type {any} */
    const made = {};
    ok(device.CreateVertexBuffer(300 * STRIDE, 0, 0, pool, made));
    const vertices = made.buffer;
    store(lock(vertices, 0, 0), 300 * STRIDE);
    ok(vertices.Unlock());
    ok(version === 8 ? device.SetStreamSource(0, vertices, STRIDE)
        : device.SetStreamSource(0, vertices, 0, STRIDE));
    for (let step = 0; step < 80; step++)
    {
        const buffer = next.pick(buffers);
        const first = next.below(100);
        const at = lock(buffer, first * 2, 240);
        store(at, 240);
        for (let k = 0; k < 120; k++)
        {
            // Direct3D draws the restart value as a vertex.
            const index = next.below(100) === 0 ? 0xffff : next.below(300);
            ram[at + k * 2] = index;
            ram[at + k * 2 + 1] = index >>> 8;
        }
        ok(buffer.Unlock());
        for (let n = next.below(3); n >= 0; n--)
        {
            const type = next.pick([D3DPT.POINTLIST, D3DPT.LINELIST, D3DPT.LINESTRIP,
                D3DPT.TRIANGLELIST, D3DPT.TRIANGLESTRIP, D3DPT.TRIANGLEFAN]);
            ok(device.SetRenderState(D3DRS.FILLMODE,
                next.pick([D3DFILL.SOLID, D3DFILL.SOLID, D3DFILL.WIREFRAME, D3DFILL.POINT])));
            ok(device.SetRenderState(D3DRS.SHADEMODE, 1 + next.below(2)));
            const start = first + next.below(60);
            const primitives = 1 + next.below(15);
            ok(version === 8 ? device.SetIndices(buffer, 0) : device.SetIndices(buffer));
            ok(version === 8 ? device.DrawIndexedPrimitive(type, 0, 300, start, primitives)
                : device.DrawIndexedPrimitive(type, 0, 0, 300, start, primitives));
        }
        if (next.below(4) === 0)
        {
            store(lock(vertices, next.below(280) * STRIDE, 320), 320);
            ok(vertices.Unlock());
        }
        if (next.below(7) === 0)
        {
            take();
        }
    }
    const { drawn, kept } = await finish();
    return { drawn, kept };
}

for (const version of /** @type {const} */ ([8, 9]))
{
    test(`Direct3D ${version}: draws of every kind through index buffers not dynamic give the GPU`
        + ' what those through buffers with a copy do, and keep none', async()=>{
        for (const seed of [1, 2, 3, 4])
        {
            for (const lagging of [false, true])
            {
                const copied = await throughIndices(seed, D3DPOOL.DEFAULT, false, version,
                    DYNAMIC);
                assert.ok(copied.drawn.some(one=>one.startsWith('points')), 'points');
                assert.ok(copied.drawn.some(one=>!one.startsWith('points')
                    && /^(.{4})*ffff/.test(one)), 'restart values');
                const alone = await throughIndices(seed, ALONE[seed % ALONE.length], lagging,
                    version);
                // The first that differs, not a diff of thousands of vertices.
                const other = copied.drawn.findIndex((one, k)=>one !== alone.drawn[k]);
                assert.equal(other, -1, `seed ${seed}, played later ${lagging}: `
                    + `${alone.drawn[other]} for ${copied.drawn[other]}`.slice(0, 400));
                assert.equal(alone.drawn.length, copied.drawn.length);
                for (const count of SIZES)
                {
                    assert.ok(copied.kept.includes(count * STRIDE));
                    assert.ok(!alone.kept.includes(count * STRIDE),
                        `an index buffer of ${count * STRIDE} bytes keeps a copy`);
                }
            }
        }
    });
}

test('a strip through an index buffer not dynamic that names WebGPU\'s restart value, written again'
    + ' before a device played later draws it, draws the indices of its draw', async()=>{
    for (const [lagging, pool] of [true, false].flatMap(later=>ALONE.map(one=>
        /** @type {const} */ ([later, one]))))
    {
        const { device, buffers: [buffer], ok, ram, lock, store, take, fences, finish } =
            await program(random(4), pool, lagging, 9, { ofIndices: true });
        take();
        /** @type {any} */
        const made = {};
        ok(device.CreateVertexBuffer(8 * STRIDE, 0, 0, D3DPOOL.MANAGED, made));
        ok(device.SetStreamSource(0, made.buffer, 0, STRIDE));
        ok(device.SetIndices(buffer));
        /** @param {number[]} indices */
        const write = indices=>{
            const at = lock(buffer, 0, 6);
            store(at, 6);
            ram.set(new Uint8Array(Uint16Array.from(indices).buffer), at);
            ok(buffer.Unlock());
        };
        write([1, 0xffff, 2]);
        ok(device.DrawIndexedPrimitive(D3DPT.TRIANGLESTRIP, 0, 0, 3, 0, 1));
        assert.equal(fences(), 0, 'nothing waits before the lock');
        store(lock(buffer, 6, 6), 6);
        ok(buffer.Unlock());
        assert.equal(fences(), 0, 'a lock of other indices waits for nothing');
        write([4, 5, 6]);
        assert.equal(fences(), lagging ? 1 : 0, 'the lock waited for the strip');
        ok(device.DrawIndexedPrimitive(D3DPT.TRIANGLESTRIP, 0, 0, 3, 0, 1));
        write([7, 5, 6]);
        assert.equal(fences(), lagging ? 1 : 0, 'one without the value waits for nothing');
        // Drawn while the lock is held: what is stored in it after is not the draw's.
        const held = lock(buffer, 0, 6);
        store(held, 6);
        ram.set(new Uint8Array(Uint16Array.of(3, 0xffff, 8).buffer), held);
        ok(device.DrawIndexedPrimitive(D3DPT.TRIANGLESTRIP, 0, 0, 3, 0, 1));
        store(held, 6);
        ok(buffer.Unlock());
        const { drawn } = await finish();
        assert.deepEqual(drawn, ['0100ffff0200', '040005000600', '0300ffff0800']);
    }
});

test('managed vertex buffers draw what they held after a Reset and an eviction, with no lock'
    + ' between', async()=>{
    const { device, parameters, buffers, ok, lock, store, draw, begin, finish } =
        await program(random(2), D3DPOOL.MANAGED, false);
    const [buffer] = buffers;
    draw(buffer, 0, 3, 5);
    ok(device.EndScene());
    await device.Present();
    ok(device.Reset({ ...parameters, backBufferWidth: 32 }));
    begin();
    draw(buffer, 0, 3, 5);
    ok(device.EvictManagedResources());
    draw(buffer, 0, 30, 5);
    store(lock(buffer, 0, 0), 40 * STRIDE);
    ok(buffer.Unlock());
    draw(buffer, 0, 30, 5);
    const { drawn, wanted } = await finish();
    assert.equal(drawn.length, 4);
    assert.deepEqual(drawn, wanted);
});

test('default buffers let go of for a Reset and made anew after it draw what they hold, played'
    + ' later or at once', async()=>{
    for (const lagging of [true, false])
    {
        const { device, parameters, buffers, ok, lock, store, draw, begin, take, finish } =
            await program(random(2), D3DPOOL.DEFAULT, lagging);
        draw(buffers[0], 0, 3, 5);
        ok(device.EndScene());
        const shown = device.Present();
        take();
        await shown;
        ok(device.SetStreamSource(0, null, 0, 0));
        buffers.forEach(buffer=>assert.equal(buffer.release(), 0));
        ok(device.Reset({ ...parameters, backBufferWidth: 32 }));
        begin();
        /** @type {any} */
        const made = {};
        ok(device.CreateVertexBuffer(SIZES[0] * STRIDE, 0, 0, D3DPOOL.DEFAULT, made));
        store(lock(made.buffer, 0, 0), SIZES[0] * STRIDE);
        ok(made.buffer.Unlock());
        draw(made.buffer, 0, 3, 5);
        const { drawn, wanted } = await finish();
        assert.equal(drawn.length, 2);
        assert.deepEqual(drawn, wanted);
    }
});

for (const version of /** @type {const} */ ([8, 9]))
{
    for (const lagging of [false, true])
    {
        test(`Direct3D ${version}: vertex buffers not dynamic draw what memory held with no copy of`
            + ` their bytes, ${lagging ? 'played after the program went on' : 'drawn at once'}`,
        async()=>{
            for (const seed of [1, 2, 3, 4, 5, 6])
            {
                const how = { lagging, points: true, version };
                const kept = await run(seed, D3DPOOL.DEFAULT, { ...how, usage: DYNAMIC });
                assert.deepEqual(kept.drawn, kept.wanted, `seed ${seed}: dynamic`);
                assert.ok(SIZES.every(count=>kept.kept.includes(count * STRIDE)),
                    'a dynamic buffer keeps a copy');
                const refused = await run(seed, D3DPOOL.DEFAULT, { ...how, usage: DYNAMIC,
                    refused: true });
                assert.deepEqual(refused.drawn, refused.wanted,
                    `seed ${seed}: dynamic, with no room for its copy`);
                for (const pool of ALONE)
                {
                    const { drawn, wanted, kept: copies } = await run(seed, pool, how);
                    assert.ok(drawn.length > 40, `seed ${seed}: ${drawn.length} draws`);
                    assert.deepEqual(drawn, wanted, `seed ${seed}, pool ${pool}`);
                    assert.ok(!SIZES.some(count=>copies.includes(count * STRIDE)),
                        `seed ${seed}: a buffer of pool ${pool} keeps a copy`);
                }
            }
        });
    }
}

test('a store to a dynamic buffer or a texture drawn earlier in the run being played waits for'
    + ' nothing, and each draw reads what memory held at it', async()=>{
    let played = 0;
    let during = ()=>{};
    const { device, buffers: [first, second], ok, store, drawRun, take, finish } =
        await program(random(21), D3DPOOL.DEFAULT, true, 9, { usage: DYNAMIC, atDraw: ()=>{
            if (++played === 2)
            {
                during();
            }
        } });
    /** @type {any} */
    const made = {};
    ok(device.CreateTexture(16, 16, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made));
    const { texture } = made;
    /** @type {any} */
    const out = {};
    ok(texture.LockRect(0, out, null, 0));
    const texels = out.pBits ?? out.locked?.pBits;
    store(texels, 16 * 16 * 4);
    ok(texture.UnlockRect(0));
    ok(device.SetTexture(0, texture));
    take();
    store(first.base, 960);
    store(second.base, 960);
    /** @type {unknown} */
    let waited = null;
    // Read by this thread, which stores too: a store that waits times out.
    during = ()=>{
        try
        {
            store(first.base, 960);
            store(texels, 16 * 16 * 4);
        }
        catch (e){
            waited = e;
        }
    };
    drawRun([[first, 0, 30], [second, 0, 30], [first, 6, 30]]);
    take();
    const { drawn, wanted } = await finish();
    assert.equal(waited, null);
    assert.equal(played, 3);
    assert.deepEqual(drawn, wanted);
});

for (const { managed, verifyDynamic } of [{ managed: true, verifyDynamic: false },
    { managed: false, verifyDynamic: false }, { managed: false, verifyDynamic: true }])
{
    test(`points the processor gathers from a ${managed ? 'managed buffer still locked'
        : 'dynamic buffer'}, after a draw of the same run read it for the GPU, hold what memory`
        + ` held at the run${verifyDynamic ? ', and the probe finds no byte stale' : ''}`,
    async()=>{
        const { buffers: [buffer], ok, lock, store, drawRun, take, finish, probed } =
            await program(random(22), managed ? D3DPOOL.MANAGED : D3DPOOL.DEFAULT, true, 9,
                { usage: managed ? 0 : DYNAMIC, verifyDynamic });
        take();
        const bits = managed ? lock(buffer, 0, 0) : buffer.base;
        store(bits, 4800);
        drawRun([[buffer, 0, 210], [buffer, 10, 40, true], [buffer, 20, 30]]);
        store(bits, 4800);
        take();
        if (managed)
        {
            ok(buffer.Unlock());
        }
        const { drawn, wanted } = await finish();
        assert.deepEqual(drawn, wanted);
        if (verifyDynamic)
        {
            const { ranges, copyStale } = probed();
            assert.deepEqual([ranges > 0, copyStale], [true, 0]);
        }
    });
}

/** Ring draws whose buffers the processor reads where they are played. */
const READ_BY_PROCESSOR = /** @type {const} */ ([
    ['points', D3DPT.POINTLIST, D3DFILL.SOLID, 1], ['a fan', D3DPT.TRIANGLEFAN, D3DFILL.SOLID, 1],
    ['a strip', D3DPT.TRIANGLESTRIP, D3DFILL.SOLID, 1],
    ['a flat strip', D3DPT.TRIANGLESTRIP, D3DFILL.SOLID, 0],
    ['triangles as wires', D3DPT.TRIANGLELIST, D3DFILL.WIREFRAME, 1],
    ['triangles as points', D3DPT.TRIANGLELIST, D3DFILL.POINT, 1],
    ['triangles', D3DPT.TRIANGLELIST, D3DFILL.SOLID, 1],
]);
for (const [name, type, fill, smooth] of READ_BY_PROCESSOR)
{
    test(`${name} of a command ring draw what their static buffers held, though both are written`
        + ' again before a device played later comes to them', async()=>{
        /** @param {boolean} before  whether they are written again before it is played */
        const drawnWith = async before=>{
            const { device, buffers: [buffer], ok, lock, store, ram, take, finish } =
                await program(random(9), D3DPOOL.DEFAULT, true);
            /** @type {any} */
            const made = {};
            ok(device.CreateIndexBuffer(400, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.DEFAULT, made));
            const indices = made.buffer;
            /** @param {number} step */
            const order = step=>{
                const at = lock(indices, 0, 0);
                store(at, 400);
                ram.set(new Uint8Array(Uint16Array.from({ length: 200 },
                    (_, k)=>k * step % 211).buffer), at);
                ok(indices.Unlock());
            };
            order(7);
            take();
            /** @type {number[]} */
            const records = [];
            const record = (/** @type {string} */ call, /** @type {number[]} */ ...args)=>
                void records.push(commandSlot(call), (2 + args.length) * 4, ...args);
            record('SetRenderState', D3DRS.FILLMODE, fill);
            record('SetRenderState', D3DRS.SHADEMODE, 1 + smooth);
            record('SetStreamSource', 0, buffer.base, 0, STRIDE);
            record('SetIndices', indices.base);
            record('DrawIndexedPrimitive', type, 0, 0, 211, 3, 30);
            ok(device.commands(new Uint8Array(new Uint32Array(records).buffer),
                [buffer, indices]) - 5);
            before || take();
            order(3);
            store(lock(buffer, 0, 0), SIZES[0] * STRIDE);
            ok(buffer.Unlock());
            return (await finish()).drawn;
        };
        const drawn = await drawnWith(true);
        assert.ok(drawn.length > 0);
        assert.deepEqual(drawn, await drawnWith(false));
    });
}

test('a target drawn into by a command ring is read back at the next lock, and only then',
    async()=>{
        const { device, buffers: [buffer], ok, drawRun, take, finish } =
            await program(random(9), D3DPOOL.DEFAULT, true);
        /** @type {any} */
        const made = {};
        ok(device.CreateRenderTarget(64, 64, D3DFMT.X8R8G8B8, true, made));
        const { surface } = made;
        ok(device.SetRenderTarget(0, surface));
        /** Whether a lock waits for the target's pixels. */
        const waits = async()=>{
            const answered = surface.LockRect({}, null, 0);
            take();
            ok(await answered);
            ok(surface.UnlockRect());
            return answered instanceof Promise;
        };
        for (let turn = 0; turn < 2; turn++)
        {
            drawRun([[buffer, 0, 30]]);
            assert.equal(await waits(), true, 'drawn into');
            assert.equal(await waits(), false, 'as it was read');
        }
        await finish();
    });

test('a strip of a command ring that names WebGPU\'s restart value has the next lock wait until'
    + ' it is played, and one that does not has none', async()=>{
    for (const restart of [true, false])
    {
        const { device, buffers: [buffer], ok, lock, store, ram, take, fences, finish } =
            await program(random(9), D3DPOOL.DEFAULT, true);
        /** @type {any} */
        const made = {};
        ok(device.CreateIndexBuffer(400, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.DEFAULT, made));
        const indices = made.buffer;
        const at = lock(indices, 0, 0);
        store(at, 400);
        ram.set(new Uint8Array(Uint16Array.from({ length: 200 },
            (_, k)=>(k === 9 && restart ? 0xffff : k)).buffer), at);
        ok(indices.Unlock());
        take();
        const before = fences();
        ok(device.commands(new Uint8Array(Uint32Array.of(
            commandSlot('SetStreamSource'), 24, 0, buffer.base, 0, STRIDE,
            commandSlot('SetIndices'), 12, indices.base,
            commandSlot('DrawIndexedPrimitive'), 32, D3DPT.TRIANGLESTRIP, 0, 0, 200, 0, 30)
            .buffer), [buffer, indices]) - 3);
        lock(indices, 0, 0);
        ok(indices.Unlock());
        assert.equal(fences() - before, restart ? 1 : 0);
        await finish();
    }
});
