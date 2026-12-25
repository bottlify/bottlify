/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Codec } from '../layers/filesystem/internal/bundle/codec.js';
import { createUnpacker } from './unpacker.js';
import { crc32 } from '../system/hash.js';
import { DAMAGED, DESK_BYTES, NOT_MADE, openDesk } from './unpacker-desk.js';

const BLOCK = 1 << 16;
const PAGES = 64;

/** Blocks packed by turns with deflate and zstd in a memory, each with its room. @param {number} count */
function blocks(count){
    const memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true });
    let at = 64;
    const take = (/** @type {number} */ length)=>{
        const view = new Uint8Array(memory.buffer, at, length);
        at += length;
        return view;
    };
    /** The words' place, zeroed as it is taken: how often it is out. */
    const desk = { out: 0 };
    const here = take(1024);
    return { desk, run: { memory, place: (/** @type {number} */ length)=>{
        desk.out++;
        here.fill(0);
        assert.ok(length <= here.length);
        return here.byteOffset;
    }, give: ()=>void desk.out-- }, all: Array.from({ length: count }, (_, k)=>{
        const plain = Uint8Array.from({ length: BLOCK }, (__, i)=>(i % 64 < 32 ? k : i * k >>> 3));
        const codec = k % 2 ? Codec.ZSTD : Codec.DEFLATE_RAW;
        const bytes = k % 2 ? zlib.zstdCompressSync(plain) : zlib.deflateRawSync(plain);
        const from = take(bytes.length);
        from.set(bytes);
        return { plain, packed: { codec, from, into: take(BLOCK), wanted: false,
            crc: /** @type {number | null} */ (crc32(bytes)) } };
    }) };
}

test('blocks are unpacked into their rooms on one worker, closed once idle, opened again',
    async()=>{
        const { desk, run, all } = blocks(12);
        const unpacker = createUnpacker({ ...run, idleMs: 30 });
        const [first, ...rest] = all;
        assert.equal(await unpacker.unpack({ ...first.packed, wanted: true }), null,
            'a read does not wait for a worker to start');
        assert.deepEqual(await Promise.all(rest.map(({ packed })=>unpacker.unpack(packed))),
            rest.map(()=>BLOCK));
        rest.forEach(({ plain, packed })=>assert.deepEqual(new Uint8Array(packed.into), plain));
        assert.equal(await unpacker.unpack({ ...first.packed, wanted: true }), BLOCK);
        await new Promise(resolve=>setTimeout(resolve, 120));
        assert.deepEqual(unpacker.counts(),
            { blocks: 12, bytes: 12 * BLOCK, opened: 1, lost: 0 });
        assert.equal(await unpacker.unpack(first.packed), BLOCK);
        assert.equal(unpacker.counts().opened, 2);
        await unpacker.close();
        assert.equal(desk.out, 0, 'its words given back');
        assert.equal(await unpacker.unpack(first.packed), null);
    });

test('one a read waits for goes before those asked ahead, and damaged bytes are left to the caller',
    async()=>{
        const { desk, run, all } = blocks(8);
        const unpacker = createUnpacker({ ...run });
        await unpacker.unpack(all[0].packed);
        /** @type {number[]} */
        const order = [];
        await Promise.all(all.map(({ packed }, index)=>unpacker.unpack({ ...packed,
            wanted: index === 7 }).then(()=>order.push(index))));
        assert.ok(order.indexOf(7) <= 2, `${order}`);
        all[2].packed.from.fill(0xff);
        all[2].packed.into.fill(7);
        assert.equal(await unpacker.unpack(all[2].packed), DAMAGED);
        assert.ok(all[2].packed.into.every(byte=>byte === 7), 'its room is not written');
        assert.equal(await unpacker.unpack({ ...all[2].packed, crc: null }), null,
            'not checked, it does not unpack');
        const stored = { codec: Codec.STORED, from: all[3].packed.into, into: all[3].packed.into,
            crc: crc32(all[3].plain), wanted: false };
        assert.equal(await unpacker.unpack(stored), BLOCK, 'a stored one is checked where it is');
        stored.into[9] ^= 1;
        assert.equal(await unpacker.unpack(stored), DAMAGED);
        assert.equal(unpacker.counts().lost, 0);
        await unpacker.close();
        assert.equal(desk.out, 0, 'its words given back');
    });

