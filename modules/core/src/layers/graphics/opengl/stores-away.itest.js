/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A buffer object's bytes kept by the side that draws alone, as a gate: seeded programs that
 * define, write, map, copy, clear and draw from buffer objects and ask for their bytes at
 * random points, through OPENGL32 with one context that draws itself and with one whose calls
 * cross the rings to a twin. Every answer, every byte the calls write into the program's memory
 * and what the GPU's buffers hold are the same, and the side of the program holds no bytes of a
 * buffer nothing asked about.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createOpengl } from './exports.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { createReceiver, createSender } from '../remote/channel.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from '../remote/ring.js';
import { playedOpengl, recordedOpengl } from '../remote/opengl.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { createGpuRenderer } from './gpu.js';
import { glRun } from './run.fixture.js';

const HDC = 0x900d;
/** Where a call's data is, where answers go, names, and the client arrays. */
const DATA = 0x1000;
const OUT = 0x4000;
const NAMES = 0x7000;
const VERTICES = 0x8000;
const BUFFERS = [1, 2, 3];
const TARGETS = [GL.ARRAY_BUFFER, GL.ELEMENT_ARRAY_BUFFER, GL.PIXEL_UNPACK_BUFFER,
    GL.COPY_READ_BUFFER];
const MOST = 600;

/** A seeded generator (mulberry32). @param {number} seed */
const seeded = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * One side: OPENGL32 over a memory of its own, `remote` with its calls played across rings.
 *
 * @param {boolean} remote
 */
