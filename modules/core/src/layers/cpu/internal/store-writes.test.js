/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLinkMemory, createMemory, linkBytes } from '@bottlify/cellar';
import { linkSide } from '../../../system/run-link.js';
import { pieceOf, readPieces, sentIfRoom } from './store-writes.js';

const MIB = 1 << 20;

test('what is kept for the next run is passed over where the arena has no room, and the link'
    + ' goes on', { timeout: 20_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB } });
    const shape = { capacity: 65536 };
    const memory = createLinkMemory({ ...shape, memory: run.memory,
        at: run.place(linkBytes(shape)) });
    /** @type {number[]} */
    const kept = [];
    /** @type {string[]} */
    const said = [];
    /** @type {string[]} */
    const lost = [];
    const process = linkSide({ handlers: { executor: {
        known: (/** @type {Uint8Array} */ body, /** @type {number} */ n)=>void kept.push(body.length + n),
        departs: (/** @type {string} */ detail)=>void said.push(detail),
        past: ()=>true,
    } }, lost: detail=>lost.push(detail) });
    const worker = linkSide({ handlers: {}, lost: detail=>lost.push(detail) });
    const engine = process.open(run.link(memory.a, process.handlers));
    const executor = worker.open(run.link(memory.b, worker.handlers));
    engine.serve().catch(()=>{});
    executor.serve().catch(()=>{});
    // Every range of a megabyte and more is taken, as by a program that filled its memory.
    /** @type {number[]} */
    const taken = [];
    for (let at = 0; at >= 0;)
    {
        at = run.place(MIB / 2, { wait: false });
        at >= 0 && taken.push(at);
    }
    const send = sentIfRoom((body, n)=>void executor.tell('executor', 'known', [body, n]),
        detail=>void executor.tell('executor', 'departs', [detail]));
    const settled = ()=>executor.call('executor', 'past', []);
    const body = new Uint8Array(MIB + 12);
    assert.equal(send(body, 0), false, 'no room: passed over');
    assert.equal(send(body, 0), false);
    await settled();
    assert.equal(said.length, 1, 'said once');
    assert.match(said[0], /not kept for the next: link: a record of/);
    assert.deepEqual(kept, []);
    // A piece of the list finds room where no megabyte does.
    assert.equal(send(new Uint8Array(65536), 3), true);
    await settled();
    assert.deepEqual(kept.splice(0), [65536 + 3]);
    taken.forEach(at=>run.give(at));
    assert.equal(send(body, 0), true, 'room again: it goes');
    await settled();
    assert.deepEqual(kept, [body.length]);
    assert.deepEqual(lost, []);
    assert.throws(()=>sentIfRoom(()=>{
        throw new RangeError('another');
    }, ()=>{})(body, 0), /another/);
    executor.close();
    engine.close();
});

test('the pieces of a list are read in order, to one that is missing or says none follows', ()=>{
    const bodies = new Map([0, 1, 2, 4].map(n=>[pieceOf('a/1', n), Uint8Array.of(n)]));
    const space = /** @type {any} */ ({ with: (/** @type {string} */ name,
        /** @type {(body: Uint8Array) => unknown} */ take)=>bodies.has(name)
        ? take(/** @type {Uint8Array} */ (bodies.get(name))) : undefined });
    /** @type {number[]} */
    const read = [];
    assert.equal(readPieces(space, 'a/1', body=>read.push(body[0]) > 0), 3);
    assert.deepEqual(read.splice(0), [0, 1, 2]);
    assert.equal(readPieces(space, 'a/1', body=>read.push(body[0]) > 0 && body[0] < 1), 2);
    assert.deepEqual(read, [0, 1]);
    assert.equal(readPieces(space, 'a/2', ()=>true), 0);
});
