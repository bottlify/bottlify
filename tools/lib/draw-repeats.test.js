/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countDraws, describeDraws } from './draw-repeats.mjs';

/** Encoders that do nothing, as the browser's are found by the counter. */
function scopeOf(){
    const none = ()=>undefined;
    const names = ['setPipeline', 'setBindGroup', 'setVertexBuffer', 'setIndexBuffer',
        'setViewport', 'setScissorRect', 'setStencilReference', 'setBlendConstant', 'draw',
        'drawIndexed', 'drawIndirect', 'drawIndexedIndirect'];
    class GPURenderPassEncoder {}
    Object.assign(GPURenderPassEncoder.prototype,
        Object.fromEntries(names.map(name=>[name, none])));
    class GPUCommandEncoder {}
    Object.assign(GPUCommandEncoder.prototype, { finish: ()=>'finished' });
    return { GPURenderPassEncoder, GPUCommandEncoder };
}

test('each draw is counted under the first thing it differs in from the one before it', ()=>{
    const scope = scopeOf();
    const told = countDraws(scope);
    const encoder = /** @type {any} */ (new scope.GPUCommandEncoder());
    const [one, two, group, other, mesh, second, list] = Array.from({ length: 7 }, ()=>({}));
    /** @param {number} at  where the uniforms lie in this frame */
    const frame = at=>{
        const pass = /** @type {any} */ (new scope.GPURenderPassEncoder());
        pass.setPipeline(one);
        pass.setBindGroup(0, group, [at]);
        pass.setVertexBuffer(0, mesh, 0);
        pass.setIndexBuffer(list, 'uint16', 0);
        pass.drawIndexed(3);
        pass.drawIndexed(6);
        pass.setBindGroup(0, group, [at + 256]);
        pass.drawIndexed(6);
        pass.setVertexBuffer(0, mesh, 64);
        pass.drawIndexed(6);
        pass.setVertexBuffer(0, second);
        pass.drawIndexed(6);
        pass.setBindGroup(0, other, [at]);
        pass.drawIndexed(6);
        pass.setStencilReference(at / 4096 + 1);
        pass.drawIndexed(6);
        pass.setPipeline(two);
        pass.drawIndexed(6);
        assert.equal(encoder.finish(), 'finished');
    };
    frame(0);
    frame(0);
    frame(4096);
    encoder.finish();
    const figures = told();
    assert.deepEqual([figures.frames, figures.draws], [3, 24]);
    assert.deepEqual(Object.values(figures.after), new Array(8).fill(3));
    assert.deepEqual([figures.again, figures.inOrder, figures.sameFrames], [14, 14, 1]);
    assert.equal(figures.againWhole, 8, 'the third frame\'s uniforms lie elsewhere');
    // The wraps are off again.
    const pass = /** @type {any} */ (new scope.GPURenderPassEncoder());
    pass.draw(3);
    encoder.finish();
    assert.equal(figures.draws, 24);
    assert.match(describeDraws([{ thread: 'graphics', figures }]).join('\n'),
        /3 recordings, 8\.0 draws and 2\.0 bind groups each[^]*12\.5 % {2}nothing but its range/);
});

test('a draw left out moves those after it from their place, and they are found all the same', ()=>{
    const scope = scopeOf();
    const told = countDraws(scope);
    const encoder = /** @type {any} */ (new scope.GPUCommandEncoder());
    for (const counts of [[1, 2, 3, 4], [1, 3, 4, 4]])
    {
        const pass = /** @type {any} */ (new scope.GPURenderPassEncoder());
        counts.forEach(count=>pass.draw(count));
        encoder.finish();
    }
    const { again, inOrder, sameFrames } = told();
    assert.deepEqual([again, inOrder, sameFrames], [3, 1, 0], 'the second 4 was not there');
});

test('what was not seen is not measured, and no zero', ()=>{
    assert.match(describeDraws([])[0], /^not measured/);
    const scope = scopeOf();
    const told = countDraws(scope);
    /** @type {any} */ (new scope.GPURenderPassEncoder()).draw(3);
    assert.deepEqual(describeDraws([{ thread: 'graphics', figures: told() }]),
        ['graphics: not measured: 1 draws, and no recording of them ended']);
});
