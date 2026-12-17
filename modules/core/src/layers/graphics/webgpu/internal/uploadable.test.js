/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeBufferFrom, writeTextureFrom } from './uploadable.js';
import { blockInfo } from './textures.js';

const MIB = 1 << 20;

/** @param {number} length */
function growing(length){
    const memory = new /** @type {any} */ (SharedArrayBuffer)(length + 16,
        { maxByteLength: length + 32 });
    const data = new Uint8Array(memory, 16, length);
    for (let i = 0; i < length; i++)
    {
        data[i] = (i * 13 + (i >>> 12) + (i >>> 20)) % 251;
    }
    return data;
}

function recordingQueue(){
    /** @type {ArrayBufferView[]} */
    const calls = [];
    /** @param {ArrayBufferView} view */
    const record = view=>{
        const buffer = /** @type {any} */ (view.buffer);
        if (buffer.resizable || buffer.growable)
        {
            throw new TypeError('the queue requires fixed capacity');
        }
        calls.push(view);
        return new Uint8Array(buffer, view.byteOffset, view.byteLength);
    };
    return {
        calls,
        /** @param {Uint8Array} target @param {number} offset @param {ArrayBufferView} view */
        writeBuffer(target, offset, view){
            assert.equal(offset % 4, 0);
            assert.equal(view.byteLength % 4, 0);
            target.set(record(view), offset);
        },
        /** @param {any} dest @param {Uint8Array} view @param {any} layout @param {any} size */
        writeTexture(dest, view, layout, size){
            const data = record(view);
            const { texture, origin } = dest;
            const { blockWidth, blockHeight, bytesPerBlock } = texture.info;
            assert.equal(dest.mipLevel, 2);
            assert.equal(layout.bytesPerRow, texture.pitch);
            assert.equal(size.depthOrArrayLayers, 1);
            assert.equal(size.height % blockHeight, 0);
            assert.equal(size.width % blockWidth, 0);
            const x = (origin.x - 8) / blockWidth * bytesPerBlock;
            const y = (origin.y - 12) / blockHeight;
            const z = origin.z - 3;
            const width = size.width / blockWidth * bytesPerBlock;
            for (let row = 0; row < size.height / blockHeight; row++)
            {
                const from = (layout.offset ?? 0) + row * layout.bytesPerRow;
                texture.bytes.set(data.subarray(from, from + width),
                    ((z * texture.rows + y + row) * texture.rowBytes) + x);
            }
        },
    };
}

/** @param {ArrayBufferView[]} calls */
function bounded(calls){
    assert.ok(calls.length);
    for (const view of calls)
    {
        assert.ok(view.buffer.byteLength <= MIB, `staging capacity ${view.buffer.byteLength}`);
        assert.equal(view.buffer, calls[0].buffer);
    }
}

test('a 3 MiB buffer from growable memory keeps its destination offset', ()=>{
    const source = growing(3 * MIB);
    const target = new Uint8Array(source.length + 12);
    const queue = recordingQueue();
    writeBufferFrom(queue, target, 12, source);
    bounded(queue.calls);
    assert.deepEqual(target.subarray(12), source);
});

for (const [format, width, height, layers, padding] of /** @type {const} */ ([
    ['rgba8unorm', 1024, 1024, 1, 0],
    ['bc1-rgba-unorm', 2048, 1040, 2, 128],
    ['bc3-rgba-unorm', 262148, 8, 1, 16],
]))
{
    test(`${format} ${width}x${height}x${layers} crosses by whole blocks`, ()=>{
        const info = blockInfo(format);
        const rowBytes = width / info.blockWidth * info.bytesPerBlock;
        const rows = height / info.blockHeight;
        const pitch = rowBytes + padding;
        const rowsPerImage = rows + (layers > 1 ? 2 : 0);
        const offset = layers > 1 ? 16 : 0;
        const source = growing(offset + pitch * rowsPerImage * layers);
        const bytes = new Uint8Array(rowBytes * rows * layers);
        const texture = { info, pitch, rows, rowBytes, bytes };
        const queue = recordingQueue();
        writeTextureFrom(queue, { texture, mipLevel: 2, origin: { x: 8, y: 12, z: 3 } },
            source, { offset, bytesPerRow: pitch, rowsPerImage },
            { width, height, depthOrArrayLayers: layers }, info);
        bounded(queue.calls);
        for (let row = 0; row < rows * layers; row++)
        {
            const from = offset + (Math.floor(row / rows) * rowsPerImage + row % rows) * pitch;
            assert.deepEqual(bytes.subarray(row * rowBytes, (row + 1) * rowBytes),
                source.subarray(from, from + rowBytes));
        }
    });
}

test('fixed views go to both queue methods whole, even above the staging limit', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    for (const view of [new Uint8Array(2 * MIB), new Uint8Array(new SharedArrayBuffer(2 * MIB)),
        new Uint32Array(memory.buffer, 16, 4)])
    {
        const queue = recordingQueue();
        writeBufferFrom(queue, new Uint8Array(view.byteLength), 0, view);
        assert.equal(queue.calls.length, 1);
        assert.equal(queue.calls[0], view);
        /** @type {ArrayBufferView[]} */
        const seen = [];
        writeTextureFrom({ writeTexture: (_, data)=>seen.push(data) }, {}, view,
            { bytesPerRow: 16 }, { width: 4, height: view.byteLength / 16 });
        assert.equal(seen.length, 1);
        assert.equal(seen[0], view);
    }
});

test('one staging buffer serves growable words and a DataView through growth and shrink', ()=>{
    const queue = recordingQueue();
    const target = new Uint8Array(8);
    const words = new Uint32Array(growing(4).buffer, 16, 1);
    writeBufferFrom(queue, target, 0, words);
    const memory = new /** @type {any} */ (ArrayBuffer)(64, { maxByteLength: 256 });
    for (const size of [64, 256, 24])
    {
        memory.resize(size);
        const source = new DataView(memory, 5, 4);
        source.setUint32(0, size);
        writeBufferFrom(queue, target, 4, source);
        assert.equal(new DataView(target.buffer).getUint32(4), size);
        assert.equal(new Uint32Array(target.buffer)[0], words[0]);
    }
    bounded(queue.calls);
    assert.ok(queue.calls[0].buffer instanceof ArrayBuffer);
});

test('a small growable frame keeps its layout and shares staging with buffer writes', ()=>{
    const queue = recordingQueue();
    const frame = growing(512);
    writeBufferFrom(queue, new Uint8Array(512), 0, frame);
    let writes = 0;
    writeTextureFrom({ writeTexture(destination, data, layout, size){
        writes++;
        assert.equal(data.buffer, queue.calls[0].buffer);
        assert.deepEqual(data, frame);
        assert.deepEqual(layout, { bytesPerRow: 256 });
        assert.deepEqual(size, [2, 2]);
    } }, { texture: {} }, frame, { bytesPerRow: 256 }, [2, 2]);
    assert.equal(writes, 1);
});
