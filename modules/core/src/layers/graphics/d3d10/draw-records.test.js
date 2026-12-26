/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    ClearRecord, CommandList, DepthClearRecord, DrawRecord, DrawRecords, PassRequest, WaitingClears,
} from './draw-records.js';
import { D3D10_CLEAR } from './constants.js';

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

/** Frames over records of its own: each answers how many of its draws' were used before. */
const framesOf = ()=>{
    const records = new DrawRecords();
    /** @type {Set<DrawRecord>} */
    const seen = new Set();
    /** @param {number} draws */
    const taken = draws=>Array.from({ length: draws }, ()=>records.take());
    const known = (/** @type {DrawRecord[]} */ list)=>{
        const before = list.filter(record=>seen.has(record)).length;
        list.forEach(record=>seen.add(record));
        return before;
    };
    return { records, taken, known, frame: (/** @type {number} */ draws)=>{
        const list = taken(draws);
        records.give(list);
        return known(list);
    } };
};

test('records nobody took for some frames are let go of', ()=>{
    const { frame } = framesOf();
    assert.equal(frame(5000), 0);
    assert.equal(frame(300), 300);
    assert.equal(frame(5000), 5000, 'two sizes in turn keep the larger');
    for (let after = 0; after < 40; after++)
    {
        assert.equal(frame(300), 300);
    }
    assert.equal(frame(5000), 300, 'a load\'s are not held for the scene after it');
});

test('a frame finds its draws made, however many frames are under way and however many submits'
    + ' each has', ()=>{
    const { records, taken, known, frame } = framesOf();
    for (let turn = 0; turn < 40; turn++)
    {
        const frames = [50, 50, 50, 50].map(taken);
        assert.equal(known(frames.flat()), turn === 0 ? 0 : 200, `turn ${turn}`);
        for (const list of frames)
        {
            records.give([], false);
            records.give(list, false);
            records.give([]);
        }
    }
    assert.equal(frame(200), 200);
});

test('a frame\'s clears are recorded in those of the frame before, which hold none of its targets',
    ()=>{
        const records = new DrawRecords();
        const cleared = records.takeClear();
        cleared.target = gpu('target');
        records.give([cleared, records.take()]);
        assert.deepEqual(heldIn(cleared), []);
        assert.equal(records.takeClear(), cleared);
        assert.ok(records.takeClear() instanceof ClearRecord, 'past them a new one');
        assert.notEqual(records.takeClear(), cleared);
    });

test('a pass is asked for as the last one was not: nothing of it stays in the next', ()=>{
    const pass = new PassRequest();
    const { targets, clearValues } = pass;
    pass.begin(2, true);
    pass.put(0, gpu('first'), [0.25, 0.5, 0.75, 1]);
    pass.put(1, null, null);
    pass.depth({ view: gpu('depth') }, true, false, false,
        { flags: D3D10_CLEAR.DEPTH | D3D10_CLEAR.STENCIL, depth: 0.25, stencil: 7 });
    assert.deepEqual(clearValues, [{ r: 0.25, g: 0.5, b: 0.75, a: 1 }, null]);
    assert.deepEqual({ ...pass.depthStencilAttachment }, { view: gpu('depth'),
        depthReadOnly: undefined, depthLoadOp: 'clear', depthStoreOp: 'store',
        depthClearValue: 0.25, stencilReadOnly: undefined, stencilLoadOp: 'clear',
        stencilStoreOp: 'store', stencilClearValue: 7 });

    pass.begin(1, false);
    pass.put(0, gpu('second'), null);
    pass.depth({ view: gpu('depth') }, true, true, false, null);
    assert.equal(pass.targets, targets, 'the same list');
    assert.deepEqual([...targets, ...clearValues], [gpu('second'), null]);
    assert.deepEqual({ ...pass.depthStencilAttachment }, { view: gpu('depth'),
        depthReadOnly: true, depthLoadOp: undefined, depthStoreOp: undefined,
        depthClearValue: 1, stencilReadOnly: undefined, stencilLoadOp: 'load',
        stencilStoreOp: 'store', stencilClearValue: 0 });
    assert.equal(pass.occlusion, false);

    pass.begin(1, false);
    pass.put(0, gpu('third'), null);
    assert.equal(pass.depthStencilAttachment, undefined, 'a pass without a depth buffer');
    pass.clear();
    assert.deepEqual(heldIn(pass), []);
});

