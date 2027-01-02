/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { KeptCommands } from './kept-commands.mjs';
import { RenamedBuffers } from './renamed-buffers.mjs';

/** An encoder that lists what it is asked, a pass's calls among them, as they are at the call. */
function listing(){
    /** @type {any[][]} */
    const said = [];
    const plain = (/** @type {any} */ value)=>(value instanceof Uint32Array ? [...value]
        : structuredClone(value));
    /** @type {any} */
    const encoder = new Proxy({}, { get: (_, name)=>(/** @type {any[]} */ ...args)=>{
        said.push([name, ...args.map(plain)]);
        return name === 'finish' ? said : encoder;
    } });
    return { said, encoder };
}

/** Every command of an encoder and of a pass the adapter gives. @param {any} encoder */
function every(encoder){
    const descriptor = { label: 'one', occlusionQuerySet: 'set', colorAttachments: [
        { view: 'a', loadOp: 'clear', storeOp: 'store', clearValue: { r: 1, g: 0, b: 0.5, a: 1 } },
        null, { view: 'b', loadOp: 'load', storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    depthStencilAttachment: { view: 'z', depthLoadOp: 'clear', depthStoreOp: 'store',
        depthClearValue: 0.25, depthReadOnly: false, stencilLoadOp: 'load',
        stencilStoreOp: 'store', stencilClearValue: 7, stencilReadOnly: false } };
    const offsets = Uint32Array.of(256, 512);
    // Whole as a list writes them: what is left out is what WebGPU takes it for.
    const from = { texture: 'a', mipLevel: 0, origin: [0, 0, 0] };
    const to = { texture: 'b', mipLevel: 2, origin: [8, 4, 1] };
    const texels = { buffer: 'c', offset: 256, bytesPerRow: 512, rowsPerImage: 4 };
    const size = [4, 4, 1];
    encoder.copyTextureToTexture(from, to, size);
    encoder.copyBufferToTexture(texels, to, size);
    const pass = encoder.beginRenderPass(descriptor);
    pass.beginOcclusionQuery(0);
    pass.setPipeline('p');
    pass.setBlendConstant({ r: 0.1, g: 0.2, b: 0.3, a: 0.4 });
    pass.setStencilReference(9);
    pass.setViewport(0, 1, 2, 3, 0.25, 0.75);
    pass.setScissorRect(4, 5, 6, 7);
    pass.setBindGroup(1, 'g');
    pass.setBindGroup(0, 'h', offsets, 0, 1);
    pass.setBindGroup(2, 'two', offsets, 0, 2);
    pass.setVertexBuffer(2, 'v', 64);
    pass.setIndexBuffer('i', 'uint16', 32);
    pass.draw(3, 1, 5, 0);
    pass.drawIndexed(6, 2, 7, -8);
    pass.endOcclusionQuery();
    pass.end();
    encoder.resolveQuerySet('set', 0, 1, 'r', 0);
    encoder.copyBufferToBuffer('r', 8, 's', 16, 24);
    // The caller fills these again for its next draw.
    offsets[0] = 0;
    from.texture = to.texture = texels.buffer = 'later';
    to.origin[0] = size[0] = 0;
    Object.assign(descriptor.colorAttachments[0] ?? {}, { view: 'later',
        clearValue: { r: 0, g: 0, b: 0, a: 0 } });
    descriptor.depthStencilAttachment.view = 'later';
}

test('every command is encoded as it was given, in order, and nothing before it is asked', ()=>{
    const straight = listing();
    every(straight.encoder);
    const { said, encoder } = listing();
    let made = 0;
    const device = { createCommandEncoder: ()=>{
        made++;
        return encoder;
    } };
    const [before, kept] = [new KeptCommands(device), new KeptCommands(device)];
    for (let submit = 0; submit < 2; submit++)
    {
        every(kept);
        before.copyBufferToBuffer('old', 0, 'new', 0, 4);
        assert.deepEqual([made, said.length], [submit, 0]);
        kept.encode(before);
        // The spare `colours` and `depth` are the descriptor's own, which WebGPU does not read.
        const passes = said.map(([name, ...args])=>[name, ...args.map(one=>{
            const { colours, depth, ...rest } = one?.colours ? one : { ...one, colours: 0 };
            return one?.colours && colours && depth ? rest : one;
        })]);
        assert.deepEqual(passes, [['copyBufferToBuffer', 'old', 0, 'new', 0, 4],
            ...straight.said, ['finish']]);
        said.length = 0;
    }
    assert.ok(kept.empty && before.empty);
    assert.ok(kept.objects.every(one=>one === null), 'nothing of the GPU\'s is held');
});

test('many commands widen the room and lose none', ()=>{
    const { said, encoder } = listing();
    const kept = new KeptCommands({ createCommandEncoder: ()=>encoder });
    for (let k = 0; k < 5000; k++)
    {
        kept.setViewport(k, 1, 2, 3, 0, 1);
    }
    kept.beginRenderPass({ colorAttachments: [] });
    assert.equal(kept.numbers[0], 8);
    kept.clear();
    kept.beginRenderPass({ colorAttachments: [] });
    for (let k = 0; k < 5000; k++)
    {
        kept.setViewport(k, 1, 2, 3, 0, 1);
    }
    kept.encode(new KeptCommands(null));
    assert.deepEqual(said.filter(([name])=>name === 'setViewport').map(([, x])=>x),
        Array.from({ length: 5000 }, (_, k)=>k));
});

function renaming(){
    let made = 0;
    /** @type {string[]} */
    const copies = [];
    /** @type {string[]} */
    const gone = [];
    const buffer = (/** @type {{ size: number, usage: number }} */ { size, usage })=>{
        const name = `b${made++}`;
        return { name, size, usage, destroy: ()=>gone.push(name) };
    };
    /** @type {any} */
    const stats = {};
    const renames = new RenamedBuffers({ createBuffer: buffer }, stats, /** @type {any} */ ({
        copyBufferToBuffer: (/** @type {any} */ from, /** @type {number} */ start,
            /** @type {any} */ to, /** @type {number} */ at, /** @type {number} */ bytes)=>
            copies.push(`${from.name}+${start} ${to.name}+${at} ${bytes}`) }));
    return { renames, stats, copies, gone, buffer };
}

test('a renamed buffer keeps what the write leaves alone, and the old one is given out again', ()=>{
    const { renames, stats, copies, gone, buffer } = renaming();
    const old = buffer({ size: 100, usage: 1 });
    const next = renames.rename(old, 20, 50);
    assert.deepEqual(copies, ['b0+0 b1+0 20', 'b0+50 b1+50 50']);
    // Not in the submit whose draws read it.
    const third = renames.rename(next, 0, 100);
    assert.deepEqual([third.name, copies.length], ['b2', 2]);
    renames.submitted();
    // The last freed, so that one more than is asked for grows old.
    assert.equal(renames.rename(third, 0, 100), next);
    assert.deepEqual([stats.renamed, stats.renamedPast, gone], [3, 0, []]);
    renames.dispose();
    assert.deepEqual(gone.sort(), ['b0', 'b2']);
});

test('an old buffer nobody asks for in sixty submits goes', ()=>{
    const { renames, gone, buffer } = renaming();
    const next = renames.rename(buffer({ size: 100, usage: 1 }), 0, 100);
    for (let k = 0; k < 61; k++)
    {
        assert.deepEqual(gone, []);
        renames.submitted();
    }
    renames.submitted();
    assert.deepEqual(gone, ['b0']);
    assert.notEqual(renames.rename(next, 0, 100), null);
});

test('a submit copies so much and no more, says so, and old buffers are kept to a limit', ()=>{
    const { renames, stats, gone, buffer } = renaming();
    const size = 6 << 20;
    let one = buffer({ size, usage: 1 });
    for (let k = 0; k < 2; k++)
    {
        one = renames.rename(one, 0, 4);
    }
    assert.equal(renames.rename(one, 0, 4), null);
    assert.equal(stats.renamedPast, 1);
    // Whole, it copies nothing.
    for (let k = 0; k < 6; k++)
    {
        one = renames.rename(one, 0, size);
    }
    renames.submitted();
    assert.deepEqual(gone, ['b0', 'b1', 'b2'], 'eight of 6 MiB, 32 MiB kept');
    assert.notEqual(renames.rename(one, 0, 4), null, 'a new submit has its room again');
});