async function side(remote){
    const shared = await sharedGuest({ ramBytes: 0x80000 });
    const gpu = createFakeDevice({ quiet: true, occlusionSamples: ()=>7 });
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    /** @type {string[]} */
    const said = [];
    const calling = { thread: 0 };
    /** What the program's own side holds. @type {Map<any, string>} */
    const held = new Map();
    /** @type {(() => void)[]} */
    const ends = [];
    let next = 0x20000;
    /** @type {Map<number, number[]>} */
    const freed = new Map();
    /** @type {Map<number, number>} */
    const sizes = new Map();
    const opengl = createOpengl({
        run: glRun,
        guest: shared.guest,
        holds: roomy.api.hold,
        scratch: {
            allocate: bytes=>{
                const size = bytes + 63 & ~63;
                const at = freed.get(size)?.pop() ?? (next += size) - size;
                sizes.set(at, size);
                assert.ok(next < 0x80000, 'the memory holds the maps');
                return at;
            },
            free: at=>{
                const size = /** @type {number} */ (sizes.get(at));
                freed.set(size, [...freed.get(size) ?? [], at]);
            },
        },
        screen: ()=>({ width: 16, height: 16 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        divergence: (api, detail)=>said.push(detail),
        currentThread: ()=>calling.thread + 1,
        remote: !remote ? undefined : (factory, services)=>{
            const rings = { calls: createRingMemory({ capacity: CALLS_BYTES, align: 8 }),
                replies: createRingMemory({ capacity: REPLIES_BYTES, align: 8 }) };
            /** @type {ReturnType<typeof createReceiver> | null} */
            let receiver = null;
            const played = playedOpengl(factory, { ...services,
                occlusionCounted: ()=>receiver?.counted(),
                borrower: /** @type {any} */ (shared).borrower,
                writeBack: shared.raw.setBytes });
            receiver = createReceiver({ played: /** @type {any} */ (played), rings });
            const sender = createSender({ rings, lending: shared.lent });
            ends.push(()=>{
                sender.close();
                receiver?.close();
            });
            /** @param {string} name @param {number} length @param {boolean} [whole] */
            const holds = (name, length, whole)=>{
                const hold = /** @type {any} */ (/** @type {any} */ (roomy.api.hold)(name,
                    length, whole));
                const release = hold.release.bind(hold);
                hold.release = ()=>{
                    held.delete(hold);
                    release();
                };
                held.set(hold, name);
                return hold;
            };
            return recordedOpengl(factory, { ...services, holds }, sender, shared.holdPages);
        },
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    return {
        opengl, said, held, shared, calling,
        stores: ()=>[...held.values()].filter(name=>name === 'gl/buffer').length,
        /** @param {string} name @param {number[]} args */
        gl: async(name, ...args)=>table[name].handler(args.map(arg=>arg >>> 0)),
        /** @param {number} at @param {Uint8Array} bytes */
        write: (at, bytes)=>{
            shared.writing(at, bytes.length);
            shared.ram.set(bytes, at);
        },
        read: (/** @type {number} */ at, /** @type {number} */ length)=>
            [...shared.ram.subarray(at, at + length)],
        end: ()=>ends.forEach(end=>end()),
    };
}

/** @typedef {Awaited<ReturnType<typeof side>>} Side */

/**
 * A step made on both sides alike: what it answers and writes is compared.
 *
 * @typedef {(on: Side, kept: Map<string, number>) => Promise<any>} Step
 */

/**
 * @param {() => number} random @param {number} length
 * @returns {Step[]}
 */
function program(random, length){
    const below = (/** @type {number} */ most)=>Math.floor(random() * most);
    const pick = (/** @type {readonly any[]} */ list)=>list[below(list.length)];
    /** @param {number} size */
    const bytes = size=>Uint8Array.from({ length: size }, ()=>below(12));
    /** @type {Step[]} */
    const steps = [];
    /** Each buffer's size, and the one mapped. @type {Map<number, number>} */
    const sizes = new Map();
    let mapped = 0;
    const bind = (/** @type {number} */ target, /** @type {number} */ name)=>
        steps.push(on=>on.gl('glBindBufferARB', target, name));
    const kinds = {
        define: ()=>{
            const [target, name] = [pick(TARGETS), pick(BUFFERS)];
            const size = 4 * (1 + below(MOST / 4));
            const given = below(3) === 0 ? null : bytes(size);
            if (name === mapped)
            {
                return;
            }
            bind(target, name);
            sizes.set(name, size);
            steps.push(async on=>{
                given && on.write(DATA, given);
                return on.gl('glBufferDataARB', target, size, given ? DATA : 0, GL.STATIC_DRAW);
            });
        },
        rewrite: ()=>{
            const [target, name] = [pick(TARGETS), pick(BUFFERS)];
            const size = sizes.get(name) ?? 0;
            const at = below(size + 1);
            const given = bytes(below(size - at + 1));
            bind(target, name);
            steps.push(async on=>{
                on.write(DATA, given);
                return on.gl('glBufferSubDataARB', target, at, given.length, DATA);
            });
        },
        ask: ()=>{
            const [target, name] = [pick(TARGETS), pick(BUFFERS)];
            const size = sizes.get(name) ?? 0;
            const at = below(size + 1);
            const span = below(size - at + 1);
            bind(target, name);
            steps.push(async on=>{
                await on.gl('glGetBufferSubDataARB', target, at, span, OUT);
                return on.read(OUT, span);
            });
        },
        map: ()=>{
            const [target, name] = [pick(TARGETS), pick(BUFFERS)];
            const size = sizes.get(name) ?? 0;
            if (mapped !== 0 || size === 0)
            {
                return;
            }
            const ranged = below(2) === 0;
            const at = ranged ? below(size) : 0;
            const span = ranged ? 1 + below(size - at) : size;
            const access = pick([GL.MAP_WRITE_BIT, GL.MAP_WRITE_BIT | GL.MAP_INVALIDATE_RANGE_BIT,
                GL.MAP_READ_BIT, GL.MAP_READ_BIT | GL.MAP_WRITE_BIT,
                GL.MAP_WRITE_BIT | GL.MAP_INVALIDATE_BUFFER_BIT]);
            const whole = pick([GL.READ_ONLY, GL.WRITE_ONLY, GL.READ_WRITE]);
            const discards = ranged && (access & (GL.MAP_INVALIDATE_RANGE_BIT
                | GL.MAP_INVALIDATE_BUFFER_BIT)) !== 0;
            const writes = ranged ? (access & GL.MAP_WRITE_BIT) !== 0 : whole !== GL.READ_ONLY;
            // All of a range that was discarded: what was not written is undefined.
            const from = discards ? 0 : below(span);
            const given = bytes(discards ? span : below(span - from + 1));
            bind(target, name);
            steps.push(async(on, kept)=>{
                const address = await (ranged
                    ? on.gl('glMapBufferRange', target, at, span, access)
                    : on.gl('glMapBufferARB', target, whole));
                kept.set('map', address);
                const seen = discards ? null : on.read(address, span);
                writes && on.write(address + from, given);
                return [address !== 0, seen];
            });
            mapped = name;
        },
        unmap: ()=>{
            if (mapped !== 0)
            {
                const target = pick(TARGETS);
                bind(target, mapped);
                steps.push(on=>on.gl('glUnmapBufferARB', target));
                mapped = 0;
            }
        },
        copy: ()=>{
            const [from, to] = [pick(BUFFERS), pick(BUFFERS)];
            const size = below(Math.min(sizes.get(from) ?? 0, sizes.get(to) ?? 0) + 1);
            bind(GL.COPY_READ_BUFFER, from);
            bind(GL.COPY_WRITE_BUFFER, to);
            steps.push(on=>on.gl('glCopyBufferSubData', GL.COPY_READ_BUFFER,
                GL.COPY_WRITE_BUFFER, 0, 0, size));
        },
        // In GL_R8: a byte at a time.
        clear: ()=>{
            const [target, name] = [pick(TARGETS), pick(BUFFERS)];
            bind(target, name);
            steps.push(async on=>{
                on.write(DATA, Uint8Array.of(7));
                return on.gl('glClearBufferData', target, 0x8229, GL.RED, GL.UNSIGNED_BYTE, DATA);
            });
        },
        // Vertices of the program's memory by a buffer's indices: their bounds are read here.
        drawClient: ()=>{
            const name = pick(BUFFERS);
            const count = Math.min(6, sizes.get(name) ?? 0);
            bind(GL.ARRAY_BUFFER, 0);
            bind(GL.ELEMENT_ARRAY_BUFFER, name);
            steps.push(async on=>{
                await on.gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
                await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
                return on.gl('glDrawElements', GL.TRIANGLES, count - count % 3,
                    GL.UNSIGNED_BYTE, 0);
            });
        },
        drawStore: ()=>{
            const name = pick(BUFFERS);
            const count = Math.floor((sizes.get(name) ?? 0) / 12);
            bind(GL.ELEMENT_ARRAY_BUFFER, 0);
            bind(GL.ARRAY_BUFFER, name);
            steps.push(async on=>{
                await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
                await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
                return on.gl('glDrawArrays', GL.TRIANGLES, 0, count);
            });
        },
        // A list takes the vertices as it is compiled, and is drawn after they changed.
        compile: ()=>{
            const name = pick(BUFFERS);
            const count = Math.floor((sizes.get(name) ?? 0) / 12);
            bind(GL.ARRAY_BUFFER, name);
            steps.push(async on=>{
                await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
                await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
                await on.gl('glNewList', 9, GL.COMPILE);
                await on.gl('glDrawArrays', GL.TRIANGLES, 0, count);
                return on.gl('glEndList');
            });
        },
        call: ()=>steps.push(on=>on.gl('glCallList', 9)),
        stipple: ()=>{
            const name = pick(BUFFERS);
            if ((sizes.get(name) ?? 0) < 128)
            {
                return;
            }
            bind(GL.PIXEL_UNPACK_BUFFER, name);
            steps.push(async on=>{
                await on.gl('glPolygonStipple', 0);
                await on.gl('glBindBufferARB', GL.PIXEL_UNPACK_BUFFER, 0);
                await on.gl('glGetPolygonStipple', OUT);
                return on.read(OUT, 128);
            });
        },
        texels: ()=>{
            const name = pick(BUFFERS);
            if ((sizes.get(name) ?? 0) < 64)
            {
                return;
            }
            bind(GL.PIXEL_UNPACK_BUFFER, name);
            steps.push(async on=>{
                await on.gl('glBindTexture', GL.TEXTURE_2D, 1);
                await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA,
                    GL.UNSIGNED_BYTE, 0);
                await on.gl('glBindBufferARB', GL.PIXEL_UNPACK_BUFFER, 0);
                await on.gl('glGetTexImage', GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE, OUT);
                return on.read(OUT, 64);
            });
        },
        remove: ()=>{
            const name = pick(BUFFERS);
            if (name !== mapped && below(4) === 0)
            {
                sizes.delete(name);
                steps.push(async on=>{
                    on.write(NAMES, Uint8Array.of(name, 0, 0, 0));
                    return on.gl('glDeleteBuffersARB', 1, NAMES);
                });
            }
        },
        swap: ()=>steps.push(async on=>{
            await on.gl('wglSwapBuffers', HDC);
        }),
    };
    while (steps.length < length)
    {
        pick(Object.values(kinds))();
        below(3) === 0 && steps.push(on=>on.gl('glGetError'));
    }
    kinds.unmap();
    for (const name of BUFFERS)
    {
        const size = sizes.get(name) ?? 0;
        bind(GL.ARRAY_BUFFER, name);
        steps.push(async on=>{
            await on.gl('glGetBufferSubDataARB', GL.ARRAY_BUFFER, 0, size, OUT);
            return on.read(OUT, size);
        });
    }
    return steps;
}

/** How many stores the program's side asked for. @param {Side} on */
const fetches = on=>Object.values(on.opengl.diagnostics().storesAsked)
    .reduce((sum, count)=>sum + count, 0);

/** @param {Side} on */
const begin = async on=>{
    assert.equal(await on.gl('wglSetPixelFormat', HDC, 9, 0), 1);
    assert.equal(await on.gl('wglMakeCurrent', HDC, await on.gl('wglCreateContext', HDC)), 1);
    on.write(VERTICES, new Uint8Array(Float32Array.from({ length: 36 }, (_, i)=>i % 5 / 4 - 0.5)
        .buffer));
};

test('buffer objects kept by the side that draws alone answer as those kept here', {
    timeout: 300000 }, async()=>{
    let asked = 0;
    for (let seed = 1; seed <= 30; seed++)
    {
        const sides = [await side(false), await side(true)];
        const kept = sides.map(()=>new Map());
        try
        {
            await Promise.all(sides.map(begin));
            const steps = program(seeded(seed), 160);
            for (const [at, step] of steps.entries())
            {
                const [here, there] = await Promise.all(sides.map((on, k)=>step(on, kept[k])));
                assert.deepEqual(there, here, `seed ${seed}, step ${at}: ${step}`);
            }
            const lost = sides.map(({ said })=>said.filter(line=>/bytes are the worker/
                .test(line)));
            assert.deepEqual(lost, [[], []], `seed ${seed}: every question was foreseen`);
            asked += fetches(sides[1]);
        }
        finally
        {
            sides.forEach(({ end })=>end());
        }
    }
    assert.ok(asked > 60, `${asked} stores asked for`);
});

test('no byte is held here of buffers a program only writes, maps to write anew and draws',
    async()=>{
        const on = await side(true);
        try
        {
            await begin(on);
            for (const name of BUFFERS)
            {
                await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
                await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 360, VERTICES, GL.STATIC_DRAW);
                await on.gl('glBufferSubDataARB', GL.ARRAY_BUFFER, 12, 24, VERTICES);
                await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
                await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
                await on.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
                // Defined with no data, then mapped: nothing is there to show.
                await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 360, 0, GL.STREAM_DRAW);
                const at = await on.gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.WRITE_ONLY);
                on.write(at, new Uint8Array(360).fill(3));
                assert.equal(await on.gl('glUnmapBufferARB', GL.ARRAY_BUFFER), 1);
                await on.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            }
            assert.equal(await on.gl('glGetError'), GL.NO_ERROR);
            assert.equal(on.stores(), 0);
            assert.equal(fetches(on), 0);
            // One question: that buffer alone from then on, and with no wait the second time.
            await on.gl('glGetBufferSubDataARB', GL.ARRAY_BUFFER, 0, 4, OUT);
            assert.deepEqual(on.read(OUT, 4), [3, 3, 3, 3]);
            await on.gl('glBufferSubDataARB', GL.ARRAY_BUFFER, 0, 4, VERTICES);
            await on.gl('glGetBufferSubDataARB', GL.ARRAY_BUFFER, 0, 4, OUT);
            assert.deepEqual(on.read(OUT, 4), on.read(VERTICES, 4));
            assert.equal(on.stores(), 1);
            assert.equal(fetches(on), 1);
        }
        finally
        {
            on.end();
        }
    });

