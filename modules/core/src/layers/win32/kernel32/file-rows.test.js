/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHANGE_KINDS, CHANGE_WORDS } from '../../../system/change-kinds.js';
import {
    BASE, CHANGE_AT, CHANGE_WAS, FILE, GENERATION, HOST, LENGTH, LIES, NUMBER, OWNER, PIECES,
    PIECE_BYTES, PIECE_LENGTH, PLACE, READ_AT, SETS, SIZE_HIGH, SIZE_LOW, placesOf,
} from './file-guest.js';
import { ROWS, createFileRows, watchWriters } from './file-rows.js';

/** Where the handles' words are. */
const TABLE = 0x10000000;
/** What every file has. */
const SIZE = 300_000;

/** Rows over a memory of words, and files of so many bytes. `changes`: the process's change words.
 * @param {{ alone?: boolean, changes?: Int32Array | null }} [how] */
function world({ alone = true, changes = null } = {}){
    const words = new Map();
    /** The piece a thread says it copies out of. */
    let reading = -1;
    const versions = new Map();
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
        versionOf: (/** @type {any} */ node)=>versions.get(node.path) ?? 'first',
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
        changes: ()=>changes && { words: changes, at: 0x8000 }, isRead: piece=>piece === reading });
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
        return given.has(handle) && pieceAt(given.get(handle), file.position) !== 0;
    };
    /** Where the piece the guest would read a place from is, by the row it has; 0 for none.
     * @param {number} row @param {number} at */
    const pieceAt = (row, at)=>{
        const number = Math.floor(at / PIECE_LENGTH);
        const file = guest.u32(row + FILE);
        const first = guest.u32(row + PIECES) + placesOf(file, number);
        return [first, first + PIECE_BYTES].find(one=>guest.u32(one + OWNER) === file
            && guest.u32(one + NUMBER) === number
            && guest.u32(one + READ_AT) === guest.u32(row + CHANGE_WAS)) ?? 0;
    };
    return { guest, rows, given, volume, open, read, pieceAt, versions,
        reads(/** @type {number} */ piece){
            reading = piece;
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
        assert.equal(guest.u32(row + SIZE_LOW), SIZE);
        // The guest goes on by ten, and the host asks after it.
        const before = file.position;
        guest.set32(row + PLACE, guest.u32(row + PLACE) + 10);
        rows.taken(file);
        assert.equal(file.position, before + 10);
        assert.equal(guest.u32(row + GENERATION) & HOST, HOST);
    }
    assert.ok(seen.size > 150);
});

test('a piece is filled by a read near the last, or where one of the last was; none for one by'
    + ' itself, an overlapped or unbuffered open, a file a view writes, or beside another process',
()=>{
    const { open, read, view, rows } = world();
    const file = open('C:\\a');
    assert.equal(read(file, 0), false, 'the first by itself');
    assert.equal(read(file, 64), true);
    assert.equal(read(file, 200_000), false, 'far');
    assert.equal(read(file, 290_000), false, 'as far');
    assert.equal(read(file, 200_100), true, 'back where one was');
    assert.equal(read(file, 200_000, PIECE_LENGTH / 2 + 1), true, 'the piece is there yet');
    const said = rows.diagnostics();
    assert.deepEqual([said.large, said.far, said.first, said.filled], [1, 3, 1, 2]);
    const tried = (/** @type {any} */ one)=>read(one, 0) || read(one, 64);
    assert.equal(tried(open('C:\\a', { write: true })), true, 'one that may write it');
    assert.equal(tried(open('C:\\b', { overlapped: true })), false);
    assert.equal(tried(open('C:\\b', { mode: 0x8 })), false);
    view(true);
    assert.equal(tried(open('C:\\b')), false);
    assert.equal(said.viewed, 2);
    const beside = world({ alone: false });
    const other = beside.open('C:\\a');
    assert.equal(beside.read(other, 0) || beside.read(other, 64), false);
    assert.equal(beside.rows.diagnostics().beside, 2);
});

test('a piece is every open\'s of the file, and stays once all are closed: where the volume tells'
    + ' of changes, and till another file has the name', ()=>{
    const words = new Int32Array(CHANGE_WORDS);
    const { open, read, rows, versions, given } = world({ changes: words });
    const filled = ()=>rows.diagnostics().filled;
    const first = open('C:\\a');
    read(first, 0);
    read(first, 64);
    rows.closed(first);
    assert.equal(read(open('C:\\a'), 1000), true, 'the first read of another open');
    assert.equal(filled(), 1);
    // Names changed, and the file by this one is the same yet.
    words[CHANGE_KINDS]++;
    assert.equal(read(open('C:\\a'), 1000), true);
    assert.equal(filled(), 1);
    words[CHANGE_KINDS]++;
    versions.set('C:\\a', 'another');
    const late = open('C:\\a');
    assert.equal(read(late, 1000), false, 'another file of the name has none');
    // An open has the pointer, and what there is, from its first moment.
    const next = open('C:\\a', { read: true });
    rows.opened(8, next);
    assert.ok(given.get(8));
    const alone = world();
    const one = alone.open('C:\\a');
    alone.read(one, 0);
    alone.read(one, 64);
    alone.rows.closed(one);
    alone.read(alone.open('C:\\a'), 1000);
    assert.equal(alone.rows.diagnostics().filled, 2, 'nobody would tell of a change: filled anew');
});

