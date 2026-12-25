/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, framesBytes, mapFrame, openFrames, openQuiet, placeOf,
    quietBytes, RoomRefused } from '@bottlify/cellar';
import { createSharedViews } from './shared-views.js';
import { modelViews } from './shared-views-model.fixture.js';
import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

const testRun = await createMemory({ memory: { hot: 16 << 20 } });

/**
 * A process's memory, and a view of a section in it: read in pieces that end where an address
 * is a multiple of `piece`, as frames lying apart are.
 */
function processMemory(piece = 0x10000){
    const bytes = new Uint8Array(0x10000);
    /** How often it was read. */
    const reads = { folds: 0 };
    /** @type {import('../../../system/port.js').FoldRuns} */
    const foldRuns = (at, count, take, seed)=>{
        reads.folds++;
        for (let done = 0; done < count;)
        {
            const size = Math.min(count - done, piece - (at + done) % piece);
            // As a place in the memory, where others here are handed as views.
            seed = take(seed, done, bytes, at + done, size);
            done += size;
        }
        return seed;
    };
    return {
        bytes, reads,
        /** @param {number} process @param {number} address @param {number} offset @param {number} length */
        view: (process, address, offset, length)=>({
            process, address, offset, length,
            foldRuns,
            zero: (/** @type {number} */ at, /** @type {number} */ n)=>bytes.fill(0, at, at + n),
            write: (/** @type {number} */ at, /** @type {Uint8Array} */ data)=>bytes.set(data, at),
        }),
    };
}

test('a write in one process is read in the other once its turn has ended', ()=>{
    const shared = createSharedViews(testRun);
    const section = {};
    const one = processMemory();
    const two = processMemory();
    const first = one.view(1, 0x1000, 0, 64);
    const second = two.view(2, 0x2000, 0, 64);
    shared.attach(section, 64, first);
    shared.attach(section, 64, second);

    shared.enter(1);
    one.bytes[0x1000 + 5] = 0x55;
    one.bytes[0x1000 + 63] = 0x77;
    shared.leave(1);
    assert.equal(two.bytes[0x2000 + 5], 0, 'not before the reader\'s turn');
    shared.enter(2);
    assert.equal(two.bytes[0x2000 + 5], 0x55);
    assert.equal(two.bytes[0x2000 + 63], 0x77, 'a byte past the last whole word too');
    // The reader answers in a byte the writer did not touch: both writes stand.
    two.bytes[0x2000 + 6] = 0x66;
    shared.leave(2);
    shared.enter(1);
    assert.deepEqual([...one.bytes.subarray(0x1005, 0x1007)], [0x55, 0x66]);
    shared.leave(1);
});

test('writes to different bytes in the same turn round are merged, not overwritten', ()=>{
    const shared = createSharedViews(testRun);
    const section = {};
    const one = processMemory();
    const two = processMemory();
    shared.attach(section, 16, one.view(1, 0x100, 0, 16));
    shared.attach(section, 16, two.view(2, 0x200, 0, 16));
    shared.enter(1);
    one.bytes[0x100] = 1;
    shared.leave(1);
    // Process two's turn writes another byte; it began after one's ended.
    shared.enter(2);
    two.bytes[0x201] = 2;
    shared.leave(2);
    shared.enter(1);
    assert.deepEqual([...one.bytes.subarray(0x100, 0x102)], [1, 2]);
});

test('a view of part of a section, a late view, two views in one process, and an unmap', ()=>{
    const shared = createSharedViews(testRun);
    const section = {};
    const one = processMemory();
    const two = processMemory();
    const whole = one.view(1, 0x1000, 0, 32);
    const sibling = one.view(1, 0x3000, 16, 16);
    shared.attach(section, 32, whole);
    shared.attach(section, 32, sibling);
    shared.enter(1);
    one.bytes[0x1000 + 20] = 9;
    shared.leave(1);
    shared.enter(1);
    assert.equal(one.bytes[0x3000 + 4], 9, 'the sibling view sees it the next turn');
    shared.leave(1);

    // A view mapped later starts with what the section holds.
    const late = two.view(2, 0x2000, 0, 32);
    shared.attach(section, 32, late);
    assert.equal(two.bytes[0x2000 + 20], 9);

    // What a view wrote before it was unmapped reaches the others.
    shared.enter(2);
    two.bytes[0x2000] = 4;
    shared.detach(late);
    shared.leave(2);
    shared.enter(1);
    assert.equal(one.bytes[0x1000], 4);
    shared.leave(1);
    assert.equal(shared.diagnostics().sections, 1);
    shared.detach(sibling);
    assert.equal(shared.diagnostics().sections, 0, 'one view left: nothing to agree');
});

test('an unaligned borrow leaves a private snapshot including the last partial word', ()=>{
    const shared = createSharedViews(testRun);
    const section = {};
    const one = processMemory();
    const two = processMemory();
    shared.attach(section, 7, one.view(1, 0x101, 0, 7));
    shared.attach(section, 7, two.view(2, 0x203, 0, 7));
    one.bytes[0x101] = 3;
    shared.leave(1);
    one.bytes[0x107] = 9;
    shared.enter(2);
    assert.deepEqual([...two.bytes.subarray(0x203, 0x20a)], [3, 0, 0, 0, 0, 0, 9]);
    two.bytes[0x204] = 5;
    shared.leave(2);
    shared.enter(1);
    assert.deepEqual([...one.bytes.subarray(0x101, 0x108)], [3, 5, 0, 0, 0, 0, 9]);
});

