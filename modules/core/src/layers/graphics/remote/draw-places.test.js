/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What keeps a program off the bytes a draw still to be made reads (`draw-places.js`), by the words
 * of a buffer's block the guest's lock routine reads: a storage is not one to move to, and a lock
 * that may write over it is the host's, from the draw till the graphics worker is past its run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readThrough } from '@bottlify/cellar/advanced';
import { deviceRooms } from '../device-rooms.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3DSWAPEFFECT } from '../d3d9/constants.js';
import { BUFFER, COMMAND, SHADOW } from '../seam/block.js';
import { createShadow } from '../seam/shadow.js';
import { createDrawPlaces } from './draw-places.js';
import { ringReads } from './ring-reads.js';

const UP = 0x10000;
const LENGTH = 256;
const DYNAMIC = 0x200;

/** A device's block over a run's memory, a worker that plays what it was sent as `worker` is run. */
function made(){
    const memory = new WebAssembly.Memory({ initial: 64, maximum: 64, shared: true });
    const ram = new Uint8Array(memory.buffer);
    const words = new Int32Array(memory.buffer);
    const u32 = (/** @type {number} */ at)=>words[(UP + at) / 4];
    let next = 0x1000;
    /** @type {number[]} */
    const waits = [];
    /** @type {Set<number>} */
    const kept = new Set();
    const places = createDrawPlaces(base=>{
        kept.add(base);
        return { missing: 0, letGo: ()=>void kept.delete(base) };
    }, ()=>void waits.push(0));
    /** What is done as the next run is made. */
    let draws = ()=>{};
    /** @type {(() => void)[]} */
    const sent = [];
    const worker = ()=>sent.splice(0).forEach(play=>play());
    /** @type {{ device?: any }} */
    const out = {};
    createDirect3D9(deviceRooms()).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD,
        backBufferCount: 1, backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: 21,
        windowed: true }, out);
    ringReads.on = true;
    const shadow = createShadow({
        allocate: bytes=>{
            const at = next;
            next += Math.ceil(bytes / 4096) * 4096;
            return at;
        },
        guest: portOver(ram.subarray(UP)), device: out.device, ringBytes: 64 << 10,
        shared: ()=>ram, placedRun: at=>at + UP, ringMemory: ()=>memory,
        outsideFrames: wait=>{
            worker();
            return wait();
        },
        name: 'IDirect3DDevice9',
        commands: { take: (/** @type {any} */ records)=>{
            draws();
            records.hand.recorded((/** @type {number} */ at, /** @type {number} */ marks,
                /** @type {number} */ from, /** @type {number} */ to)=>void sent.push(()=>
                void readThrough(memory, at, marks, from, to)), {}, places);
            return 1;
        } },
    });
    // Its block and its ring are made as they are asked for.
    const block = shadow.address();
    ringReads.on = false;
    return { shadow, places, worker, waits, kept, u32,
        put32: (/** @type {number} */ at, /** @type {number} */ value)=>
            void (words[(UP + at) / 4] = value),
        /** A run of one record, in which `its` is done. @param {() => void} its */
        run(its){
            draws = its;
            const head = u32(block + SHADOW.COMMAND_HEAD);
            const at = (UP + u32(block + SHADOW.COMMANDS) + head) / 4;
            words[at] = 1;
            words[(UP + block + SHADOW.COMMAND_HEAD) / 4] = head + 8;
            words[at + COMMAND.BYTES / 4] = 8;
            shadow.sync('a test');
            draws = ()=>{};
        } };
}

test('the block says a storage is read from the draw on, till the worker is past its run', ()=>{
    const m = made();
    const buffer = /** @type {any} */ ({ base: 0x40000, length: LENGTH, usage: DYNAMIC,
        storages: [0x40000, 0x50000], refCount: 1, Lock: ()=>0, Unlock: ()=>0 });
    const block = m.shadow.attachBuffer(buffer);
    const lent = ()=>m.u32(block + BUFFER.LENT);
    const spare = ()=>[m.u32(block + BUFFER.SPARES), m.u32(block + BUFFER.SPARE_FREE)];
    assert.deepEqual([lent(), ...spare()], [0, 0x50000, 1]);
    m.run(()=>assert.equal(m.places.reads(buffer), true));
    assert.equal(lent(), 1, 'a lock that may write over it is the host\'s');
    assert.deepEqual([...m.kept], [0x40000], 'and its frames stay');
    m.shadow.sync('a test');
    assert.equal(lent(), 1, 'the worker has played nothing');
    m.worker();
    m.shadow.sync('a test');
    assert.deepEqual([lent(), m.kept.size], [0, 0]);

    // Moved after a draw of it, as the guest's routine leaves the block, and drawn from again.
    m.put32(block + BUFFER.BASE, 0x50000);
    m.put32(block + BUFFER.SPARES, 0x40000);
    m.put32(block + BUFFER.SPARE_FREE, 0);
    m.run(()=>{
        m.places.reads(buffer);
        buffer.base = 0x50000;
        buffer.renamed(0x40000);
        m.places.reads(buffer);
    });
    assert.deepEqual([lent(), ...spare()], [1, 0x40000, 0], 'nobody moves onto it yet');
    m.shadow.sync('a test');
    assert.equal(spare()[1], 0);
    m.worker();
    m.shadow.sync('a test');
    assert.deepEqual([lent(), ...spare()], [0, 0x40000, 1]);

    // Let go of before the worker is past it: what was its block may be another buffer's.
    m.put32(block + BUFFER.SPARE_FREE, 0);
    m.run(()=>{
        m.places.reads({ base: 0x40000, length: LENGTH });
        buffer.renamed(0x40000);
    });
    m.shadow.forget(buffer);
    const other = { ...buffer, base: 0x60000, storages: [0x60000, 0x40000] };
    delete other.renamed;
    assert.equal(m.shadow.attachBuffer(other), block);
    m.put32(block + BUFFER.SPARE_FREE, 0);
    m.worker();
    m.shadow.sync('a test');
    assert.equal(spare()[1], 0, 'and is not told of the first one\'s');
});

test('a write waits for the run that reads what it goes over, and for no other', ()=>{
    const m = made();
    const buffer = { base: 0x40000, length: LENGTH };
    m.places.beforeWrite(0x40000, LENGTH);
    m.run(()=>m.places.reads(buffer));
    m.places.beforeWrite(0x40000 + LENGTH, LENGTH);
    m.places.beforeWrite(0x40000 - 16, 16);
    assert.equal(m.waits.length, 0);
    m.places.beforeWrite(0x40000 + LENGTH - 4, 4);
    assert.equal(m.waits.length, 1);
    assert.equal(m.places.size(), 0, 'it is anybody\'s then');
});
