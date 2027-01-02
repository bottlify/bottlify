/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHANGE_KINDS, CHANGE_WORDS } from '../../../system/change-kinds.js';
import {
    BASE_LOW, CHANGE_AT, CHANGE_WAS, GENERATION, HOST, LENGTH, PLACE, READERS, SIZE_LOW, WINDOW,
} from './file-guest.js';
import {
    LARGE_BYTES, READS_BY_ONE, ROWS, WINDOW_BYTES, createFileRows, watchWriters,
} from './file-rows.js';

/** Where the handles' words are. */
const TABLE = 0x10000000;
/** What every file has. */
const SIZE = 300_000;

/** Rows over a memory of words, and files of so many bytes. `changes`: the process's change words.
 * @param {{ alone?: boolean, changes?: Int32Array | null }} [how] */
function world({ alone = true, changes = null } = {}){
    const words = new Map();
    let reader = 1;
    let end = 0x1000;
    const given = new Map();
    const guest = /** @type {any} */ ({
        u32: (/** @type {number} */ at)=>words.get(at) ?? 0,
        set32: (/** @type {number} */ at, /** @type {number} */ value)=>void words.set(at, value),
        fill(){}, setBytes(){} });
    let viewed = false;
    /** @type {(value: number) => void} */
    let finish = ()=>{};
    const volume = watchWriters(/** @type {any} */ ({
        open: (/** @type {string} */ path)=>({ path }),
        write: ()=>1, truncate: ()=>1, rename: ()=>true,
        hasWritableView: ()=>viewed,
        writeOrFetch: ()=>new Promise(resolve=>{
            finish = resolve;
        }),
        readInto: (/** @type {any} */ _node, /** @type {number} */ at, /** @type {number} */ length)=>
            Math.max(0, Math.min(length, SIZE - at)),
        changeKind: (/** @type {any} */ node)=>node.path.length,
        sizeOf: ()=>SIZE }), /** @type {any} */ ({
        cut: (/** @type {any} */ node, /** @type {number} */ size)=>rows.cut(node, size),
        written: (/** @type {any} */ node)=>rows.written(node),
        takeAll: ()=>rows.takeAll() }));
    const rows = createFileRows({ guest,
        compareExchange(at, expected, value){
            const was = guest.u32(at);
            was === expected && guest.set32(at, value);
            return was;
        },
        copy(){}, allocate: bytes=>(end += bytes) - bytes, files: ()=>/** @type {any} */ (volume),
        giveWord(handle, row){
            given.set(handle, row);
            words.set(TABLE + handle, row);
            return TABLE + handle;
        }, alone: ()=>alone,
        changes: ()=>changes && { words: changes, at: 0x8000 }, reader: ()=>reader });
    /** @param {string} path @param {any} [more] */
    const open = (path, more = {})=>({ node: volume.open(path, { write: more.write }), position: 0,
        terms: { shareWrite: true }, ...more });
    /** A read of the host's, as ReadFile makes one: whether the guest has bytes of the next.
     * @param {any} file @param {number} at @param {number} [count] @param {number} [handle] */
    const read = (file, at, count = 64, handle = 4)=>{
        given.clear();
        rows.taken(file);
        const got = rows.read(file, at, count, 0x9000);
        file.position = at + (got < 0 ? count : got);
        rows.give(handle, file);
        return given.has(handle) && guest.u32(given.get(handle) + LENGTH) > 0;
    };
    return { guest, rows, given, volume, open, read, readBy(/** @type {number} */ thread){
        reader = thread;
    }, view(/** @type {boolean} */ is){
        viewed = is;
    }, finish: ()=>finish(1) };
}

test('a row given again is of a generation it never had, even while the guest has it, whatever the'
    + ' host did meanwhile; and the file pointer goes with it', ()=>{
    const { guest, given, open, read, rows } = world();
    const file = open('C:\\a');
    const seen = new Set();
    read(file, 0);
    for (let turn = 0; turn < 200; turn++)
    {
        read(file, (turn * 700) % 40_000);
        const row = given.get(4);
        const generation = guest.u32(row + GENERATION);
        assert.equal(generation & HOST, 0);
        assert.ok(!seen.has(generation), `turn ${turn}: ${generation} once more`);
        seen.add(generation);
        assert.deepEqual([guest.u32(row + SIZE_LOW), guest.u32(row + LENGTH) <= LARGE_BYTES],
            [SIZE, true]);
        // The guest goes on by ten, and the host asks after it.
        const before = file.position;
        guest.set32(row + PLACE, guest.u32(row + PLACE) + 10);
        rows.taken(file);
        assert.equal(file.position, before + 10);
        assert.equal(guest.u32(row + GENERATION) & HOST, HOST);
    }
    assert.ok(seen.size > 150);
});

