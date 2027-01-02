/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A buffer object's name is any number of 32 bits (OpenGL 2.1, section 2.9), and how many there are
 * at once is the memory's to say: the core in Rust keeps the first 8192 names in one way and the
 * rest in another, and the two draw alike.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
const { HDC, begin, side } = await import('./two-sides.fixture.js');

const [NAMES, DATA, INDICES, OUT] = [0x3000, 0x8000, 0xc000, 0xe000];
const SLOTS = 6;
/** Apart by 8192 none is from another: such two are taken for one where only a doubt is kept. */
const FAR = [8193, 70_003, 0x8000_0004, 0xffff_ffff, 1_000_006, 16_391];

/** @param {number} seed @returns {(n: number) => number} */
const randomOf = seed=>n=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
};

/** What the device was told, each of its objects by when it was first seen.
 * @param {readonly any[]} calls */
function told(calls){
    /** @type {Map<object, number>} */
    const seen = new Map();
    return calls.map(call=>JSON.stringify(call, (key, value)=>{
        // Where a write's bytes lay here is no matter of the device's.
        if (key === 'dataOffset')
        {
            return undefined;
        }
        if (ArrayBuffer.isView(value))
        {
            return [.../** @type {Uint8Array} */ (value)].join();
        }
        const plain = Array.isArray(value)
            || Object.getPrototypeOf(value ?? {}) === Object.prototype;
        if (key === '' || value === null || typeof value !== 'object'
            || (plain && ['args', 'descriptor'].includes(key)))
        {
            return typeof value === 'function' ? undefined : value;
        }
        seen.has(value) || seen.set(value, seen.size);
        return `#${seen.get(value)}`;
    }));
}

/** A seeded program that fills, rewrites, draws from and deletes its buffers.
 * @param {number} seed @param {readonly number[]} names */
async function drawnBy(seed, names){
    const on = await side(true, { told: true });
    await begin(on);
    const random = randomOf(seed);
    on.write(DATA, Uint8Array.from({ length: 2048 }, ()=>random(256)));
    on.write(INDICES, Uint8Array.from({ length: 512 }, (_, i)=>(i % 2 ? 0 : random(24))));
    /** @type {any[]} */
    const answers = [];
    const fill = async(/** @type {number} */ slot)=>{
        await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, names[slot]);
        await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 512, slot < 3 ? DATA + random(32) * 16
            : INDICES, GL.DYNAMIC_DRAW);
    };
    for (let slot = 0; slot < SLOTS; slot++) await fill(slot);
    await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
    for (let step = 0; step < 120; step++)
    {
        const [vertices, indices] = [random(3), 3 + random(3)];
        switch (random(8))
        {
            case 0: await fill(random(SLOTS)); break;
            case 1:
                await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, names[vertices]);
                await on.gl('glBufferSubDataARB', GL.ARRAY_BUFFER, random(64) * 4, 64,
                    DATA + random(64) * 4);
                break;
            case 2:
                await on.gl('glBindBufferARB', GL.COPY_READ_BUFFER, names[vertices]);
                await on.gl('glGetBufferSubDataARB', GL.COPY_READ_BUFFER, 0, 64, OUT);
                answers.push([...on.read(OUT, 64)]);
                break;
            case 3:
                on.write(NAMES, new Uint8Array(Uint32Array.of(names[vertices]).buffer));
                await on.gl('glDeleteBuffersARB', 1, NAMES);
                answers.push(await on.gl('glIsBufferARB', names[vertices]));
                await fill(vertices);
                break;
            case 4: await on.gl('wglSwapBuffers', HDC); break;
            default:
                await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, names[vertices]);
                await on.gl('glVertexPointer', 3, GL.FLOAT, 12, random(4) * 12);
                await on.gl('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, names[indices]);
                await on.gl('glDrawElements', GL.TRIANGLES, 3 + 3 * random(8), GL.UNSIGNED_SHORT,
                    random(16) * 2);
        }
        answers.push(await on.gl('glGetError'));
    }
    await on.gl('wglSwapBuffers', HDC);
    await on.settled();
    const given = { answers, calls: told(on.gpu.calls), draws: on.gpu.stats.draws, said: on.said };
    on.end();
    return given;
}

test('buffers of names past the first are drawn from as the others are', async()=>{
    let draws = 0;
    for (let seed = 1; seed <= 12; seed++)
    {
        const near = await drawnBy(seed, [1, 2, 3, 4, 5, 6]);
        const far = await drawnBy(seed, FAR);
        assert.deepEqual(far.answers, near.answers, `seed ${seed}`);
        assert.deepEqual(far.calls, near.calls, `seed ${seed}`);
        assert.deepEqual(far.said, []);
        draws += far.draws;
    }
    assert.ok(draws > 400, `${draws} draws`);
});