test('what a lost worker had is answered once it writes no more, and after three none is opened',
    async()=>{
        const { desk, run, all } = blocks(4);
        /** @type {string[]} */
        const said = [];
        // One that is there, is given a block, and is lost with it.
        const open = async()=>{
            /** @type {(reason: string) => void} */
            let lost = ()=>{};
            return /** @type {any} */ ({ terminate: async()=>{},
                onLost: (/** @type {typeof lost} */ handler)=>{
                    lost = handler;
                },
                post: async(/** @type {{ memory: any, at: number }} */ { memory, at })=>{
                    const there = openDesk(memory, at);
                    there.come();
                    while (there.given(0) === null)
                    {
                        await there.ask(there.asked());
                    }
                    lost('gone');
                },
                lastTurn: async()=>{
                    await new Promise(resolve=>setTimeout(resolve, 10));
                    assert.equal(desk.out, 1, 'its words are not given back yet');
                    said.push('over');
                } });
        };
        const unpacker = createUnpacker({ ...run, open });
        for (let loss = 0; loss < 3; loss++)
        {
            assert.equal(await unpacker.unpack(all[loss].packed), null);
            said.push('answered');
        }
        assert.deepEqual(said, ['over', 'answered', 'over', 'answered', 'over', 'answered']);
        assert.equal(unpacker.takes(false), false);
        assert.equal(await unpacker.unpack(all[3].packed), null);
        assert.equal(unpacker.counts().opened, 3);
        await unpacker.close();
        assert.equal(desk.out, 0);
    });

test('blocks asked for while a worker ends, or where its words find no room, are the caller\'s',
    async()=>{
        const { desk, run, all } = blocks(4);
        const unpacker = createUnpacker({ ...run, idleMs: 0, give: ()=>{
            run.give();
            assert.equal(desk.out, 0, 'one worker\'s words at a time');
        } });
        for (let round = 0; round < 40; round++)
        {
            const made = await unpacker.unpack(all[round % 4].packed);
            assert.ok(made === null || made === BLOCK);
            await new Promise(resolve=>setTimeout(resolve, round % 5));
        }
        await unpacker.close();
        const crowded = createUnpacker({ ...run, place: ()=>{
            throw new Error('no room');
        } });
        for (const { packed } of all)
        {
            assert.equal(await crowded.unpack(packed), null);
        }
        await crowded.close();
    });

test('a place past 4 GiB, and a length, cross the desk as they are', ()=>{
    const memory = new SharedArrayBuffer(DESK_BYTES);
    const [engine, worker] = [openDesk(memory, 0), openDesk(memory, 0)];
    const job = { codec: 2, from: 2 ** 32 * 3 + 2 ** 31 + 5, packed: 77, to: 2 ** 40 - 1,
        length: 9, crc: 0xfedcba98 };
    engine.give(1, job);
    assert.equal(worker.given(0), null);
    assert.deepEqual(worker.given(1), job);
    assert.equal(engine.taken(1), null);
    worker.done(1, NOT_MADE);
    assert.equal(worker.given(1), null);
    assert.equal(engine.taken(1), NOT_MADE);
    assert.equal(engine.taken(1), null, 'taken once');
    engine.give(1, { ...job, crc: null });
    assert.equal(worker.given(1)?.crc, null);
});

test('a close settles once the worker has nothing in hand, what it was not given refused',
    async()=>{
        const { desk, run, all } = blocks(8);
        const unpacker = createUnpacker({ ...run });
        await unpacker.unpack(all[0].packed);
        const answers = all.map(({ packed })=>unpacker.unpack(packed).then(length=>length, ()=>-1));
        await unpacker.close();
        assert.equal(desk.out, 0, 'its words given back');
        assert.deepEqual(await Promise.all(answers), [BLOCK, BLOCK, -1, -1, -1, -1, -1, -1]);
    });