test('sibling views keep independent edits in one word through repeated flushes', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    /** @type {import('./shared-views.js').SharedView} */
    const first = one.view(1, 0x100, 4, 9);
    shared.attach(mapping, 16, first);
    shared.attach(mapping, 16, two.view(2, 0x200, 4, 9));
    const clean = first.seen;
    one.bytes[0x100] = 7;
    two.bytes[0x201] = 8;
    shared.leave(1);
    const seen = first.seen;
    assert.notEqual(seen, clean, 'first write separates the shared empty index');
    shared.leave(2);
    shared.leave(1);
    assert.equal(shared.diagnostics().flushed, 2);
    assert.equal(first.seen, seen, 'Cellar advances the existing private snapshot');
    shared.enter(1);
    shared.enter(2);
    assert.deepEqual([...one.bytes.subarray(0x100, 0x102)], [7, 8]);
    assert.deepEqual([...two.bytes.subarray(0x200, 0x202)], [7, 8]);
});

test('a section with one view costs a turn nothing', ()=>{
    const shared = createSharedViews(testRun);
    const one = processMemory();
    shared.attach({}, 4096, one.view(1, 0x1000, 0, 4096));
    shared.enter(1);
    shared.leave(1);
    assert.equal(shared.diagnostics().compared, 0);
});

test('a lone small view of a large section keeps no duplicate and survives its last unmap', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    const offset = 0x10000000 - 4098;
    for (const exit of [false, true])
    {
        /** @type {import('./shared-views.js').SharedView} */
        const first = one.view(1, 0x101, offset, 9);
        shared.attach(mapping, 0x10000000, first);
        assert.equal(first.seen, undefined);
        assert.equal(first.section.pages.size, exit ? 2 : 0);
        one.bytes[0x101] = exit ? 5 : 4;
        one.bytes[0x109] = exit ? 8 : 7;
        if (exit)
        {
            shared.forget(1);
        }
        else
        {
            shared.detach(first);
        }
        assert.equal(first.section, undefined);
        one.bytes.fill(0);
        const second = two.view(2, 0x202, offset, 9);
        shared.attach(mapping, 0x10000000, second);
        assert.equal(two.bytes[0x202], exit ? 5 : 4);
        assert.equal(two.bytes[0x20a], exit ? 8 : 7);
        shared.detach(second);
    }
});

test('overlapping unaligned views merge changes on both sides of page boundaries', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    const a = one.view(1, 0x1001, 3, 8400);
    const b = two.view(2, 0x2003, 4, 8400);
    shared.attach(mapping, 9000, a);
    shared.attach(mapping, 9000, b);
    for (const pos of [4, 4094, 4096, 8190, 8192])
    {
        one.bytes[a.address + pos - 3] = 77;
        two.bytes[b.address + pos + 1 - 4] = 88;
    }
    shared.leave(1);
    shared.leave(2);
    shared.enter(1);
    shared.enter(2);
    for (const pos of [4, 4094, 4096, 8190, 8192])
    {
        assert.equal(one.bytes[a.address + pos + 1 - 3], 88);
        assert.equal(two.bytes[b.address + pos - 4], 77);
    }
});

test('refresh replaces even uncommitted edits on a stale view outside its turn', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    shared.attach(mapping, 8200, one.view(1, 0x1000, 0, 8200));
    shared.attach(mapping, 8200, two.view(2, 0x2000, 0, 8200));
    one.bytes[0x1000] = 77;
    shared.leave(1);
    two.bytes[0x3000] = 99;
    shared.enter(2);
    assert.equal(two.bytes[0x2000], 77);
    assert.equal(two.bytes[0x3000], 0);
});

test('a sole guest holds complete pages and preserves the partial edges on reattach', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    const length = 8195;
    /** @type {import('./shared-views.js').SharedView} */
    const all = one.view(1, 0x101, 0, length);
    shared.attach(mapping, length, all);
    one.bytes.fill(17, all.address, all.address + length);
    /** @type {import('./shared-views.js').SharedView} */
    const part = two.view(2, 0x123, 1, length - 2);
    shared.attach(mapping, length, part);
    assert.equal(all.section.pages.size, 3);
    shared.detach(all);
    assert.deepEqual([...part.section.pages.keys()], [0, 2]);
    two.bytes[part.address + 4095] = 77;
    one.bytes.fill(0);
    const again = one.view(1, 0x100, 0, length);
    shared.attach(mapping, length, again);
    assert.equal(one.bytes[again.address], 17);
    assert.equal(one.bytes[again.address + 4096], 77);
    assert.equal(one.bytes[again.address + length - 1], 17);
    const section = part.section;
    shared.detach(part);
    assert.equal(section.pages.size, 0);
    shared.forget(1);
    two.bytes.fill(0);
    shared.attach(mapping, length, two.view(2, 0x100, 0, length));
    assert.deepEqual(two.bytes, one.bytes);
    assert.equal(section.pages.size, 0);
});

test('zeroing a shared page retires its history after the last reader catches up', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    /** @type {import('./shared-views.js').SharedView} */
    const a = one.view(1, 0x101, 0, 4096);
    /** @type {import('./shared-views.js').SharedView} */
    const b = two.view(2, 0x102, 0, 4096);
    shared.attach(mapping, 4096, a);
    shared.attach(mapping, 4096, b);
    one.bytes[a.address] = 9;
    shared.leave(1);
    shared.enter(2);
    assert.equal(b.seen?.size, 1);
    one.bytes[a.address] = 0;
    shared.leave(1);
    assert.equal(a.section.pages.size, 0);
    assert.equal(a.seen?.size, 0);
    assert.equal(b.seen?.size, 1);
    shared.enter(2);
    assert.equal(two.bytes[b.address], 0);
    assert.equal(b.seen?.size, 0);
    two.bytes[b.address] = 9;
    shared.leave(2);
    shared.enter(1);
    assert.equal(one.bytes[a.address], 9);
});

