/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createForwardReaders } from './forward-readers.js';

const PACKED = 100;

/**
 * Readers over files of fifty blocks each, `depth` blocks ahead and `most` of all of them, what
 * was asked for said and here from then on.
 *
 * @param {{ depth?: number, most?: number, here?: number[] }} [how]
 */
function following({ depth = 8, most = 32, here = [] } = {}){
    const kept = new Set(here);
    /** @type {number[][]} */
    const asked = [];
    /** @type {AbortSignal[]} */
    const signals = [];
    const looked = { times: 0 };
    const readers = createForwardReaders({ depth: ()=>depth * PACKED, most: most * 2 * PACKED,
        block: index=>({ index, offset: index * PACKED, packed: PACKED, length: 2 * PACKED }),
        absent: index=>{
            looked.times++;
            return !kept.has(index);
        },
        lastOf: index=>Math.floor(index / 50) * 50 + 49,
        ask(blocks, left){
            signals.push(left);
            asked.push(blocks.map(block=>block.index));
            blocks.forEach(block=>kept.add(block.index));
        } });
    return { readers, asked, signals, kept, looked };
}

/** @param {number} from @param {number} to */
const run = (from, to)=>Array.from({ length: to - from + 1 }, (_, k)=>from + k);

test('a reader that goes on has what follows asked for, again once half of it is read', ()=>{
    const { readers, asked } = following();
    readers.read(0);
    readers.read(1);
    assert.deepEqual(asked, [], 'one step is not yet a reader that goes on');
    readers.read(2);
    readers.read(2);
    assert.deepEqual(asked, [run(3, 10)]);
    for (const index of run(3, 5))
    {
        readers.read(index);
    }
    assert.equal(asked.length, 1, 'more than half is ahead yet');
    readers.read(6);
    assert.deepEqual(asked.slice(1), [run(11, 14)]);
});

test('a step that asks for nothing looks at no block, and one found gone has the rest looked at',
    ()=>{
        const { readers, asked, kept, looked } = following();
        run(0, 3).forEach(index=>readers.read(index));
        looked.times = 0;
        run(4, 5).forEach(index=>readers.read(index));
        assert.equal(looked.times, 0, 'what was brought is taken as here');
        run(6, 10).forEach(index=>kept.delete(index));
        readers.read(6, { missed: true, end: 6 });
        assert.deepEqual(asked.slice(1), [run(7, 14)]);
    });

test('nothing is asked for a reader that jumps, nor one that goes back', ()=>{
    const { readers, asked } = following();
    for (const index of [10, 30, 20, 40, 11, 45, 3, 9, 8, 7, 6, 5])
    {
        readers.read(index);
    }
    assert.deepEqual(asked, []);
});

test('what is asked for ends with the file, and leaves out what is here', ()=>{
    const { readers, asked } = following({ here: [44, 46] });
    run(41, 49).forEach(index=>readers.read(index));
    assert.deepEqual(asked, [[45, 47, 48, 49]]);
    readers.read(50);
    assert.deepEqual(asked.slice(1), [run(51, 58)], 'one that goes on into the next file');
});

test('three files read in turns are each followed, and one left for reads elsewhere is cancelled',
    ()=>{
        const { readers, asked, signals } = following();
        for (const step of [0, 1, 2])
        {
            [0, 50, 100].forEach(file=>readers.read(file + step));
        }
        assert.deepEqual(asked, [run(3, 10), run(53, 60), run(103, 110)]);
        readers.read(200);
        readers.read(3);
        readers.read(230);
        assert.ok(signals.every(one=>!one.aborted));
        readers.read(210);
        assert.deepEqual(signals.map(one=>one.aborted), [false, true, true],
            'the first stepped since');
    });

test('what lies ahead of all the readers together stays within the most, unpacked', ()=>{
    const { readers, asked } = following({ depth: 8, most: 12 });
    for (const index of [0, 50, 1, 51, 2, 52])
    {
        readers.read(index);
    }
    assert.deepEqual(asked, [run(3, 10), run(53, 56)]);
    run(3, 9).forEach(index=>readers.read(index));
    const ahead = asked.flat().filter(index=>index < 50).length - 7;
    assert.ok(ahead + 4 <= 12, `${ahead} ahead of the first, 4 of the second`);
});

test('one seen by its misses alone goes on where what they brought ends', ()=>{
    const { readers, asked } = following({ here: run(0, 23) });
    readers.read(0, { missed: true, end: 7 });
    readers.read(8, { missed: true, end: 15 });
    readers.read(16, { missed: true, end: 23 });
    assert.deepEqual(asked, [], 'what the last miss brought is still ahead');
    readers.read(24, { missed: true });
    assert.deepEqual(asked, [run(25, 32).filter(index=>index !== 24)]);
});

test('blocks ahead gone before their reader comes have less asked for, down to nothing, and more'
    + ' again as it finds them', ()=>{
    const { readers, asked } = following({ depth: 8, most: 8 });
    [0, 1, 2].forEach(index=>readers.read(index));
    assert.deepEqual(asked, [run(3, 10)]);
    /** Every block it comes to was asked for ahead and is gone. */
    let from = 3;
    for (let losses = 0; losses < 6; losses++)
    {
        const before = asked.length;
        while (asked.length === before && from < 49)
        {
            readers.read(from++, { missed: true });
        }
    }
    const last = asked.at(-1)?.length ?? 0;
    assert.ok(last <= 1, `${asked.map(blocks=>blocks.length)} asked for, loss after loss`);
    const { length } = asked;
    run(50, 149).forEach(index=>readers.read(index));
    assert.ok((asked.at(-1)?.length ?? 0) >= 3 && asked.length > length,
        `${asked.map(blocks=>blocks.length)}`);
});