test('a map shows what was written since the store was made with no data', async()=>{
    const on = await side(true);
    try
    {
        await begin(on);
        const written = Uint8Array.of(5, 6, 7, 8);
        /** @type {Record<string, () => Promise<any>>} */
        const ways = {
            glBufferSubData: ()=>on.gl('glBufferSubDataARB', GL.ARRAY_BUFFER, 4, 4, DATA),
            glCopyBufferSubData: async()=>{
                await on.gl('glBindBufferARB', GL.COPY_READ_BUFFER, 7);
                await on.gl('glBufferDataARB', GL.COPY_READ_BUFFER, 4, DATA, GL.STATIC_DRAW);
                return on.gl('glCopyBufferSubData', GL.COPY_READ_BUFFER, GL.ARRAY_BUFFER, 0, 4, 4);
            },
            'an earlier map': async()=>{
                const at = await on.gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.WRITE_ONLY);
                on.write(at + 4, written);
                return on.gl('glUnmapBufferARB', GL.ARRAY_BUFFER);
            },
        };
        for (const [k, [way, make]] of Object.entries(ways).entries())
        {
            on.write(DATA, written);
            await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, k + 1);
            await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 12, 0, GL.STREAM_DRAW);
            await make();
            const at = await on.gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.READ_ONLY);
            assert.deepEqual(on.read(at, 12), [0, 0, 0, 0, ...written, 0, 0, 0, 0], way);
        }
    }
    finally
    {
        on.end();
    }
});