test('clears wait by their target, the last on it in place of the one before, in order', ()=>{
    const waiting = new WaitingClears();
    const clear = (/** @type {string} */ key, /** @type {number} */ depth)=>({ target: { key },
        depth });
    const all = ()=>Array.from({ length: waiting.count }, (_, index)=>waiting.at(index).depth);
    [clear('a', 1), clear('b', 2), clear('c', 3), clear('a', 4)].forEach(one=>waiting.set(one));
    assert.deepEqual(all(), [4, 2, 3]);
    assert.equal(waiting.get('b').depth, 2);
    waiting.delete('a');
    waiting.delete('no such');
    assert.deepEqual(all(), [2, 3]);
    assert.equal(waiting.get('a'), undefined);
    assert.equal(waiting.at(2), undefined);
    waiting.set(clear('a', 5));
    assert.deepEqual(all(), [2, 3, 5]);
});

test('a recording\'s list is an array\'s in every answer, and holds nothing it gave up', ()=>{
    const list = new CommandList();
    /** @type {any[]} */
    let plain = [];
    let state = 7;
    const random = (/** @type {number} */ below)=>{
        state = state * 48271 % 0x7fffffff;
        return state % below;
    };
    const old = { kind: 'old' };
    list.push(old);
    list.cut(0);
    assert.equal(list.includes(old), false);
    assert.equal(list.at(0), null, 'cut and let go of');
    for (let step = 0; step < 3000; step++)
    {
        const kind = random(200);
        if (kind === 0)
        {
            list.clear();
            plain = [];
        }
        else if (kind < 20)
        {
            const left = random(plain.length + 1);
            list.cut(left);
            plain.length = left;
        }
        else
        {
            const command = { step };
            list.push(command);
            plain.push(command);
        }
        assert.equal(list.length, plain.length);
        assert.deepEqual(list.all(), plain);
        const some = plain[random(plain.length || 1)];
        assert.equal(list.at(plain.indexOf(some)), some);
        assert.equal(some === undefined || list.includes(some), true);
    }
});

test('halves of a depth buffer cleared one after another wait as one clear, their own record',
    ()=>{
        const waiting = new WaitingClears();
        const target = { key: '1:0' };
        const { DEPTH, STENCIL } = D3D10_CLEAR;
        const first = new DepthClearRecord().of(target, DEPTH, 0.25, 9);
        waiting.setDepth(first);
        assert.notEqual(waiting.get('1:0'), first, 'the frame\'s record goes to another frame');
        first.clear();
        const held = ()=>{
            const { flags, depth, stencil } = waiting.get('1:0');
            return [flags, depth, stencil];
        };
        assert.deepEqual(held(), [DEPTH, 0.25, 0]);
        waiting.setDepth(new DepthClearRecord().of(target, STENCIL, 0.75, 3));
        assert.deepEqual(held(), [DEPTH | STENCIL, 0.25, 3]);
        waiting.setDepth(new DepthClearRecord().of(target, DEPTH, 0.5, 8));
        assert.deepEqual([waiting.count, ...held()], [1, DEPTH | STENCIL, 0.5, 3]);
        const taken = waiting.get('1:0');
        waiting.delete('1:0');
        assert.deepEqual([taken.flags, taken.depth, taken.stencil], [DEPTH | STENCIL, 0.5, 3],
            'read after it is taken off, as a pass is opened with it');
        waiting.setDepth(new DepthClearRecord().of({ key: '2:0' }, STENCIL, 0.1, 4));
        assert.deepEqual([waiting.get('2:0').flags, waiting.get('2:0').depth], [STENCIL, 1],
            'nothing of the one before it');
    });