test('a window is filled by the second read near another; none for a far one, an overlapped or'
    + ' unbuffered open, a file a view writes, or beside another process', ()=>{
    const { open, read, view, rows } = world();
    const file = open('C:\\a');
    assert.equal(read(file, 0), false, 'the first by itself');
    assert.equal(read(file, 64), true);
    assert.equal(read(file, 200_000), false, 'far');
    assert.equal(read(file, 199_000), true);
    assert.equal(read(file, 199_000, LARGE_BYTES / 2 + 1), false, 'more than is worth a window');
    assert.deepEqual([rows.diagnostics().large, rows.diagnostics().far], [1, 2]);
    const tried = (/** @type {any} */ one)=>read(one, 0) || read(one, 64);
    assert.equal(tried(open('C:\\a', { write: true })), true, 'one that may write it');
    assert.equal(tried(open('C:\\a', { overlapped: true })), false);
    assert.equal(tried(open('C:\\a', { mode: 0x8 })), false);
    view(true);
    assert.equal(tried(open('C:\\a')), false);
    assert.equal(rows.diagnostics().viewed, 2);
    const beside = world({ alone: false });
    const other = beside.open('C:\\a');
    assert.equal(beside.read(other, 0) || beside.read(other, 64), false);
    assert.equal(beside.rows.diagnostics().beside, 2);
});

test('a window is large where reads follow one another or are of much at a time, and another'
    + ' open\'s once its own is over', ()=>{
    const { open, read, given, guest, rows } = world();
    const length = ()=>guest.u32(given.get(4) + LENGTH);
    const window = ()=>guest.u32(given.get(4) + WINDOW);
    const small = open('C:\\a');
    read(small, 0);
    read(small, 64);
    assert.equal(length(), WINDOW_BYTES, 'the first');
    const first = window();
    read(small, 64 + WINDOW_BYTES);
    assert.equal(length(), LARGE_BYTES, 'past its end');
    const much = open('C:\\b');
    read(much, 100_000, 30);
    read(much, 100_030, 9000);
    assert.equal(length(), LARGE_BYTES, 'of nine thousand at a time');
    const its = window();
    rows.closed(much);
    for (const [path, count, was] of /** @type {[string, number, number][]} */ ([
        ['C:\\c', 9000, its], ['C:\\d', 64, first]]))
    {
        const next = open(path);
        read(next, 0, count);
        read(next, count, count);
        assert.equal(window(), was, `${path}: one nobody has`);
    }
});

test('of a read by itself the guest has the file pointer and no bytes, and seeks anywhere with it',
    ()=>{
        const { open, read, given, guest, rows } = world();
        const file = open('C:\\a');
        for (let count = 1; count < READS_BY_ONE; count++)
        {
            assert.equal(read(file, (count + 1) % 2 * 250_000), false);
            assert.equal(given.size, 0, 'another thread may have it yet');
        }
        assert.equal(read(file, READS_BY_ONE % 2 === 0 ? 100_000 : 150_000), false);
        const row = given.get(4);
        assert.deepEqual([PLACE, BASE_LOW, LENGTH, SIZE_LOW].map(at=>guest.u32(row + at)),
            [0, 100_064, 0, SIZE]);
        // As the guest seeks to a thousand: before the window's start, so it wraps.
        guest.set32(row + PLACE, 1000 - 100_064);
        rows.taken(file);
        assert.equal(file.position, 1000);
        // A place past 4 GiB in a file below that is the host's whole.
        read(file, 2 ** 32 + 7);
        rows.taken(file);
        assert.equal(file.position, 2 ** 32 + 71);
        // A cut is told of by the rows alone where no process has change words.
        read(file, 200_000);
        rows.cut(file.node, 49_000);
        assert.equal(guest.u32(row + GENERATION) & HOST, HOST);
    });