/** A frame table with a controllable wait for readers. @param {number} process */
function mapped(process){
    /** @type {Uint8Array} */
    let bytes = new Uint8Array(65536);
    let writable = true;
    let quiet = true;
    /** @type {import('./shared-views.js').SharedView} */
    const view = {
        process, address: 0, offset: 0, length: bytes.length,
        region: { base: 0, length: bytes.length, writable: true, pages: new Map(),
            copies: { watch: null }, protect: 4 },
        foldRuns: (at, count, take, seed)=>take(seed, 0, bytes.subarray(at, at + count)),
        zero: (at, n)=>bytes.fill(0, at, at + n),
        write: (address, data)=>bytes.set(data, address),
        share: (address, length, other)=>{
            if (other)
            {
                bytes = /** @type {{bytes: Uint8Array} & typeof other} */ (other).bytes;
            }
            return {
                bytes, release: ()=>quiet, takeBack: ()=>quiet,
                makePrivateTogether: ()=>assert.fail('expected a single binding'),
                makePrivate: ()=>{
                    if (writable)
                    {
                        bytes = bytes.slice();
                    }
                    return writable;
                },
            };
        },
    };
    return { view, data: ()=>bytes, deny: ()=>{ writable = false; },
        allow: ()=>{ writable = true; }, wait: ()=>{ quiet = false; },
        leave: ()=>{ quiet = true; } };
}

test('direct peers need no turn copies and keep their mapping if the first process exits', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const [a, b, c] = [1, 2, 2].map(mapped);
    a.view.take = ()=>assert.fail('cannot transfer a direct peer');
    for (const { view } of [a, b, c])
    {
        shared.attach(mapping, 65536, view);
    }
    b.data()[4] = 77;
    assert.equal(a.data()[4], 77);
    shared.leave(2);
    shared.enter(1);
    shared.forget(1);
    assert.equal(shared.diagnostics().excluded.peers, 1);
    assert.equal(shared.diagnostics().compared, 0);
    assert.equal(a.view.section, undefined);
    assert.equal(b.view.seen, undefined);
    c.data()[5] = 44;
    assert.equal(b.data()[5], 44);
    c.wait();
    shared.forget(2);
    assert.equal(shared.diagnostics().direct, 0);
    assert.equal(shared.diagnostics().retiring, 1);
    c.leave();
    shared.leave(2);
    assert.equal(shared.diagnostics().retiring, 0);
    const d = mapped(3);
    shared.attach(mapping, 65536, d.view);
    assert.deepEqual([...d.data().subarray(4, 6)], [77, 44]);
});

test('direct peers agree with a partial range and separate before a private protection', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const a = mapped(1);
    const b = mapped(2);
    const part = processMemory();
    shared.attach(mapping, 65536, a.view);
    shared.attach(mapping, 65536, b.view);
    const edge = part.view(3, 0, 0, 4096);
    shared.attach(mapping, 65536, edge);
    part.bytes[0] = 45;
    shared.leave(3);
    shared.enter(2);
    assert.equal(b.data()[0], 45);
    b.data()[1] = 78;
    shared.leave(2);
    shared.enter(3);
    assert.equal(part.bytes[1], 78);
    shared.detach(edge);
    a.deny();
    assert.equal(shared.prepareCopy(a.view), false);
    assert.equal(a.data(), b.data());
    a.allow();
    assert.equal(shared.prepareCopy(a.view), true);
    a.view.region?.pages?.set(0, 8);
    a.data()[1] = 53;
    a.data()[4096] = 7;
    shared.leave(1);
    shared.enter(2);
    assert.equal(b.data()[1], 78);
    assert.equal(b.data()[4096], 7);
    b.data()[2] = 21;
    shared.leave(2);
    shared.enter(1);
    assert.equal(a.data()[2], 0);
    shared.forget(1);
    shared.forget(2);
});

test('a sole survivor returns to normal paging after an old reader leaves', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const a = mapped(1);
    const b = mapped(2);
    shared.attach(mapping, 65536, a.view);
    shared.attach(mapping, 65536, b.view);
    assert.ok(b.view.binding);
    let allowed = false;
    b.view.binding.takeBack = ()=>allowed;
    shared.detach(a.view);
    assert.equal(shared.diagnostics().pending, 1);
    allowed = true;
    shared.leave(1);
    assert.equal(shared.diagnostics().pending, 0);
    assert.equal(b.view.binding, undefined);
    b.data()[4] = 9;
    shared.detach(b.view);
    const c = mapped(3);
    shared.attach(mapping, 65536, c.view);
    assert.equal(c.data()[4], 9);
});

test('flat snapshots live in the run and the last handle releases every retained page', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const shared = createSharedViews(run);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    /** @type {import('./shared-views.js').SharedView} */
    const a = one.view(1, 0, 0, 16384);
    const b = two.view(2, 0, 0, 16384);
    shared.attach(mapping, 16384, a);
    one.bytes[0] = 123;
    shared.attach(mapping, 16384, b);
    assert.ok(liesIn(a.section.pages.get(0), run.memory));
    shared.detach(b);
    assert.equal(shared.diagnostics().storedBytes, 0);
    shared.detach(a);
    assert.equal(shared.diagnostics().storedBytes, 4096);
    shared.close(mapping);
    assert.equal(shared.diagnostics().storedBytes, 0);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    run.close();
});

