/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { fieldsOf, recordFrom, runCustomAction, serveCustomAction } from './remote.js';
import { liesIn } from '../../../system/buffer-now.js';

const start = { library: 'example.dll', entry: 'Install' };
const memory = ()=>createMemory({ memory: { hot: 16 << 20 } });
/** @param {string} detail */
const lost = detail=>assert.fail(detail);

test('the DLL threads get ordered answers and release views before completion', async t=>{
    const run = await memory();
    t.after(()=>run.close());
    const before = run.figures().places;
    const text = '文'.repeat(120000);
    let opened = false;
    let released = 0;
    const result = await serveCustomAction(run, start, ()=>({
        openView: async query=>{
            assert.equal(query, text);
            await new Promise(resolve=>setImmediate(resolve));
            opened = true;
            return [0, 7];
        },
        execute: id=>{
            assert.ok(opened);
            return id;
        },
        release: id=>{
            released = id;
        },
    }), at=>{
        const server = runCustomAction(run, at, async(action, client)=>{
            assert.deepEqual(action, start);
            const [view, executed] = await Promise.all([client.ask('openView', text),
                client.ask('execute', 7, null)]);
            assert.deepEqual(view, [0, 7]);
            assert.equal(executed, 7);
            void client.ask('release', 7);
            return -1;
        }, lost);
        return { settle: ()=>server };
    }, lost);
    assert.equal(result, 0xffffffff);
    assert.equal(released, 7);
    assert.deepEqual(run.figures().places, before);
});

test('MSI streams cross only on read, including a callback into an active request', async t=>{
    const run = await memory();
    t.after(()=>run.close());
    const bytes = new Uint8Array(new SharedArrayBuffer(12));
    bytes.set([21, 22, 23], 7);
    let reads = 0;
    const size = 1 << 29;
    const result = await serveCustomAction(run, start, read=>({
        fetch: ()=>fieldsOf({ fields: [null, 100, 'x', { position: 0,
            stream: { name: 'Binary.data', size, read: ()=>assert.fail('eager read') } }] }),
        readStream: (name, offset, into)=>{
            assert.ok(liesIn(into, run.memory));
            assert.equal(name, 'Binary.data');
            assert.ok(into.length <= 65536);
            if (offset === size - 2)
            {
                assert.equal(into.length, 2);
                into.set([3, 5]);
            }
            else
            {
                into.fill(42);
            }
            reads++;
            return into.length;
        },
        message: async fields=>{
            const record = recordFrom(fields, read);
            assert.deepEqual(record.fields.slice(0, 3), [null, 100, 'x']);
            const field = record.fields[3];
            assert.ok(field && typeof field === 'object');
            const answer = new Uint8Array(2);
            await field.stream.read(field.stream.size - 2, 2, part=>answer.set(part));
            return answer;
        },
    }), at=>({ settle: ()=>runCustomAction(run, at, async(_action, client)=>{
        const record = client.record(await client.ask('fetch'));
        assert.equal(reads, 0);
        const answer = await client.askRecord('message', [], record);
        assert.deepEqual(answer, Uint8Array.of(3, 5));
        assert.equal(reads, 1);
        const field = record.fields[3];
        assert.ok(field && typeof field === 'object');
        /** @type {number[]} */
        const lengths = [];
        await field.stream.read(0, 131075, part=>{
            assert.ok(liesIn(part, run.memory));
            assert.equal(part[0], 42);
            lengths.push(part.length);
        });
        assert.deepEqual(lengths, [65536, 65536, 3]);
        const before = run.figures().places;
        await assert.rejects(async()=>field.stream.read(0, 16, ()=>{
            throw new Error('consumer failed');
        }), /consumer failed/);
        assert.deepEqual(run.figures().places, before);
        record.fields[3] = { position: 0, stream: { size: 9, read: (offset, length, use)=>{
            assert.deepEqual([offset, length], [7, 2]);
            use(bytes.subarray(offset, offset + length));
        } } };
        assert.deepEqual(await client.askRecord('message', [], record), Uint8Array.of(21, 22));
        return 0;
    }, lost) }), lost);
    assert.equal(result, 0);
});

test('a refused launch, an early exit and a failed entry all release the link', async t=>{
    const run = await memory();
    t.after(()=>run.close());
    const before = run.figures().places;
    const calls = ()=>({});
    assert.equal(await serveCustomAction(run, start, calls, ()=>null, lost), null);
    assert.equal(await serveCustomAction(run, start, calls,
        ()=>({ settle: async()=>1 }), lost), null);
    await assert.rejects(serveCustomAction(run, start, calls, at=>({
        settle: ()=>runCustomAction(run, at, async()=>{
            throw new Error('entry failed');
        }, lost),
    }), lost), /entry failed/);
    assert.deepEqual(run.figures().places, before);
});