test('a buffer two contexts share is asked for again where the other thread wrote it meanwhile',
    async()=>{
        const on = await side(true);
        try
        {
            await begin(on);
            const second = await on.gl('wglCreateContext', HDC);
            on.calling.thread = 1;
            assert.equal(await on.gl('wglSetPixelFormat', HDC + 1, 9, 0), 1);
            on.calling.thread = 0;
            const first = await on.gl('wglGetCurrentContext');
            assert.equal(await on.gl('wglShareLists', first, second), 1);
            on.calling.thread = 1;
            assert.equal(await on.gl('wglMakeCurrent', HDC, second), 1);
            /** @param {number} fill @param {number} length */
            const define = (fill, length)=>{
                on.write(DATA, new Uint8Array(length).fill(fill));
                return on.gl('glBufferDataARB', GL.ARRAY_BUFFER, length, DATA, GL.STATIC_DRAW);
            };
            for (const thread of [0, 1])
            {
                on.calling.thread = thread;
                await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, 1);
            }
            for (const [turn, rewrite] of [()=>define(9, 64),
                ()=>on.gl('glBufferSubDataARB', GL.ARRAY_BUFFER, 0, 16, VERTICES)].entries())
            {
                on.calling.thread = 0;
                await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, turn + 1);
                await define(4, 64);
                const asked = on.gl('glGetBufferSubDataARB', GL.ARRAY_BUFFER, 0, 64, OUT);
                on.calling.thread = 1;
                await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, turn + 1);
                await rewrite();
                await asked;
                const expected = turn === 0 ? new Array(64).fill(9)
                    : [...on.read(VERTICES, 16), ...new Array(48).fill(4)];
                assert.deepEqual(on.read(OUT, 64), expected);
                // And each thread's next question finds the same.
                for (const thread of [0, 1])
                {
                    on.calling.thread = thread;
                    on.write(OUT, new Uint8Array(64));
                    await on.gl('glGetBufferSubDataARB', GL.ARRAY_BUFFER, 0, 64, OUT);
                    assert.deepEqual(on.read(OUT, 64), expected, `thread ${thread}`);
                }
            }
            assert.deepEqual(on.said, []);
        }
        finally
        {
            on.end();
        }
    });

