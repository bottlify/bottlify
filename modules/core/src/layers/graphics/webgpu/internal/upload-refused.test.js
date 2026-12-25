/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A submit of uploads the device refuses: refused whole, it would leave every texture it carried
 * empty for the run. Its copies are made again one by one, a bad one alone is lost, and none goes
 * over what was written since.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { createBackend } from '../backend.js';
import { createFakeDevice } from './fake-device.fixture.js';
import { encodesBlocks } from './block-encoder.fixture.js';
import { encodeS3tc } from '../../../media/internal/s3tc.js';
import { testScratch } from '../../../cache/testing.fixture.js';

const SIDE = 64;
const USAGE = 0x02 | 0x04 | 0x10;

/** A backend on a device that refuses the copies `next.bad` names, or, with `next.refuse`, the
 * next submit by its command, and what it said of refusals. */
function rig(){
    /** @type {{ bad: (copy: any) => boolean, refuse: boolean }} */
    const next = { bad: ()=>false, refuse: false };
    const gpu = createFakeDevice({ programs: encodesBlocks,
        refuseCopy: copy=>(next.bad(copy) ? 'a bad copy' : null) });
    const submit = gpu.queue.submit;
    gpu.queue.submit = (/** @type {any[]} */ buffers)=>{
        if (next.refuse)
        {
            next.refuse = false;
            buffers[buffers.length - 1].encoder.invalid = true;
        }
        submit(buffers);
    };
    /** @type {string[]} */
    const said = [];
    gpu.device.addEventListener('uncapturederror', (/** @type {any} */ event)=>
        void said.push(event.error.message));
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
    const texture = (label = 'one', format = 'rgba8unorm', usage = USAGE)=>
        backend.createTexture({ label, size: { width: SIDE, height: SIDE }, mipLevelCount: 2,
            usage, format });
    /** @param {any} into @param {number} fill @param {any} [part] */
    const upload = (into, fill, { x = 0, y = 0, width = SIDE, height = SIDE, ...rest } = {})=>
        backend.uploadTexture({ texture: into, format: into.format, mipLevel: 0, width, height,
            staging: true, origin: { x, y, z: 0 }, bytesPerRow: width * 4,
            data: new Uint8Array(width * height * 4).fill(fill), ...rest });
    /** The frame that sends what was uploaded before it. */
    const flush = ()=>backend.beginFrame().end();
    return { gpu, backend, next, said, texture, upload, flush };
}

/** @param {any} texture @param {number} [x] @param {number} [y] */
const at = (texture, x = 0, y = 0)=>texture.bytes[(y * SIDE + x) * 4];

test('a submit of uploads refused by its command is made again copy by copy, and none is lost',
    async()=>{
        const { gpu, backend, next, said, texture, upload, flush } = rig();
        const textures = Array.from({ length: 40 }, (_, k)=>texture(`t${k}`));
        textures.forEach((one, k)=>upload(one, k + 1));
        next.refuse = true;
        flush();
        assert.equal(at(textures[0]), 0, 'refused whole');
        await turn();
        assert.deepEqual(textures.map(one=>at(one)), textures.map((_, k)=>k + 1));
        assert.equal(said.length, 1);
        const { refused, remade, lost } = backend.uploadFigures();
        assert.deepEqual([refused, remade, lost], [1, 40, 0]);
        const stagings = gpu.calls.filter(call=>call.op === 'createBuffer'
            && call.descriptor.label === 'staging:uploads');
        assert.ok(stagings.every(call=>call.createBuffer.destroyed), 'their buffers are let go of');
        backend.dispose();
    });

test('one bad copy among forty is lost alone, and said with all that names it', async()=>{
    const { backend, next, said, texture, upload, flush } = rig();
    const textures = Array.from({ length: 40 }, (_, k)=>texture(`t${k}`));
    next.bad = ({ destination })=>destination.texture === textures[7];
    textures.forEach((one, k)=>upload(one, k + 1, k === 7 ? { x: 8, y: 4, width: 16,
        height: 12 } : {}));
    flush();
    await turn();
    assert.deepEqual(textures.map(one=>at(one)), textures.map((_, k)=>(k === 7 ? 0 : k + 1)));
    const { refused, remade, lost } = backend.uploadFigures();
    assert.deepEqual([refused, remade, lost], [1, 39, 1]);
    assert.match(said.at(-1) ?? '', new RegExp('"t7" \\(rgba8unorm\\), level 0, at 8,4,0, of'
        + ' 16x12x1, from offset \\d+, 256 bytes a row, \\d+ rows an image, of a buffer of \\d+'
        + ' bytes, was refused: .*'));
    backend.dispose();
});

