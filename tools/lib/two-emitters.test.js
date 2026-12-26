/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * That the gate of two emitters can fail: the JavaScript one beside itself is alike, and beside
 * itself with one thing changed is told apart, each thing they answer by itself.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemory } from '@bottlify/cellar';
import '../../modules/cork/src/testing/workspace.preload.js';
import { placeWorkerWorkspace, placeWorkspaceIn, releaseWorkspace }
    from '../../modules/cork/src/emit/workspace.js';
import { emitBatch } from '../../modules/cork/src/runtime/emit-built.js';
import { rowAt, rowOk } from '../../modules/cork/src/runtime/batch-rows.js';
import { CUT, ENTRY_TOP, LABELS, PRIVATE, placeOf }
    from '../../modules/cork/src/runtime/record-words.js';
import { Watch, batchesOf, bodiesOf, changed, compareEmitters, compareRoom, refusedBatches }
    from './two-emitters.mjs';

const FEW = { regions: 3, sequences: 36 };
/** @param {32 | 64} bits */
const few = bits=>[...batchesOf(bits, FEW)];

test('the emitter beside itself is alike at both widths, every option it reads with a case', ()=>{
    const watch = new Watch();
    for (const batches of [few(32), few(64), refusedBatches()])
    {
        const { differences } = compareEmitters(emitBatch, emitBatch, batches, { watch });
        assert.deepEqual(differences, []);
    }
    assert.deepEqual(watch.uncovered(), []);
    assert.ok(watch.read.size > 30, `${watch.read.size} read`);
});

test('the regions a second emitter took itself are counted, none among them', ()=>{
    const batches = few(32);
    let taken = 100;
    const other = changed(emitBatch, ()=>{ taken += 2; });
    const took = ()=>taken;
    assert.equal(compareEmitters(emitBatch, other, batches, { took }).taken, 2 * batches.length);
    assert.equal(compareEmitters(emitBatch, emitBatch, batches, { took }).taken, 0);
});

test('an option no batch gives another way is told', ()=>{
    const batches = few(32).map(batch=>({ ...batch, options: { ...batch.options, later: 1 } }));
    const { uncovered } = compareEmitters((jobs, layout, features, options)=>{
        assert.equal(/** @type {any} */ (options).later, 1);
        return emitBatch(jobs, layout, features, options);
    }, emitBatch, batches);
    assert.deepEqual(uncovered, ['option later (always 1)']);
});

test('one instruction changed in one function of one batch is found, and where it is', ()=>{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const batches = few(bits);
        const at = batches.length >> 1;
        let want = '';
        const other = changed(emitBatch, ({ module }, batch)=>{
            if (batch !== at)
            {
                return;
            }
            // i32.add made i32.sub in the last function that adds: still a valid module.
            const bodies = bodiesOf(module);
            for (let index = bodies.length - 1; index >= 0 && want === ''; index--)
            {
                const [from, end] = bodies[index];
                for (let byte = end - 1; byte > from && want === ''; byte--)
                {
                    if (module[byte] !== 0x6a)
                    {
                        continue;
                    }
                    module[byte] = 0x6b;
                    want = WebAssembly.validate(Uint8Array.from(module))
                        ? `function ${index}, byte ${byte - from}` : '';
                    module[byte] = want === '' ? 0x6a : 0x6b;
                }
            }
        });
        const { differ, differences } = compareEmitters(emitBatch, other, batches);
        assert.notEqual(want, '');
        assert.equal(differ, 1);
        assert.ok(differences[0].startsWith(batches[at].name) && differences[0].endsWith(want),
            `${differences[0]}, not ${want}`);
    }
});

/** The first row of a batch with a region, and where its words begin.
 * @param {import('../../modules/cork/src/runtime/batch-rows.js').BatchRows} rows */