test('closing the last handle keeps live views but frees the entire history on exit', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    shared.attach(mapping, 4096, one.view(1, 0, 0, 4096));
    shared.attach(mapping, 4096, two.view(2, 0, 0, 4096));
    shared.close(mapping);
    one.bytes[3] = 45;
    shared.forget(1);
    assert.equal(two.bytes[3], 45);
    shared.forget(2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('protecting one frame leaves the other binding intact and exit releases both', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const a = mapped(1);
    const b = mapped(2);
    const frame = 65536;
    for (const { view } of [a, b])
    {
        view.length = 2 * frame;
        shared.attach(mapping, 2 * frame, view);
    }
    assert.equal(shared.diagnostics().direct, 2);
    assert.ok(shared.prepareCopy(a.view, frame, frame + 4096));
    assert.equal(shared.diagnostics().direct, 1);
    assert.equal(a.view.parts?.[0].cow, undefined);
    assert.equal(a.view.parts?.[1].cow, true);
    shared.close(mapping);
    shared.forget(1);
    shared.forget(2);
    assert.equal(shared.diagnostics().direct, 0);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('exit drops every independent window of the same process', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const a = one.view(1, 0, 0, 4096);
    /** @type {import('./shared-views.js').SharedView} */
    const b = one.view(1, 4096, 0, 4096);
    shared.attach(mapping, 4096, a);
    shared.attach(mapping, 4096, b);
    one.bytes[0] = 9;
    shared.close(mapping);
    shared.forget(1);
    assert.ok(!b.section);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('untouched section frames share an empty index and retire at their last unmap', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const size = 0x10000000;
    const one = processMemory();
    const two = processMemory();
    /** @type {import('./shared-views.js').SharedView} */
    const first = one.view(1, 0, 0, 0x10000);
    /** @type {import('./shared-views.js').SharedView} */
    const next = two.view(2, 0, 0x10000, 0x10000);
    shared.attach(mapping, size, first);
    shared.attach(mapping, size, next);
    const clean = first.section;
    const second = next.section;
    assert.equal(clean.pages, second.pages);
    two.bytes[17] = 123;
    shared.detach(next);
    assert.notEqual(clean.pages, second.pages);
    assert.equal(clean.pages.size, 0);
    assert.equal(second.pages.get(16)[17], 123);
    shared.detach(first);
    shared.attach(mapping, size, first);
    assert.notEqual(first.section, clean, 'empty frame metadata was discarded');
    assert.equal(one.bytes[17], 0);
    two.bytes.fill(0);
    shared.attach(mapping, size, next);
    assert.equal(next.section, second);
    assert.equal(two.bytes[17], 123);
    assert.equal(shared.diagnostics().storedBytes, 0);
    assert.equal(second.pages, first.section.pages);
    shared.close(mapping);
    shared.forget(1);
    shared.forget(2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('clean flat views share no mutable histories and release them again after clearing', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const a = processMemory();
    const b = processMemory();
    /** @type {import('./shared-views.js').SharedView} */
    const first = a.view(1, 0x123, 0, 0x4000);
    /** @type {import('./shared-views.js').SharedView} */
    const second = b.view(2, 0x200, 0, 0x4000);
    shared.attach(mapping, 0x4000, first);
    shared.attach(mapping, 0x4000, second);
    const empty = first.section.pages;
    assert.equal(first.seen, empty);
    assert.equal(second.seen, empty);
    a.bytes[first.address + 0xfff] = 9;
    shared.leave(1);
    assert.notEqual(first.seen, empty);
    assert.equal(second.seen, empty);
    b.bytes[second.address + 0xffe] = 7;
    shared.leave(2);
    assert.notEqual(second.seen, first.seen);
    assert.equal(second.seen?.get(0)?.[0xfff], 0);
    shared.enter(1);
    shared.enter(2);
    assert.equal(a.bytes[first.address + 0xffe], 7);
    assert.equal(b.bytes[second.address + 0xfff], 9);
    a.bytes.fill(0);
    shared.leave(1);
    shared.enter(2);
    assert.equal(first.seen, empty);
    assert.equal(second.seen, empty);
    assert.equal(first.section.pages, empty);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    shared.close(mapping);
    shared.detach(first);
    shared.detach(second);
});

test('a late attach failure leaves no hidden view, pages or stale read on retry', ()=>{
    const frame = 65536;
    const size = 2 * frame;
    let left = 1;
    const shared = createSharedViews({ memory: testRun.memory, give: testRun.give,
        place: bytes=>{
            if (!left--)
            {
                throw new Error('test full');
            }
            return testRun.place(bytes);
        } });
    const section = {};
    const owner = wideView(1, size);
    const failed = wideView(2, size);
    shared.attach(section, size, owner.view);
    for (let at = 0; at < size; at += 4096)
    {
        owner.bytes[at] = 33;
    }
    assert.throws(()=>shared.attach(section, size, failed.view), /test full/);
    assert.equal(shared.diagnostics().sections, 0);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    assert.equal(failed.view.parts, undefined);
    failed.bytes[0] = 100;
    shared.leave(2);
    owner.bytes[frame + 1] = 42;
    left = 2;
    failed.bytes.fill(0);
    shared.attach(section, size, failed.view);
    assert.deepEqual(failed.bytes, owner.bytes);
    shared.close(section);
    shared.forget(1);
    shared.forget(2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

/** @param {number} process @param {number} size */
function wideView(process, size){
    const bytes = new Uint8Array(size);
    /** @type {import('./shared-views.js').SharedView} */
    const view = { process, address: 0, offset: 0, length: size,
        foldRuns: (at, count, take, seed)=>take(seed, 0, bytes.subarray(at, at + count)),
        zero: (at, count)=>bytes.fill(0, at, at + count),
        write: (at, data)=>bytes.set(data, at) };
    return { bytes, view };
}

test('failed remap retains earlier stored frames for the next reader', ()=>{
    const shared = createSharedViews(testRun);
    const section = {};
    const size = 2 * 65536;
    const owner = wideView(1, size);
    const reader = wideView(2, size);
    shared.attach(section, size, owner.view);
    owner.bytes[0] = 5;
    owner.bytes[65536] = 8;
    owner.bytes[65536 + 4096] = 12;
    shared.detach(owner.view);
    const write = reader.view.write;
    reader.view.write = (at, data)=>{
        if (at >= 65536)
        {
            throw new Error('test write failure');
        }
        write(at, data);
    };
    assert.throws(()=>shared.attach(section, size, reader.view), /test write failure/);
    assert.equal(shared.diagnostics().storedBytes, 3 * 4096);
    reader.view.write = write;
    reader.bytes.fill(0);
    shared.attach(section, size, reader.view);
    assert.deepEqual(reader.bytes, owner.bytes);
    shared.close(section);
    shared.forget(2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('a failed direct join gives both the current and earlier frame back', ()=>{
    const shared = createSharedViews(testRun);
    const section = {};
    const size = 2 * 65536;
    const owner = wideView(1, size);
    const other = wideView(2, size);
    let restored = 0;
    let released = 0;
    owner.view.share = ()=>({ takeBack: ()=>{ restored++; return true; },
        makePrivate: ()=>true, makePrivateTogether: ()=>true, release: ()=>true });
    other.view.share = address=>{
        if (address)
        {
            throw new Error('test join failure');
        }
        return { takeBack: ()=>true, makePrivate: ()=>true, makePrivateTogether: ()=>true,
            release: ()=>{ released++; return true; } };
    };
    shared.attach(section, size, owner.view);
    assert.throws(()=>shared.attach(section, size, other.view), /test join failure/);
    assert.equal(restored, 2);
    assert.equal(released, 1);
    assert.equal(shared.diagnostics().direct, 0);
    assert.equal(shared.diagnostics().pending, 0);
    shared.close(section);
    shared.forget(1);
});

test('a later read failure cannot hide an already merged page from its reader', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const owner = wideView(1, 8192);
    const reader = wideView(2, 8192);
    shared.attach(mapping, 8192, owner.view);
    shared.attach(mapping, 8192, reader.view);
    owner.bytes[0] = 17;
    const read = owner.view.foldRuns;
    owner.view.foldRuns = (at, length, take, seed)=>{
        // The first page is handed over, the next is not to be had.
        read(at, 4096, take, seed);
        throw new Error('test read');
    };
    assert.throws(()=>shared.leave(1), /test read/);
    owner.view.foldRuns = read;
    shared.enter(2);
    assert.equal(reader.bytes[0], 17);
    shared.close(mapping);
    shared.detach(reader.view);
    shared.detach(owner.view);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('failed refresh of a new reader drops its borrowed first page', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const owner = wideView(1, 8192);
    const reader = wideView(2, 8192);
    shared.attach(mapping, 8192, owner.view);
    owner.bytes.fill(17);
    const write = reader.view.write;
    reader.view.write = (at, data)=>{
        if (at === 4096)
        {
            throw new Error('test refresh');
        }
        write(at, data);
    };
    assert.throws(()=>shared.attach(mapping, 8192, reader.view), /test refresh/);
    assert.equal(reader.view.seen, undefined);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    shared.close(mapping);
    shared.detach(owner.view);
});

test('a failed survivor refresh leaves every frame connected until detach succeeds', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const size = 2 * 65536;
    const owner = wideView(1, size);
    const reader = wideView(2, size);
    shared.attach(mapping, size, owner.view);
    let blocked = true;
    const write = reader.view.write;
    reader.view.write = (at, data)=>{
        if (blocked && at >= 65536)
        {
            throw new Error('test refresh');
        }
        write(at, data);
    };
    shared.attach(mapping, size, reader.view);
    owner.bytes[0] = 81;
    owner.bytes[65536] = 82;
    reader.bytes[1] = 20;
    assert.throws(()=>shared.detach(owner.view), /test refresh/);
    assert.equal(shared.diagnostics().sections, 2);
    owner.bytes[0] = 91;
    reader.bytes[65537] = 30;
    blocked = false;
    shared.detach(owner.view);
    assert.equal(reader.bytes[0], 91);
    assert.equal(reader.bytes[1], 20);
    assert.equal(reader.bytes[65536], 82);
    assert.equal(reader.bytes[65537], 30);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    shared.close(mapping);
    shared.detach(reader.view);
});

test('removing a clean sibling does not snapshot the current survivor', ()=>{
    let full = true;
    const shared = createSharedViews({ memory: testRun.memory, give: testRun.give,
        place: bytes=>{
            assert.ok(!full, 'a current survivor already owns these bytes');
            return testRun.place(bytes);
        } });
    const section = {};
    const a = wideView(1, 65536);
    const b = wideView(2, 65536);
    shared.attach(section, 65536, a.view);
    shared.attach(section, 65536, b.view);
    a.bytes.fill(61);
    shared.detach(b.view);
    assert.equal(shared.diagnostics().compared, 2 * 65536);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    full = false;
    shared.detach(a.view);
    b.bytes.fill(0);
    shared.attach(section, 65536, b.view);
    assert.deepEqual(b.bytes, a.bytes);
    shared.close(section);
    shared.detach(b.view);
});

test('exiting with the last closed views never saves discarded bytes', ()=>{
    const shared = createSharedViews({ memory: testRun.memory, give: testRun.give,
        place: ()=>assert.fail('an unreachable frame must not allocate') });
    const section = {};
    const a = mapped(1);
    const b = mapped(1);
    const partial = wideView(1, 8192);
    shared.attach(section, 65536, a.view);
    shared.attach(section, 65536, b.view);
    shared.attach(section, 65536, partial.view);
    shared.close(section);
    a.data()[7] = 77;
    partial.bytes[0] = 88;
    const before = shared.diagnostics().compared;
    shared.forget(1);
    assert.equal(a.view.section, undefined);
    assert.equal(b.view.section, undefined);
    assert.equal(partial.view.section, undefined);
    assert.equal(shared.diagnostics().compared, before);
    assert.equal(shared.diagnostics().sections, 0);
    assert.equal(shared.diagnostics().direct, 0);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('a different process behind a direct representative still needs the last writes', ()=>{
    const shared = createSharedViews(testRun);
    const section = {};
    const a = mapped(1);
    const b = mapped(2);
    const partial = wideView(1, 8192);
    shared.attach(section, 65536, a.view);
    shared.attach(section, 65536, b.view);
    shared.attach(section, 65536, partial.view);
    shared.close(section);
    partial.bytes[1] = 55;
    shared.forget(1);
    assert.equal(b.data()[1], 55);
    shared.forget(2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('a refused private history keeps both direct mappings intact and retryable', ()=>{
    let denied = true;
    const shared = createSharedViews({ memory: testRun.memory, give: testRun.give,
        place: bytes=>{
            if (denied)
            {
                throw new RoomRefused('test full', 'none');
            }
            return testRun.place(bytes);
        } });
    const section = {};
    const a = mapped(1);
    const b = mapped(2);
    shared.attach(section, 65536, a.view);
    shared.attach(section, 65536, b.view);
    b.data()[1] = 21;
    assert.equal(shared.prepareCopy(a.view), false);
    assert.equal(a.data(), b.data());
    assert.equal(shared.diagnostics().direct, 1);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    assert.equal(a.view.cow, undefined);
    denied = false;
    assert.ok(shared.prepareCopy(a.view));
    assert.notEqual(a.data(), b.data());
    assert.equal(a.data()[1], 21);
    a.view.region?.pages?.set(0, 8);
    a.data()[1] = 44;
    shared.leave(1);
    shared.enter(2);
    assert.equal(b.data()[1], 21);
    shared.close(section);
    shared.forget(1);
    shared.forget(2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('one protection change separates all direct frames together or none of them', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const size = 2 * 65536;
    const a = wideView(1, size);
    const b = wideView(2, size);
    let allowed = false;
    let calls = 0;
    a.view.share = ()=>({ takeBack: ()=>true, release: ()=>true,
        makePrivate: ()=>assert.fail('individual separation'),
        makePrivateTogether: bindings=>{
            assert.equal(bindings.length, 2);
            calls++;
            return allowed;
        } });
    b.view.share = a.view.share;
    shared.attach(mapping, size, a.view);
    shared.attach(mapping, size, b.view);
    a.bytes[0] = 43;
    a.bytes[65536] = 44;
    b.bytes.set(a.bytes);
    assert.equal(shared.prepareCopy(b.view), false);
    assert.equal(shared.diagnostics().direct, 2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    assert.ok(b.view.parts?.every(part=>!part.cow && part.binding));
    allowed = true;
    assert.equal(shared.prepareCopy(b.view), true);
    assert.equal(calls, 2);
    assert.equal(shared.diagnostics().direct, 0);
    assert.equal(shared.diagnostics().sections, 2);
    assert.ok(b.view.parts?.every(part=>part.cow && !part.binding));
    b.bytes[1] = 22;
    shared.leave(2);
    shared.enter(1);
    assert.equal(a.bytes[1], 22);
    shared.close(mapping);
    shared.forget(1);
    shared.forget(2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('a late flat protection failure drops prepared histories from the whole selection', ()=>{
    let left = 1;
    const shared = createSharedViews({ memory: testRun.memory, give: testRun.give,
        place: bytes=>{
            if (left-- <= 0)
            {
                throw new RoomRefused('test full', 'none');
            }
            return testRun.place(bytes);
        } });
    const mapping = {};
    const size = 2 * 65536;
    const a = wideView(1, size);
    shared.attach(mapping, size, a.view);
    a.bytes.fill(11);
    assert.equal(shared.prepareCopy(a.view), false);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    assert.ok(a.view.parts?.every(part=>!part.cow && !part.seen));
    left = 2;
    assert.ok(shared.prepareCopy(a.view));
    assert.equal(shared.diagnostics().storedBytes, size);
    shared.close(mapping);
    shared.detach(a.view);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('Cellar separates two live aliases in one protection change and frees the pages', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 }, threads: 2 });
    t.after(()=>run.close());
    const frame = 65536;
    const size = 2 * frame;
    const nullFrame = run.place(frame);
    const table = new Uint32Array(run.memory.buffer, run.place(16), 4);
    for (let i = 0; i < table.length; i++)
    {
        mapFrame(table, nullFrame, i, -1);
    }
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 4 })), slots: 4,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: 4, pageCount: run.pages.count })) });
    assert.equal(space.map(0, 2 * size), 'ok');
    const shared = createSharedViews(run);
    const mapping = {};
    /** @param {number} at @param {number} count */
    const read = (at, count)=>new Uint8Array(run.memory.buffer, placeOf(table, at), count);
    /** @param {number} address @returns {import('./shared-views.js').SharedView} */
    const view = address=>({ address, length: size, offset: 0, process: 1,
        foldRuns: (at, count, take, seed)=>take(seed, 0, read(at, count)),
        region: { base: address, length: size, writable: true, pages: new Map(), protect: 4,
            copies: { watch: null } },
        write: (at, data)=>read(at, data.length).set(data),
        zero: (at, count)=>read(at, count).fill(0),
        share: space.share });
    const a = view(0);
    const b = view(size);
    shared.attach(mapping, size, a);
    shared.attach(mapping, size, b);
    read(0, 1)[0] = 17;
    read(frame, 1)[0] = 19;
    assert.equal(read(size, 1)[0], 17);
    assert.equal(read(size + frame, 1)[0], 19);
    assert.equal(shared.diagnostics().direct, 2);
    assert.equal(shared.prepareCopy(b, size, size + frame + 4096), true);
    assert.equal(shared.diagnostics().direct, 0);
    b.region?.pages?.set(size, 8);
    b.region?.pages?.set(size + frame, 8);
    read(size, 1)[0] = 23;
    read(size + frame, 1)[0] = 24;
    read(size + frame + 4096, 1)[0] = 25;
    shared.leave(1);
    shared.enter(1);
    assert.equal(read(0, 1)[0], 17);
    assert.equal(read(frame, 1)[0], 19);
    assert.equal(read(frame + 4096, 1)[0], 25);
    shared.close(mapping);
    shared.forget(1);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    assert.equal(space.unmap(0, 2 * size), true);
    assert.equal(space.figures().shared, 0);
    space.close({ end: true });
});

test('capture skips private, partial, shared and closed views', ()=>{
    const shared = createSharedViews(testRun);
    const section = {};
    const one = processMemory();
    const two = processMemory();
    const take = ()=>assert.fail('transferred a frame with another owner');
    const F = 65536;
    const partial = { ...one.view(1, 0, 0, 4096), take };
    shared.attach(section, F, partial);
    one.bytes[3] = 9;
    shared.detach(partial);
    const copy = { ...one.view(1, 0, 0, F), take, cow: true };
    shared.attach(section, F, copy);
    shared.detach(copy);
    const a = { ...one.view(1, 0, 0, F), take };
    const b = { ...two.view(2, 0, 0, F), take };
    shared.attach(section, F, a);
    shared.attach(section, F, b);
    assert.equal(two.bytes[3], 9);
    one.bytes[3] = 81;
    shared.detach(a);
    assert.equal(two.bytes[3], 81);
    shared.close(section);
    shared.detach(b);
    const { reservedBytes, noExclusiveFrame, excluded, capture } = shared.diagnostics();
    assert.equal(reservedBytes, 0);
    assert.equal(noExclusiveFrame, 4);
    assert.deepEqual(excluded, {
        partial: 1, cow: 1, views: 1, closed: 1, pages: 0, peers: 0, otherRun: 0,
    });
    assert.equal(capture.tried, 0);
});

test('missing transfer hooks distinguish external backing and count whole mappings', ()=>{
    const shared = createSharedViews(testRun);
    const one = processMemory();
    const view = one.view(1, 0, 0, 65536);
    shared.attach({}, 65536, view);
    shared.detach(view);
    const before = shared.diagnostics();
    const external = { ...one.view(1, 0, 4096, 65536), external: true };
    shared.attach({}, 131072, external);
    shared.detach(external);
    const { noTransfer, unavailable, noExclusiveFrame } = shared.diagnostics();
    assert.equal(noTransfer, 2);
    assert.equal(noExclusiveFrame, 0);
    assert.deepEqual(before.unavailable, { missing: 1, external: 0 });
    assert.deepEqual(unavailable, { missing: 1, external: 1 });
});

test('a process leaving transfers its last frame or keeps the sparse path on refusal', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    let tried = 0;
    const F = 65536;
    const a = { ...one.view(1, 0, 0, F), take: ()=>{
        tried++;
        return null;
    } };
    shared.attach(mapping, F, a);
    one.bytes[F - 1] = 31;
    shared.forget(1);
    assert.equal(tried, 1);
    const b = two.view(2, 0, 0, F);
    shared.attach(mapping, F, b);
    assert.equal(two.bytes[F - 1], 31);
    shared.close(mapping);
    shared.forget(2);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('a short tail is saved before the full frames change owners and can fail for retry',
    async t=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        t.after(()=>run.close());
        const F = 65536;
        const size = 2 * F + 16;
        const mapping = {};
        let full = true;
        let taken = 0;
        const shared = createSharedViews({ memory: run.memory, pages: run.pages, give: run.give,
            place: count=>{
                if (full)
                {
                    throw new RoomRefused('no room for the tail', 'none');
                }
                return run.place(count);
            } });
        const pages = run.pages;
        const a = pages.take();
        const b = pages.take();
        assert.ok(a && b);
        const first = new Uint8Array(run.memory.buffer, a.page * F, F);
        const second = new Uint8Array(run.memory.buffer, b.page * F, F);
        const owner = wideView(1, size);
        owner.view.take = (at, length, into)=>{
            assert.equal(at, 0);
            assert.equal(length, 2 * F);
            assert.equal(into, pages);
            taken++;
            return [a.page, b.page];
        };
        const read = owner.view.foldRuns;
        owner.view.foldRuns = (at, count, take, seed)=>{
            assert.ok(at >= 2 * F, 'read a transferable frame');
            return read(at, count, take, seed);
        };
        shared.attach(mapping, size, owner.view);
        first[3] = 15;
        second[4] = 22;
        owner.bytes[2 * F + 9] = 17;
        assert.throws(()=>shared.detach(owner.view), RoomRefused);
        assert.equal(taken, 0);
        assert.equal(shared.diagnostics().reservedBytes, 0);
        assert.equal(owner.view.parts?.length, 3);
        second[4] = 33;
        full = false;
        shared.detach(owner.view);
        assert.equal(taken, 1);
        const reader = wideView(2, size);
        shared.attach(mapping, size, reader.view);
        assert.equal(reader.bytes[3], 15);
        assert.equal(reader.bytes[F + 4], 33);
        assert.equal(reader.bytes[2 * F + 9], 17);
        shared.close(mapping);
        shared.detach(reader.view);
        assert.equal(shared.diagnostics().reservedBytes, 0);
    });

test('random turns over random views show every write as a section kept byte by byte does', ()=>{
    let refreshed = 0;
    let flushed = 0;
    for (let seed = 1; seed <= 60; seed++)
    {
        let state = seed * 2654435761 >>> 0;
        /** @param {number} below */
        const random = below=>{
            state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
            return (state >>> 8) % below;
        };
        const shared = createSharedViews(testRun);
        const model = modelViews();
        const [real, plain] = [0, 1].map(()=>[1, 2, 3].map(()=>processMemory(
            [0x10000, 4096, 1000][seed % 3])));
        const mappings = [{ size: 9000 }, { size: 4096 }, { size: 70000 }];
        /** @type {{ mapping: any, process: number, view: any, twin: any }[]} */
        const open = [];
        /** Where the next view of each process lies: none over another. */
        const next = [3, 0, 77];
        const attach = ()=>{
            const mapping = mappings[random(mappings.length)];
            const process = 1 + random(3);
            const offset = random(3) ? random(mapping.size - 1) : 0;
            const length = 1 + random(Math.min(14000, mapping.size - offset));
            const address = next[process - 1];
            if (address + length > 0x10000)
            {
                return;
            }
            next[process - 1] = address + length + random(5000);
            const view = real[process - 1].view(process, address, offset, length);
            shared.attach(mapping, mapping.size, view);
            const twin = model.attach(mapping, mapping.size, { process, address, offset, length,
                bytes: plain[process - 1].bytes });
            open.push({ mapping, process, view, twin });
        };
        for (let k = 0; k < 5; k++)
        {
            attach();
        }
        for (let step = 0; step < 120; step++)
        {
            const process = 1 + random(3);
            shared.enter(process);
            model.enter(process);
            for (let writes = random(4); writes > 0; writes--)
            {
                const mine = open.filter(one=>one.process === process);
                const one = mine[random(mine.length || 1)];
                if (one)
                {
                    const at = one.view.address + random(one.view.length);
                    const byte = random(3) ? 1 + random(255) : 0;
                    real[process - 1].bytes[at] = byte;
                    plain[process - 1].bytes[at] = byte;
                }
            }
            if (random(20) === 0)
            {
                attach();
            }
            if (random(25) === 0 && open.length > 1)
            {
                const [gone] = open.splice(random(open.length), 1);
                shared.detach(gone.view);
                model.detach(gone.twin);
            }
            shared.leave(process);
            model.leave(process);
            real.forEach((one, k)=>assert.ok(Buffer.compare(one.bytes, plain[k].bytes) === 0,
                `seed ${seed}, step ${step}: process ${k + 1} sees what it should`));
        }
        const counts = shared.diagnostics();
        flushed += counts.flushed;
        refreshed += counts.refreshed;
        open.forEach(({ view })=>shared.detach(view));
    }
    assert.ok(flushed > 1000 && refreshed > 1000, `${flushed} took writes, ${refreshed} shown`);
});

/** Eight sections of page-file memory, two views each, and two views of one file: `turns`. */
function quietProcess(){
    const shared = createSharedViews(testRun);
    const owners = [processMemory(), processMemory()];
    for (let k = 0; k < 8; k++)
    {
        const mapping = {};
        shared.attach(mapping, 4096, owners[0].view(1, k * 4096, 0, 4096));
        shared.attach(mapping, 4096, owners[k % 2].view(1 + k % 2, (k % 2 ? k : k + 8) * 4096, 0,
            4096));
    }
    /** @type {number[]} */
    const none = [];
    const node = {};
    for (const address of [0, 4096])
    {
        shared.files.attach(/** @type {any} */ ({ node, offset: 0, length: 4096, address,
            process: 1, region: {}, writes: { take: ()=>none }, release: ()=>{},
            whenHere: ()=>assert.fail('nothing was written') }));
    }
    return { shared, turns: (/** @type {number} */ count)=>{
        for (let k = 0; k < count; k++)
        {
            shared.enter(1);
            shared.leave(1);
        }
    } };
}

test('turns of a process that wrote nothing make no garbage, whatever it shares', async()=>{
    const { shared, turns } = quietProcess();
    const TURNS = 2000;
    turns(20 * TURNS);
    const compared = shared.diagnostics().compared;
    const bytes = await bytesMadeIn(['kernel32/shared-views.js', 'kernel32/file-views.js'],
        ()=>turns(TURNS), { windows: 5, interval: 256 });
    assert.ok(shared.diagnostics().compared > compared, 'and every view was looked at');
    assert.ok(bytes / TURNS < 1, `${(bytes / TURNS).toFixed(1)} bytes a turn`);
});

test('a look at a view reads what lies together at once, however many pages, and again only past'
    + ' a page it wrote', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    const size = 15 * 4096;
    shared.attach(mapping, size, one.view(1, 4096, 0, size));
    shared.attach(mapping, size, two.view(2, 100, 0, size));
    const folds = (/** @type {() => void} */ work)=>{
        const before = [one.reads.folds, two.reads.folds];
        work();
        return [one.reads.folds - before[0], two.reads.folds - before[1]];
    };
    assert.deepEqual(folds(()=>shared.enter(1)), [0, 1]);
    assert.deepEqual(folds(()=>shared.leave(1)), [1, 0]);
    shared.enter(1);
    one.bytes[4096 + 5 * 4096 + 9] = 1;
    one.bytes[4096 + 9 * 4096] = 2;
    shared.leave(1);
    // One look at the other's, then its own: to the first write, to the second, to the end.
    // Its pages lie across the section's, so what is left of one may be written in two.
    const [others, own] = folds(()=>shared.enter(2));
    assert.equal(others, 1);
    assert.ok(own <= 5, `${own} reads for two writes`);
    assert.deepEqual([two.bytes[100 + 5 * 4096 + 9], two.bytes[100 + 9 * 4096]], [1, 2]);
});

test('a look begun inside another is refused, and the one after it is as any', ()=>{
    const shared = createSharedViews(testRun);
    const mapping = {};
    const one = processMemory();
    const two = processMemory();
    shared.attach(mapping, 64, one.view(1, 0, 0, 64));
    const other = two.view(2, 0, 0, 64);
    shared.attach(mapping, 64, other);
    const { foldRuns } = other;
    other.foldRuns = (at, length, take, seed)=>{
        shared.leave(1);
        return foldRuns(at, length, take, seed);
    };
    assert.throws(()=>shared.leave(2), /inside another/);
    other.foldRuns = foldRuns;
    two.bytes[3] = 9;
    shared.leave(2);
    shared.enter(1);
    assert.equal(one.bytes[3], 9);
});