test('a frame draws by more far lists of indices than are named at once', async()=>{
    /** @param {number} first */
    const frame = async first=>{
        const on = await side(true, { told: true });
        await begin(on);
        on.write(DATA, new Uint8Array(Float32Array.from({ length: 36 }, (_, i)=>i % 7 / 7).buffer));
        await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, 1);
        await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 144, DATA, GL.STATIC_DRAW);
        await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
        await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
        for (let k = 0; k < 1300; k++)
        {
            on.write(INDICES, Uint8Array.of(k % 12, 0, (k + 1) % 12, 0, (k + 5) % 12, 0));
            await on.gl('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, first + k);
            await on.gl('glBufferDataARB', GL.ELEMENT_ARRAY_BUFFER, 6, INDICES, GL.STATIC_DRAW);
            k % 64 || await on.settled();
        }
        for (let k = 0; k < 1300; k++)
        {
            await on.gl('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, first + k);
            await on.gl('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0);
            k % 64 || await on.settled();
        }
        await on.gl('wglSwapBuffers', HDC);
        await on.settled();
        const bound = told(on.gpu.calls).filter(call=>/"(setIndexBuffer|drawIndexed)"/.test(call));
        on.end();
        return { draws: on.gpu.stats.draws, lists: new Set(bound.filter(call=>
            call.includes('setIndexBuffer')).map(call=>JSON.parse(call).buffer)).size };
    };
    const [near, far] = [await frame(2), await frame(100_000)];
    assert.ok(near.draws >= 1300 && near.lists >= 1300, JSON.stringify(near));
    assert.deepEqual(far, near);
});

test('12 000 buffers at once are made, named apart and kept', async()=>{
    const on = await side(true);
    await begin(on);
    const names = new Set();
    await on.gl('glGenBuffersARB', 2000, DATA);
    const first = new Uint32Array(Uint8Array.from(on.read(DATA, 8000)).buffer);
    first.forEach(name=>names.add(name));
    for (let k = 2000; k < 12_000; k++)
    {
        await on.gl('glGenBuffersARB', 1, NAMES);
        const name = new Uint32Array(Uint8Array.from(on.read(NAMES, 4)).buffer)[0];
        names.add(name);
        on.write(OUT, new Uint8Array(Uint32Array.of(name ^ 0x5a5a, 7).buffer));
        await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
        await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 8, OUT, GL.STATIC_DRAW);
        k % 64 || await on.settled();
    }
    assert.equal(names.size, 12_000);
    assert.equal(await on.gl('glGetError'), 0);
    for (const name of [2001, 8191, 8192, 8193, 11_999])
    {
        await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
        await on.gl('glGetBufferSubDataARB', GL.ARRAY_BUFFER, 0, 8, OUT);
        assert.deepEqual([...new Uint32Array(Uint8Array.from(on.read(OUT, 8)).buffer)],
            [name ^ 0x5a5a, 7]);
    }
    // One given back is the next one answered.
    on.write(NAMES, new Uint8Array(Uint32Array.of(9000).buffer));
    await on.gl('glDeleteBuffersARB', 1, NAMES);
    await on.gl('glGenBuffersARB', 1, NAMES);
    assert.equal(new Uint32Array(Uint8Array.from(on.read(NAMES, 4)).buffer)[0], 9000);
    assert.deepEqual(on.said, []);
    on.end();
});

test('a store for good, and what is mapped of it, are of any name', async()=>{
    for (const name of [7, ...FAR])
    {
        const on = await side(true);
        await begin(on);
        on.write(DATA, Uint8Array.from({ length: 16 }, (_, k)=>k + 1));
        await on.gl('glBindBuffer', GL.COPY_READ_BUFFER, name);
        await on.gl('glBufferStorage', GL.COPY_READ_BUFFER, 16, DATA, 0xc3);
        // Read and written, flushed by the program, for as long as it likes.
        const at = await on.gl('glMapBufferRange', GL.COPY_READ_BUFFER, 2, 14, 0x53);
        assert.equal(await on.gl('glGetError'), 0, String(name));
        assert.equal(at % 16, 2, String(name));
        assert.deepEqual(on.read(at, 3), [3, 4, 5], String(name));
        assert.deepEqual(on.said, []);
        on.end();
    }
});
