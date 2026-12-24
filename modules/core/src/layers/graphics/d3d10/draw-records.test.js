/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DrawRecord, DrawRecords } from './draw-records.js';

/** Every object of `gpu`'s reachable from a value by its open properties. @param {any} value */
const heldIn = value=>{
    const seen = new Set();
    /** @type {string[]} */
    const found = [];
    const look = (/** @type {any} */ one)=>{
        if (one === null || typeof one !== 'object' || seen.has(one))
        {
            return;
        }
        seen.add(one);
        if (one.gpuObject)
        {
            found.push(one.gpuObject);
        }
        Reflect.ownKeys(one).forEach(key=>look(one[key]));
    };
    look(value);
    return found;
};

const gpu = (/** @type {string} */ gpuObject)=>({ gpuObject });

/** @param {DrawRecord} record @param {number} streams */
const fill = (record, streams)=>{
    record.pipeline = /** @type {any} */ (gpu('pipeline'));
    record.target = gpu('target');
    record.targets.push(record.target, null, gpu('second target'));
    record.depth = gpu('depth');
    for (let slot = 0; slot < streams; slot++)
    {
        record.stream(slot, slot === 1 ? null : gpu(`stream ${slot}`), slot, 16);
    }
    record.indices(gpu('indices'), 'uint16', 6);
    record.cut(1, 2, 5, 9);
    record.vertexStage.begin(1);
    record.pixelStage.begin(2);
    record.vertexStage.putBuffer(0, gpu('constants'), 0, 64);
    record.vertexStage.put(1, gpu('view'));
    record.pixelStage.put(3, gpu('sampler'));
    record.pixelStage.putBuffer(4, gpu('more constants'), 16, 32);
    record.bind([gpu('tessellated')], [gpu('geometry')]);
    record.reads.add(7);
    record.occlusion = [gpu('counter')];
    record.indirect = { gpu: gpu('arguments'), offset: 0 };
};

test('a draw\'s record used again holds nothing of the frame before, and says the new draw alone',
    ()=>{
        const records = new DrawRecords();
        const record = records.take();
        fill(record, 3);
        // What the record keeps for its next draw, reached while it is handed out.
        const kept = [record.groups.slice(0, 2).flat(), [...record.vertexBuffers],
            record.indexBuffer];
        assert.equal(heldIn(kept).length, 7);
        const clear = { kind: 'clear', target: gpu('cleared') };
        records.give([clear, record]);
        assert.deepEqual(heldIn([record, kept]), []);
        assert.equal(heldIn(clear).length, 1, 'another command is its maker\'s');

        const again = records.take();
        assert.equal(again, record);
        const fresh = new DrawRecord();
        for (const one of [again, fresh])
        {
            one.stream(0, 'stream', 4, 8);
            one.vertexStage.begin(1);
            one.pixelStage.begin(1);
            one.vertexStage.put(2, 'view');
            one.pixelStage.putBuffer(0, 'constants', 0, 16);
            one.bind();
            one.into(['target']);
        }
        assert.deepEqual(again.groups, fresh.groups);
        assert.deepEqual(again.vertexBuffers, ['stream', null, null].map((buffer, slot)=>buffer
        && fresh.vertexBuffers[slot]), 'the slots past its own are empty');
        assert.deepEqual(again.targets, fresh.targets);
        assert.deepEqual([again.scissor, again.indexBuffer, again.occlusion, again.indirect,
            again.reads.all()], [null, null, null, null, []]);
        assert.notEqual(records.take(), record, 'and is one draw\'s at a time');
    });

test('no more records are kept than the larger of the last two frames had draws', ()=>{
    const records = new DrawRecords();
    /** A frame of so many draws; how many of its records were used before. @param {number} draws */
    const frame = draws=>{
        const taken = Array.from({ length: draws }, ()=>records.take());
        const known = taken.filter(record=>seen.has(record)).length;
        taken.forEach(record=>seen.add(record));
        records.give(taken);
        return known;
    };
    /** @type {Set<DrawRecord>} */
    const seen = new Set();
    assert.equal(frame(5000), 0);
    assert.equal(frame(300), 300);
    assert.equal(frame(300), 300, 'the frame before had more, and they are let go of now');
    assert.equal(frame(5000), 300);
    assert.equal(frame(300), 300);
    assert.equal(frame(5000), 5000, 'two sizes in turn keep the larger');
});
