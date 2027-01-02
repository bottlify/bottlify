/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 9 in Rust with pipelines that come late against itself with pipelines made as they are
 * asked for: seeded runs of draws, states and writes to what they read, and what each draw the GPU
 * is given reads - its pipeline, its vertices, its uniforms, its texels - one after another.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seeded } from '../gpu-programs.fixture.js';
import { commandSlot } from '../d3d9/commands.js';
import { gpuReads } from '../seam/frames-contract.itest.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { latePipelines } from '../webgpu/late-pipelines.js';
import { createHere } from './live/twin.fixture.mjs';

const POSITION_COLOUR = 0x42, POSITION_TEXTURED = 0x142;
const MANAGED = 1, INDEX16 = 101, TRIANGLES = 4, A8R8G8B8 = 21;
const BUFFERS = [7, 8], INDICES = 9, TEXTURES = [10, 11];
const LENGTH = 960, EDGE = 8;
/** D3DRENDERSTATETYPE's, and the values each is given. @type {[number, number[]][]} */
const STATES = [[7, [0, 1]], [14, [0, 1]], [22, [1, 2, 3]], [23, [1, 2, 4, 8]], [27, [0, 1]],
    [19, [2, 5, 9]], [20, [1, 2, 6]], [168, [1, 7, 15]], [171, [1, 2, 3]]];
const record = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
    [commandSlot(name), 8 + args.length * 4, ...args];

/**
 * A program on a device of its own.
 *
 * @param {number} seed @param {((below: number) => number) | null} late  how many turns after it
 *     is asked for a pipeline comes, none for at once
 */
async function played(seed, late){
    const gpu = createFakeDevice();
    /** @type {any} */
    const device = Object.assign(gpu.device, { queue: gpu.queue });
    const reads = gpuReads(gpu);
    /** @type {{ turns: number, come: () => void }[]} */
    const coming = [];
    const later = late && latePipelines(device, { failed: why=>assert.fail(String(why)),
        soon: asked=>{
            const made = device.createRenderPipelineAsync(asked);
            return new Promise(resolve=>coming.push({ turns: late(5), come: ()=>resolve(made) }));
        } });
    const turn = async()=>{
        for (const one of coming.splice(0))
        {
            one.turns-- > 0 ? coming.push(one) : one.come();
        }
        await new Promise(done=>setImmediate(done));
    };
    const dice = seeded(seed);
    /** @template T @param {T[]} all @returns {T} */
    const pick = all=>all[dice(all.length)];
    const probe = createHere(device, 64, 64, { recordedPackets: true, readTexture: ()=>({
        bytes: Uint8Array.from({ length: EDGE * EDGE * 4 }, ()=>dice(256)), pitch: EDGE * 4 }) });
    const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
    };
    const write = (/** @type {number} */ id, /** @type {number} */ at, /** @type {number} */ bytes)=>{
        const room = probe.lock(id, at, bytes, 0);
        for (let k = 0; k < bytes; k++)
        {
            // Indices stay within the buffer: every other byte is the high one.
            room[k] = id === INDICES ? (k & 1 ? 0 : dice(24)) : dice(256);
        }
        probe.unlock(id);
    };
    for (const id of BUFFERS)
    {
        probe.createVertexBuffer(id, LENGTH, 0, POSITION_COLOUR, MANAGED);
        write(id, 0, LENGTH);
    }
    probe.createIndexBuffer(INDICES, 96, 0, INDEX16, MANAGED);
    write(INDICES, 0, 96);
    TEXTURES.forEach(id=>probe.createTexture(id, EDGE, EDGE, 1, 0, A8R8G8B8, MANAGED));
    play([BUFFERS[0], INDICES], record('SetFVF', POSITION_COLOUR),
        record('SetStreamSource', 0, 0, 0, 16), record('SetIndices', 1));
    /** @type {((() => void))[]} */
    const steps = [
        ()=>play([], record('DrawPrimitive', TRIANGLES, 3 * dice(8), 1 + dice(3))),
        ()=>play([], record('DrawIndexedPrimitive', TRIANGLES, 0, 0, 24, 3 * dice(8),
            1 + dice(3))),
        ()=>{
            const [state, values] = pick(STATES);
            play([], record('SetRenderState', state, pick(values)));
        },
        ()=>write(pick(BUFFERS), 4 * dice(200), 16),
        ()=>write(INDICES, 4 * dice(20), 8),
        ()=>play([pick(BUFFERS)], record('SetStreamSource', 0, 0, 0, 16)),
        ()=>play([pick(TEXTURES)], record('SetTexture', 0, 0),
            record('SetFVF', pick([POSITION_COLOUR, POSITION_TEXTURED]))),
        ()=>probe.invalidateTexture(pick(TEXTURES), 0),
        ()=>void probe.flush(),
    ];
    for (let step = 0; step < 120; step++)
    {
        pick([0, 0, 0, 1, 1, 2, 2, 2, 3, 4, 5, 6, 7, 8].map(at=>steps[at]))();
        later && seeded(seed * 1000 + step)(4) === 0 && await turn();
    }
    probe.flush();
    while (later?.waits())
    {
        await turn();
    }
    probe.destroy();
    return { reads, errors: gpu.errors, figures: later?.figures() };
}

test('every draw reads the same whether its pipeline was there or came later', async()=>{
    let late = 0, kept = 0, draws = 0;
    for (let seed = 1; seed <= 60; seed++)
    {
        const plain = await played(seed, null), own = await played(seed, seeded(seed + 900));
        assert.deepEqual(own.errors, plain.errors, `seed ${seed}`);
        assert.equal(own.reads.length, plain.reads.length, `seed ${seed}`);
        own.reads.forEach((one, at)=>assert.equal(one, plain.reads[at], `seed ${seed}, ${at}`));
        late += own.figures?.late ?? 0;
        kept += own.figures?.kept ?? 0;
        draws += plain.reads.length;
    }
    assert.ok(late > 300 && kept > 60 && draws > 1000,
        `${late} late, ${kept} kept, ${draws} draws`);
});