test('the pieces of a read past one\'s end, and a file\'s end in one', ()=>{
    const { open, read, rows } = world();
    const file = open('C:\\a');
    read(file, PIECE_LENGTH - 200);
    assert.equal(rows.read(file, PIECE_LENGTH - 100, 300, 0x9000), 300);
    assert.equal(rows.diagnostics().filled, 2);
    read(file, SIZE - 100);
    assert.equal(rows.read(file, SIZE - 90, 300, 0x9000), 90);
    assert.equal(rows.read(file, SIZE, 300, 0x9000), -1, 'none of it: the volume\'s to say');
});

test('the guest has the file pointer after any read, of a file past 4 GiB by its pieces too', ()=>{
    const { open, read, given, guest, rows, volume } = world();
    const file = open('C:\\a');
    assert.equal(read(file, 100_000), false);
    const row = given.get(4);
    const words = (/** @type {number[]} */ ...at)=>at.map(one=>guest.u32(row + one));
    assert.deepEqual(words(PLACE, BASE, SIZE_LOW, SIZE_HIGH), [100_064, 0, SIZE, 0]);
    guest.set32(row + PLACE, 1000);
    rows.taken(file);
    assert.equal(file.position, 1000);
    // A place past 4 GiB in a file below that.
    read(file, 2 ** 32 + 7);
    rows.taken(file);
    assert.equal(file.position, 2 ** 32 + 71);
    /** @type {any} */ (volume).sizeOf = ()=>2 ** 33;
    read(file, 2 ** 32 + PIECE_LENGTH + 7);
    assert.deepEqual(words(PLACE, BASE, SIZE_HIGH), [71, 2 ** 16 + 1, 2]);
    guest.set32(row + PLACE, 2 * PIECE_LENGTH);
    rows.taken(file);
    assert.equal(file.position, 2 ** 32 + 3 * PIECE_LENGTH);
});

test('a write of the file by any handle empties its pieces, and one that waited does so again as'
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
    read(one, 64);
    assert.equal(rows.diagnostics().filled, filled + 1, 'filled anew');
    const written = /** @type {any} */ (volume).writeOrFetch(two.node, 0, new Uint8Array(1));
    read(one, 64);
    assert.equal(read(one, 64), true, 'a piece of what was there as the write waits');
    finish();
    await written;
    await undefined;
    assert.equal(held(given.get(4)), false, 'and none once it is done');
});

test('beside another process a piece stands while its file\'s word does, then is filled anew',
    ()=>{
        assert.equal(world({ alone: false }).read({ terms: {}, node: {} }, 0), false);
        const words = new Int32Array(CHANGE_WORDS);
        const { guest, open, read, given, rows, volume, pieceAt } = world({ alone: false,
            changes: words });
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
        assert.equal(guest.u32(pieceAt(row, 192) + READ_AT), 1);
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
    assert.equal(files[ROWS + 3].position, 500, 'the last had a row still');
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

test('nothing is written in a piece a thread copies out of: another place is taken, and that one'
    + ' again once it does not', ()=>{
    const { guest, given, open, read, reads, pieceAt, rows } = world();
    // Files enough that every place has been some piece's, and where the next one lies.
    const filled = (/** @type {string} */ name)=>{
        const file = open(name);
        read(file, 0);
        return read(file, 64) ? pieceAt(given.get(4), 64) : 0;
    };
    const first = filled('C:\\first');
    const lies = guest.u32(first + LIES);
    reads(first);
    const seen = new Set();
    for (let k = 0; k < SETS * 6; k++)
    {
        const at = filled(`C:\\${k}`);
        assert.notEqual(at, 0, 'the other of its two places is');
        assert.notEqual(at, first);
        seen.add(at);
    }
    assert.equal(seen.size, SETS * 2 - 1, 'every place but that');
    assert.deepEqual([guest.u32(first + LIES), guest.u32(first + LENGTH)], [lies, PIECE_LENGTH]);
    reads(-1);
    for (let k = 0; k < SETS * 2; k++)
    {
        seen.add(filled(`D:\\${k}`));
    }
    assert.ok(seen.has(first), 'its memory and its place are another\'s again');
    assert.equal(rows.diagnostics().waits, 0);
});

test('bytes that come late for a piece that was not waited for go into no piece', ()=>{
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
        giveWord: ()=>null, alone: ()=>true, isRead: ()=>false });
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