test('texels to be made blocks are, again, by the pass and the copy after it', async()=>{
    const { gpu, backend, next, texture, upload, flush } = rig();
    const one = texture('blocks', 'bc3-rgba-unorm', 0x02 | 0x04);
    const data = Uint8Array.from({ length: SIDE * SIDE * 4 }, (_, k)=>k * 7);
    upload(one, 0, { data, encode: 'dxt5' });
    next.refuse = true;
    flush();
    await turn();
    const expected = new Uint8Array(SIDE * SIDE);
    encodeS3tc(data, 'dxt5', SIDE, SIDE, expected);
    assert.deepEqual(one.blocks.get('0:0'), expected);
    assert.deepEqual(gpu.errors, ['[Invalid CommandBuffer] is invalid.']);
    backend.dispose();
});

/** What is written over a texture after its upload was refused, and what stands there then.
 * @type {Record<string, { write: (r: ReturnType<typeof rig>, texture: any) => void,
 *     stands: number, beside?: number, lost: number }>} */
const SINCE = {
    nothing: { write: ()=>{}, stands: 5, lost: 0 },
    'an upload over all of it': { write: ({ upload }, texture)=>upload(texture, 9), stands: 9,
        lost: 0 },
    'an upload beside it': { write: ({ upload }, texture)=>upload(texture, 9, { x: 32, width: 32 }),
        stands: 5, beside: 9, lost: 0 },
    'an upload over some of it': { write: ({ upload }, texture)=>upload(texture, 9,
        { width: 24 }), stands: 9, beside: 0, lost: 1 },
    'a write straight to the queue': { write: ({ upload }, texture)=>upload(texture, 9,
        { width: 24, staging: false }), stands: 9, beside: 0, lost: 1 },
    'a draw': { write: ({ backend }, texture)=>{
        const frame = backend.beginFrame();
        frame.beginPass({ label: 'draw', target: { texture, view: texture.createView(),
            width: SIDE, height: SIDE }, clear: true });
        frame.end();
    }, stands: 0, lost: 1 },
    'an upload of another level': { write: ({ upload }, texture)=>upload(texture, 9,
        { mipLevel: 1, width: 32, height: 32 }), stands: 5, lost: 0 },
    'a compute pass that may write it': { write: ({ backend }, texture)=>{
        void texture;
        const frame = backend.beginFrame();
        frame.dispatch({ pipeline: {}, layout: {}, entries: [], grid: [1, 1, 1] });
        frame.end();
    }, stands: 0, lost: 1 },
    'its end': { write: ({ backend }, texture)=>backend.destroyTexture(texture), stands: 0,
        lost: 1 },
};
for (const [what, { write, stands, beside, lost }] of Object.entries(SINCE))
{
    for (const sent of [false, true])
    {
        test(`an upload refused goes under nothing newer: ${what}${sent ? ', sent' : ''}`,
            async()=>{
                const r = rig();
                const one = r.texture('one', 'rgba8unorm', USAGE | 0x08);
                r.upload(one, 5, what === 'an upload beside it' ? { width: 32 } : {});
                r.next.refuse = true;
                r.flush();
                write(r, one);
                sent && r.flush();
                await turn();
                r.flush();
                await turn();
                assert.equal(one.bytes ? at(one) : 0, stands);
                assert.equal(beside === undefined || at(one, 40) === beside, true);
                assert.equal(r.backend.uploadFigures().lost, lost);
                r.backend.dispose();
            });
    }
}

test('an upload in a frame whose submit is refused is made again after it', async()=>{
    const { gpu, backend, next, texture, upload } = rig();
    const one = texture();
    const frame = backend.beginFrame();
    upload(one, 7);
    const submits = gpu.count('submit');
    backend.destroyTexture(texture('another'));
    assert.equal(gpu.count('submit'), submits, 'its copy stays in the frame');
    next.refuse = true;
    frame.end();
    assert.equal(at(one), 0);
    await turn();
    assert.equal(at(one), 7);
    backend.dispose();
});

test('a frame with no uploads asks nothing of the device, and a run that ends waits for nothing',
    async()=>{
        const { gpu, backend, texture, upload, next, said, flush } = rig();
        let asked = 0;
        const push = gpu.device.pushErrorScope;
        gpu.device.pushErrorScope = ()=>{
            asked++;
            push();
        };
        flush();
        flush();
        assert.equal(asked, 0);
        const one = texture();
        upload(one, 3);
        next.refuse = true;
        flush();
        assert.equal(asked, 1);
        backend.dispose();
        const submits = gpu.count('submit');
        await turn();
        assert.equal(gpu.count('submit'), submits, 'nothing is made again of a run that ended');
        assert.deepEqual(said, []);
    });