test('a write of the file by any handle empties its windows, and one that waited does so again as'
    + ' it is done', async()=>{
    const { guest, open, read, given, volume, rows, finish } = world();
    const [one, two, other] = [open('C:\\a'), open('C:\\a'), open('C:\\b')];
    const row = (/** @type {any} */ file)=>{
        read(file, 0);
        assert.equal(read(file, 64), true);
        return given.get(4);
    };
    const [first, second, third] = [row(one), row(two), row(other)];
    const held = (/** @type {number} */ at)=>(guest.u32(at + GENERATION) & HOST) === 0;
    volume.write(two.node, 0, new Uint8Array(1));
    assert.deepEqual([held(first), held(second), held(third)], [false, false, true]);
    const { filled } = rows.diagnostics();
    read(one, 64);
    assert.equal(rows.diagnostics().filled, filled + 1, 'filled anew');
    const written = /** @type {any} */ (volume).writeOrFetch(two.node, 0, new Uint8Array(1));
    assert.equal(read(one, 64), true, 'a window of what was there as the write waits');
    finish();
    await written;
    await undefined;
    assert.equal(held(given.get(4)), false, 'and none once it is done');
});

test('beside another process a window stands while its file\'s word does, then is filled anew',
    ()=>{
        assert.equal(world({ alone: false }).read({ terms: {}, node: {} }, 0), false);
        const words = new Int32Array(CHANGE_WORDS);
        const { guest, open, read, given, rows, volume } = world({ alone: false, changes: words });
        const file = open('C:\\a');
        read(file, 0);
        assert.equal(read(file, 64), true);
        const row = given.get(4);
        assert.equal(guest.u32(row + CHANGE_AT), 0x8000 + 4 * 4, 'where its guest looks');
        assert.equal(guest.u32(row + CHANGE_WAS), 0);
        const { filled } = rows.diagnostics();
        words[5]++;
        read(file, 128);
        assert.equal(rows.diagnostics().filled, filled, 'another file\'s');
        words[4]++;
        assert.equal(read(file, 192), true);
        assert.equal(rows.diagnostics().filled, filled + 1);
        assert.equal(guest.u32(row + CHANGE_WAS), 1);
        // A length set to what it is empties nothing.
        const { emptied } = rows.diagnostics();
        /** @type {any} */ (volume).truncate(file.node, SIZE);
        assert.equal(rows.diagnostics().emptied, emptied);
        /** @type {any} */ (volume).truncate(file.node, 49_000);
        assert.equal(rows.diagnostics().emptied, emptied + 1);
        // By a new name it is another word's.
        file.node.path = 'C:\\longer';
        words[CHANGE_KINDS]++;
        words[4]++;
        read(file, 192);
        read(file, 256);
        assert.equal(guest.u32(row + CHANGE_AT), 0x8000 + 9 * 4);
        // One whose pointer another process moves too.
        rows.leave(file);
        file.sharesPointer = true;
        read(file, 0);
        assert.equal(read(file, 64), false);
    });

test('more opens than rows: the one longest unused gives its row up, its file pointer kept', ()=>{
    const { rows, open, guest, given, read } = world();
    const files = Array.from({ length: ROWS + 4 }, (_, k)=>open(`C:\\${k}`));
    const places = new Set();
    files.forEach((file, k)=>{
        read(file, 0);
        read(file, 36 + k);
        places.add(given.get(4));
    });
    assert.equal(places.size, ROWS);
    assert.deepEqual(files.map(({ position })=>position), files.map((_, k)=>100 + k));
    guest.set32(given.get(4) + PLACE, 500);
    rows.takeAll();
    assert.equal(files[ROWS + 3].position, ROWS + 3 + 36 + 500, 'the last had a row still');
});

test('a row that goes to another file is named by none of its handles any more, and a word that is'
    + ' another object\'s by then is left as it is', ()=>{
    const { rows, open, guest, given, read } = world();
    const files = Array.from({ length: ROWS + 1 }, (_, k)=>open(`C:\\${k}`));
    const had = files.map((file, k)=>{
        read(file, 0, 64, 4 * k + 4);
        assert.equal(read(file, 64, 64, 4 * k + 4), true);
        const row = given.get(4 * k + 4);
        if (k === 0)
        {
            // A duplicate has the same open; a third is closed, its number an event's by now.
            read(file, 128, 64, 0x200);
            read(file, 192, 64, 0x204);
            guest.set32(TABLE + 0x204, 0x5001);
        }
        return row;
    });
    assert.equal(had[ROWS], had[0], 'the last has the first\'s row');
    const word = (/** @type {number} */ handle)=>guest.u32(TABLE + handle);
    assert.deepEqual([4, 0x200, 0x204, 4 * ROWS + 4].map(word), [0, 0, 0x5001, had[0]]);
    rows.takeAll();
    assert.deepEqual(files.map((_, k)=>word(4 * k + 4)), files.map(()=>0));
});