const firstRow = rows=>{
    const row = Array.from({ length: rows.count }, (_, i)=>i).find(i=>rowOk(rows, i)) ?? -1;
    return { row, at: rowAt(rows, row) };
};
/** @type {Record<string, (built: ReturnType<typeof emitBatch>) => boolean | void>} */
const CHANGES = {
    'a block\'s label': ({ rows })=>{
        rows.words[placeOf(rows.words, firstRow(rows).at, LABELS) + 1]++;
    },
    'a cut block': ({ rows })=>{
        for (let row = 0; row < rows.count; row++)
        {
            const at = rowAt(rows, row);
            if (rowOk(rows, row) && rows.words[at + CUT] > 0)
            {
                rows.words[placeOf(rows.words, at, CUT)]++;
                return true;
            }
        }
        return false;
    },
    'a private label': ({ rows })=>{
        const row = Array.from({ length: rows.count }, (_, i)=>i)
            .find(i=>rowOk(rows, i) && rows.words[rowAt(rows, i) + PRIVATE] > 1);
        if (row === undefined)
        {
            return false;
        }
        rows.words[placeOf(rows.words, rowAt(rows, row), PRIVATE)]++;
        return true;
    },
    'the top it is entered at': ({ rows })=>{ rows.words[firstRow(rows).at + ENTRY_TOP] ^= 1; },
    'a region refused': ({ rows })=>{
        const { row } = firstRow(rows);
        rows.words[2 * row] = 0;
        rows.words[2 * row + 1] = rows.text.push('emit: made up') - 1;
    },
    'the words of a refusal': ({ rows })=>{
        const row = Array.from({ length: rows.count }, (_, i)=>i).find(i=>!rowOk(rows, i));
        if (row === undefined)
        {
            return false;
        }
        rows.text[rows.words[2 * row + 1]] += '.';
        return true;
    },
    'what it was emitted under': built=>{ built.options += '0'; },
    'a function\'s bytes': ({ bodies })=>{
        /** @type {NonNullable<typeof bodies>} */ (bodies).items[1]++;
    },
};

/** Batches till one was changed: which has what a change needs moves with the corpus and layouts.
 * @param {() => boolean} done */
function* till(done){
    for (const batch of batchesOf(32))
    {
        if (done())
        {
            return;
        }
        yield batch;
    }
}

for (const [what, change] of Object.entries(CHANGES))
{
    test(`${what}, changed in one batch, is found`, ()=>{
        let done = false;
        const other = changed(emitBatch, built=>{
            done ||= change(built) !== false;
        });
        const { differ } = compareEmitters(emitBatch, other, till(()=>done));
        assert.ok(done, 'no batch has one to change');
        assert.equal(differ, 1);
    });
}

test('a batch no emitter takes, taken or refused in other words, is found', ()=>{
    const batches = refusedBatches();
    for (const other of [
        ()=>emitBatch([], few(32)[0].layout, few(32)[0].features, {}),
        ()=>{ throw new Error('emit: no'); }])
    {
        assert.equal(compareEmitters(emitBatch, other, batches).differ, batches.length);
    }
});

test('where room runs out a region is refused and no other, and the next batch is whole', async()=>{
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    const small = new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true });
    /** @param {number} bytes @param {() => void} go */
    const within = (bytes, go)=>{
        releaseWorkspace();
        placeWorkerWorkspace(small, 0, bytes);
        try
        {
            go();
        }
        finally
        {
            releaseWorkspace();
            placeWorkspaceIn(run);
        }
    };
    const SIZES = [1024, 8192, 32768, 65536, 131072, 262144];
    let refused = 0;
    let kept = 0;
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        for (const batch of few(bits).filter((_, i)=>i % 7 === 0))
        {
            const told = compareRoom(emitBatch, within, batch, SIZES);
            assert.deepEqual(told.differences, [], batch.name);
            refused += told.refused;
            kept += told.kept;
        }
    }
    assert.ok(refused > 20 && kept > 20, `${refused} refused, ${kept} kept`);
    // One that keeps a region it had no room for, half made, is told.
    let tight = false;
    const broken = changed(emitBatch, ({ rows })=>{
        tight && rowOk(rows, 0) && rows.words[rowAt(rows, 0) + ENTRY_TOP]++;
    });
    const { differences } = compareRoom(broken, (bytes, go)=>within(bytes, ()=>{
        tight = true;
        go();
        tight = false;
    }), few(32)[0], [262144]);
    assert.ok(differences.length > 0);
});
