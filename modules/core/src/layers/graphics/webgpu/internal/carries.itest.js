/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a rename owes its new backing, against a plain model of the program's memory: whatever
 * the order of locks, draws and frames, a draw reads the bytes it was recorded over.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackend } from '../backend.js';
import { createFakeDevice, takeRefusals } from './checked-device.fixture.js';
import { LockFlags } from './buffers.js';
import { deviceRooms, testHold, testScratch } from '../../../cache/testing.fixture.js';
import { portOver } from '../../../memory/pointers.fixture.js';
import { createDirect3D8 } from '../../d3d8/device.js';
import { createDirect3D9 } from '../../d3d9/device.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from '../../d3d9/constants.js';
import { D3DLOCK, D3DPT } from '../../d3d8/constants.js';
import { FVF } from './vertexformat.js';

const SIZE = 64;
/** GPUBufferUsage's VERTEX and COPY_DST: a write into a buffer without the last is refused. */
const VERTEX_WRITTEN = 0x20 | 0x8;

const machine = ()=>{
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{} });
    return { gpu, backend };
};

/** @param {number} seed */
const dice = seed=>{
    let state = seed >>> 0 || 1;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state >>>= 0;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        return state % below;
    };
};

/** @param {any} buffer @param {number} at @param {Uint8Array} bytes @param {number} flags */
const write = (buffer, at, bytes, flags)=>{
    const lock = buffer.lock(at, bytes.length, flags);
    lock.bytes.set(bytes, lock.offset);
    buffer.unlock(lock);
};

test('a draw reads what its buffer held when recorded, over any renames and late frames', ()=>{
    for (let seed = 1; seed <= 400; seed++)
    {
        const { gpu, backend } = machine();
        const roll = dice(seed * 2654435761);
        const owners = [backend.scope(), backend.scope()];
        // The second reads a store of its caller's and sends each unlock at once, as OpenGL's.
        const buffers = owners.flatMap(owner=>[undefined, new Uint8Array(SIZE)].map(store=>({
            owner, model: new Uint8Array(SIZE), buffer: owner.createDynamicBuffer({ size: SIZE,
                usage: VERTEX_WRITTEN, label: 'seeded', source: store && (()=>store) }) })));
        /** @type {Map<any, any[]>} */
        const drawn = new Map(owners.map(owner=>[owner, []]));
        /** @type {{ owner: any, cut: number, draws: any[] }[]} */
        const waiting = [];
        /** @type {{ draws: any[] } | null} */
        let playing = null;
        const submit = gpu.queue.submit;
        gpu.queue.submit = (/** @type {any[]} */ lists)=>{
            submit(lists);
            playing?.draws.forEach(({ backing, bytes, step })=>assert.deepEqual(
                backing.bytes, bytes, `seed ${seed}, the draw of step ${step}`));
        };
        const replay = ()=>{
            const next = waiting.shift();
            if (next)
            {
                playing = next;
                const frame = next.owner.beginFrame({ cut: next.cut });
                frame.end();
                playing = null;
            }
        };
        for (let step = 0; step < 120; step++)
        {
            const one = buffers[roll(buffers.length)];
            const what = roll(10);
            if (what < 5)
            {
                const at = roll(SIZE);
                const bytes = new Uint8Array(1 + roll(SIZE - at)).fill(1 + roll(255));
                write(one.buffer, at, bytes, [LockFlags.DISCARD, LockFlags.NONE,
                    LockFlags.NOOVERWRITE][roll(3)]);
                one.model.set(bytes, at);
            }
            else if (what < 8)
            {
                one.buffer.markRead(0, SIZE);
                drawn.get(one.owner)?.push({ backing: one.buffer.gpu,
                    bytes: one.model.slice(), step });
            }
            else if (what === 8)
            {
                waiting.push({ owner: one.owner, cut: one.owner.markPresent(),
                    draws: drawn.get(one.owner) ?? [] });
                drawn.set(one.owner, []);
            }
            else
            {
                replay();
            }
        }
        while (waiting.length > 0)
        {
            replay();
        }
    }
});

test('an owner that ends between a rename and its frame does not lose another\'s frame', ()=>{
    const { gpu, backend } = machine();
    const [ending, going] = [backend.scope(), backend.scope()];
    const buffer = ending.createDynamicBuffer({ size: SIZE, usage: VERTEX_WRITTEN,
        label: 'ending' });
    write(buffer, 0, new Uint8Array(SIZE).fill(1), LockFlags.DISCARD);
    buffer.markRead(0, SIZE);
    write(buffer, 0, new Uint8Array(8).fill(2), LockFlags.DISCARD);
    ending.giveBack();

    const cut = going.markPresent();
    going.beginFrame({ cut }).end();
    assert.deepEqual(takeRefusals(), []);
    assert.equal(gpu.count('submit'), 1);
});

for (const factory of [createDirect3D8, createDirect3D9])
{
    test(`${factory.name}: a device let go of mid-frame does not lose another's frame`, async()=>{
        const { gpu, backend } = machine();
        const base = 0x40000000;
        const ram = new Uint8Array(1 << 20);
        const window = (/** @type {number} */ at, /** @type {number} */ length)=>
            ram.subarray(at - base, at - base + length);
        const guest = Object.assign(portOver(ram, { window }, 4, base), { contiguous: window });
        const [ending, going] = [0, 1].map(()=>{
            /** @type {{ device?: any }} */
            const out = {};
            assert.equal(factory({ ...deviceRooms(), backend, holds: testHold, guest,
                createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
            }).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
                backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8,
            }, out), D3D_OK);
            return out.device;
        });
        const layout = FVF.XYZRHW | FVF.DIFFUSE;
        /** @type {{ buffer?: any }} */
        const made = {};
        assert.equal(ending.CreateVertexBuffer(120, 0x200, layout, D3DPOOL.DEFAULT, made), D3D_OK);
        const { buffer } = made;
        const nine = factory === createDirect3D9;
        nine ? ending.SetFVF(layout) : ending.SetVertexShader(layout);
        const bind = (/** @type {any} */ from)=>(nine ? ending.SetStreamSource(0, from, 0, 20)
            : ending.SetStreamSource(0, from, 20));
        bind(buffer);
        for (const size of [120, 60])
        {
            assert.equal(buffer.Lock(0, size, {}, D3DLOCK.DISCARD), D3D_OK);
            assert.equal(buffer.Unlock(), D3D_OK);
            ending.BeginScene();
            assert.equal(ending.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
            ending.EndScene();
        }
        bind(null);
        buffer.release();
        assert.equal(ending.release(), 0);
        await ending.idle();
        const before = gpu.count('submit');
        assert.equal(going.Present(), D3D_OK);
        await going.idle();
        assert.deepEqual(takeRefusals(), []);
        assert.equal(gpu.count('submit'), before + 1, 'the frame of the one that goes on');
    });
}