test('nothing is written in a window a call in the guest is reading yet: the row has another, and'
    + ' takes them again once none is', ()=>{
    const { guest, given, open, read } = world();
    const file = open('C:\\a');
    /** A window filled anew, and where it lies. @param {number} at */
    const filled = at=>{
        read(file, at);
        return read(file, at + 8) ? guest.u32(given.get(4) + WINDOW) : 0;
    };
    const first = filled(0);
    const row = given.get(4);
    guest.set32(row + READERS, 1);
    const lie = [first];
    for (let turn = 1; turn <= 4; turn++)
    {
        lie.push(filled(turn % 2 === 0 ? 0 : 200_000));
    }
    assert.ok(lie.every(at=>at !== 0) && new Set(lie).size === 5, `${lie}: each another`);
    assert.equal(filled(200_000), 0, 'a reader that never ends leaves the reads to the host');
    guest.set32(row + READERS, 0);
    assert.ok(lie.includes(filled(0)), 'one of those there are');
    guest.set32(row + READERS, 1);
    assert.ok(lie.includes(filled(200_000)), 'and no more is taken of the program\'s memory');
});

test('bytes that come late for a window that was not waited for go into no window', ()=>{
    /** @type {Map<number, string>} */
    const memory = new Map();
    /** @type {(() => void)[]} */
    const late = [];
    let end = 0x1000;
    const words = new Map();
    const guest = /** @type {any} */ ({ u32: (/** @type {number} */ at)=>words.get(at) ?? 0,
        set32: (/** @type {number} */ at, /** @type {number} */ value)=>void words.set(at, value),
        fill(){},
        setBytes: (/** @type {number} */ at, /** @type {any} */ bytes)=>
            void memory.set(at, bytes.of) });
    // Of the first file nothing is here yet, and it comes once the other was read.
    const volume = { sizeOf: ()=>50_000, changeKind: ()=>0,
        readInto: (/** @type {any} */ node, /** @type {number} */ _at,
            /** @type {number} */ length, /** @type {any} */ put)=>
        {
            const give = ()=>put({ of: node.path, length }, 0);
            if (node.path === 'there')
            {
                give();
                return length;
            }
            return new Promise(resolve=>late.push(()=>{
                give();
                resolve(length);
            }));
        } };
    const rows = createFileRows({ guest, files: ()=>/** @type {any} */ (volume), copy(){},
        compareExchange: at=>words.get(at) ?? 0, allocate: bytes=>(end += bytes) - bytes,
        giveWord: ()=>null, alone: ()=>true });
    const open = (/** @type {string} */ path)=>({ node: { path }, position: 0,
        terms: { shareWrite: true } });
    const [away, there] = [open('away'), open('there')];
    for (const at of [0, 64])
    {
        assert.equal(rows.read(away, at, 64, 0x9000), -1);
    }
    assert.equal(late.length, 1, 'asked for, and not waited for');
    rows.read(there, 0, 64, 0x9000);
    assert.equal(rows.read(there, 64, 64, 0x9000), 64);
    late.forEach(come=>come());
    assert.deepEqual([...memory.values()], ['there']);
});

test('the seeks of an open that threads share are the host\'s, as its reads are: between two of the'
    + ' guest\'s own another thread\'s would fit; one thread\'s are the guest\'s', ()=>{
    const { given, open, read, readBy } = world();
    /** Whether the guest has the open's pointer after a read by itself. @param {any} file */
    const seeks = file=>{
        file.at = ((file.at ?? 0) + LARGE_BYTES * 2) % SIZE;
        assert.equal(read(file, file.at), false, 'no window for a read by itself');
        return given.size > 0;
    };
    const own = open('a');
    const shared = open('b');
    for (let count = 1; count < READS_BY_ONE; count++)
    {
        assert.equal(seeks(own) || seeks(shared), false);
    }
    assert.ok(seeks(own) && seeks(shared));
    readBy(2);
    assert.equal(seeks(shared), false);
    readBy(1);
    for (let count = 0; count < READS_BY_ONE * 2; count++)
    {
        assert.equal(seeks(shared), false, 'another has it still');
    }
    assert.ok(seeks(own));
    // Bytes that are here are the guest's all the same.
    read(shared, 0);
    readBy(2);
    assert.ok(read(shared, 64));
});

test('the reads by themselves are told apart: an open\'s first, the short, and where one was', ()=>{
    const { rows, open, read } = world();
    const [one, other] = [open('C:\\a'), open('C:\\a')];
    read(one, 0);
    read(one, 200_000, 8192);
    read(other, 200_100);
    read(open('C:\\b'), 200_100);
    const { far, first, short, again } = rows.diagnostics();
    assert.deepEqual({ far, first, short, again }, { far: 4, first: 3, short: 3, again: 1 });
});