test('a buffer bound where a shader or transform feedback writes is asked for each time', async()=>{
    for (const target of [GL.SHADER_STORAGE_BUFFER, GL.ATOMIC_COUNTER_BUFFER,
        GL.TRANSFORM_FEEDBACK_BUFFER])
    {
        const on = await side(true);
        try
        {
            await begin(on);
            await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, 1);
            await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 64, 0, GL.STATIC_DRAW);
            await on.gl('glBindBufferBase', target, 0, 1);
            assert.equal(await on.gl('glGetError'), GL.NO_ERROR);
            for (const asked of [1, 2, 3])
            {
                await on.gl('glGetBufferSubDataARB', GL.ARRAY_BUFFER, 0, 64, OUT);
                assert.equal(fetches(on), asked);
            }
        }
        finally
        {
            on.end();
        }
    }
});

test('a count written into a buffer whose bytes are not here is there when asked for', async()=>{
    for (const late of [false, true])
    {
        const on = await side(true);
        try
        {
            await begin(on);
            await on.gl('glGenQueriesARB', 1, NAMES);
            const [query] = on.read(NAMES, 1);
            await on.gl('glBeginQueryARB', GL.SAMPLES_PASSED, query);
            await on.gl('glBegin', GL.TRIANGLES);
            for (const [x, y] of [[0, 0], [1, 0], [0, 1]])
            {
                await on.gl('glVertex2i', x, y);
            }
            await on.gl('glEnd');
            await on.gl('glEndQueryARB', GL.SAMPLES_PASSED);
            // Defined by another target first, or bound where results go from the start.
            await on.gl('glBindBufferARB', late ? GL.ARRAY_BUFFER : GL.QUERY_BUFFER, 1);
            await on.gl('glBufferDataARB', late ? GL.ARRAY_BUFFER : GL.QUERY_BUFFER, 12, 0,
                GL.STATIC_DRAW);
            await on.gl('glBindBufferARB', GL.QUERY_BUFFER, 1);
            await on.gl('glGetQueryObjectuivARB', query, GL.QUERY_RESULT, 4);
            await on.gl('glGetBufferSubDataARB', GL.QUERY_BUFFER, 0, 12, OUT);
            assert.equal(await on.gl('glGetError'), GL.NO_ERROR);
            assert.deepEqual(on.read(OUT, 12), [0, 0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0], `${late}`);
            assert.deepEqual(on.said, []);
        }
        finally
        {
            on.end();
        }
    }
});
