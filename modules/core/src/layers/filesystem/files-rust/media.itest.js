/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { rustModule } from '../../../system/rust-module.js';
import { logHost } from '../../log/testing.fixture.js';
import { guestOver, NO_HEAP } from '../../win32/common/guest.fixture.js';
import { createDriveFunctions, mountPointsOf, volumeName } from '../../win32/kernel32/drives.js';
import { createFileTimeFunctions, fileAttributes, msToFileTime,
    setSystemTime } from '../../win32/kernel32/filetime.js';
import { encodeAnsi } from '../../win32/kernel32/locale.js';
import { createProfileFunctions } from '../../win32/kernel32/profile.js';
import { createVolume } from '../../win32/kernel32/vfs.js';
import { buildIso } from '../internal/iso/build.js';
import { isIsoImage, openIso, SECTOR_SIZE } from '../internal/iso/iso9660.js';
import { createIsoSource } from '../internal/iso/source.js';
import { createMemoryStore } from '../internal/memory-store.fixture.js';
import { createOverlay } from '../internal/tree.js';
import { createFilesystemModule } from '../module.js';
import { FILES_32, FILES_64, SOURCE_SHA256 } from './files.bytes.js';
import { createFileTree, openFileTree } from './files.js';

const FOUR = 2 ** 32;
const W = 0x80000000;
const NOW = 1709302393123;
const SPACE = 0x80000;
const PATH = 0x200;
const SECTION = 0x500;
const KEY = 0x800;
const VALUE = 0xa00;
const EXTRA = 0xe00;
const SECOND = 0x1000;
const RESULT = 0x2000;
const RUNS = 0x6800;
const REPLY = 0x6900;
const BODY = 65529;
const CATALOG = 0x51000;
const INDEX = 0x60000;
const RECORD = 0x70000;
const COUNT = 0x71000;
const NIL = [0, 0, 0, 0];

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];

/** @param {number} seed @returns {(limit: number) => number} */
function random(seed){
    return limit=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / FOUR * limit);
    };
}

/** @param {4 | 8} width @param {number} [slots] @param {number} [space] */
async function setup(width, slots = 96, space = SPACE){
    const reserve = width === 8 ? FOUR : space * 2;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 4 });
    assert.equal(run.address, width === 8 ? 'i64' : 'i32');
    const owner = createFileTree(run, slots);
    const tree = openFileTree(run, owner.place);
    const k = tree.numbers;
    const start = run.place(reserve, { reaching: true, name: 'fsdisc' });
    const base = width === 8 ? FOUR - 65536 : Math.ceil(start / 65536) * 65536;
    run.reach(start, base - start, base - start + space);
    const buffer = bufferReaching(run.memory, base + space);
    const bytes = new Uint8Array(buffer, base, space);
    const view = new DataView(buffer, base, space);
    const record = new Uint32Array(buffer, base + RECORD, k.MEDIA_BYTES / 4);
    const state = new Uint8Array(buffer, owner.place.word * 4, owner.bytes);
    const local = new Uint8Array(buffer, tree.local * 4, tree.bytes);
    const clean = local.slice();
    assert.equal(record.length, 24);
    assert.ok(CATALOG + k.CATALOG_BYTES < INDEX);
    assert.equal(k.SECTOR_MASK + 1, SECTOR_SIZE);
    assert.equal(k.ISO_HEADER, 25);
    assert.equal(k.ISO_ENTRY_BYTES, 40);
    if (width === 8)
    {
        assert.ok(base + BODY < FOUR && base + BODY + 8 > FOUR && base + RECORD > FOUR);
    }
    bytes.fill(0xcc);
    const output = new Uint32Array(buffer, base + COUNT, 64);
    /** @param {number} offset @param {number} size @param {number} [ready] */
    const span = (offset, size, ready = size)=>[...pair(base + offset), size, ready];
    /** @param {number} at @param {string | null} name */
    function text(at, name){
        if (name === null)
        {
            return NIL;
        }
        for (let i = 0; i < name.length; i++)
        {
            view.setUint16(at + i * 2, name.charCodeAt(i), true);
        }
        return span(at, name.length * 2);
    }
    /** @param {number} op @param {number[][]} args @param {number} [id]
     * @param {number} [aux] @param {number} [offset] @param {number} [ready] */
    function media(op, args, id = 0, aux = 0, offset = 0, ready = k.MEDIA_BYTES){
        record.fill(0);
        args.forEach((range, i)=>record.set(range, i * 4));
        const before = record.slice();
        const code = tree.media(op, id, aux, ...pair(offset),
            ...span(RECORD, k.MEDIA_BYTES, ready));
        assert.deepEqual(record, before);
        return code;
    }
    /** Compare every byte, allowing only an explicit disc miss reply.
     * @param {number} expected @param {() => number} send @param {number[]} [reply] */
    function refuse(expected, send, reply = []){
        const before = bytes.slice();
        const old = state.slice();
        new Uint32Array(before.buffer, REPLY, 3).set(reply);
        for (let i = 0; i < 2; i++)
        {
            assert.equal(send(), expected);
            before.set(bytes.subarray(RECORD, RECORD + k.MEDIA_BYTES), RECORD);
            assert.deepEqual(bytes, before);
            assert.deepEqual(state, old);
            assert.deepEqual(local, clean);
        }
    }
    /** @param {number} op @param {number} [id] @param {string | null} [name]
     * @param {number} [size] @param {number} [time] */
    function call(op, id = 0, name = null, size = 0, time = 0){
        const open = op === k.OPEN_FILE;
        const words = open || [k.SEEK, k.FILE_SIZE, k.POSITION].includes(op) ? 2 : 0;
        const [low, high] = text(PATH, name);
        const units = name?.length ?? 0;
        return tree.call(op, id, ...pair(time), ...open ? [3, size] : pair(size),
            low, high, units, units, ...NIL, ...words ? span(COUNT, words) : NIL);
    }
    /** @param {number} op @param {number} id @param {number} number @param {number} n */
    function transfer(op, id, number, n){
        assert.equal(tree.call(op, id, ...pair(op === k.WRITE_FILE ? NOW : 0), number, 0,
            ...span(RESULT, n), ...span(BODY, 8192), ...span(COUNT, 1)), 0);
        assert.equal(output[0], n);
    }
    // cold: one memory and one set of typed views for the full program.
    return { width, k, bytes, view, base, media, span, text, refuse, call, transfer, output,
        run, tree, owner, local, clean, state, record,
        close(complete = true){
            tree.dispose();
            if (complete)
            {
                owner.dispose();
            }
            run.give(start);
            run.close();
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */

/** @param {Trial} trial */
function guards({ k, span, text, media, refuse, tree, owner, view, state, local, run }){
    const args = [span(SECTION, 8), NIL, NIL, NIL, NIL, span(RESULT, 8)];
    const send = ()=>media(k.LOCAL_FILE, args);
    refuse(k.NEED_REPLY, ()=>media(k.LOCAL_FILE, args, 0, 0, 0, k.MEDIA_BYTES - 1));
    refuse(k.UNSUPPORTED, ()=>media(0xffffffff, args));
    for (const [at, code] of [k.NEED_A, k.NEED_B, k.NEED_C, k.NEED_D, k.NEED_E,
        k.NEED_OUT].entries())
    {
        const saved = args[at];
        args[at] = span(0x6000, 8, 7);
        refuse(code, send);
        args[at] = saved;
    }
    for (const addr of [tree.local * 4, owner.place.word * 4, 0])
    {
        args[0] = [...pair(addr), 8, 8];
        refuse(k.BAD_RANGE, send);
    }
    for (const range of [span(RESULT - 7, 8), span(RECORD, 8), span(PATH, 8, 9),
        [0xfffffff8, 0xffffffff, 16, 16]])
    {
        args[0] = range;
        refuse(k.BAD_RANGE, send);
    }
    args[0] = text(SECTION, 'test');
    const head = new DataView(state.buffer, state.byteOffset, state.byteLength);
    head.setUint32(0, 0, true);
    refuse(k.BAD_LAYOUT, send);
    head.setUint32(0, k.TREE_VERSION, true);
    assert.equal(send(), 1);
    assert.equal(view.getBigUint64(RESULT, true), view.getBigUint64(SECTION, true));
    // The first join on a fresh volume has ticket zero. Exercise both tickets
    // directly on shared memory without exposing either through openFileTree.
    const kernel = /** @type {Record<string, (...args: number[]) => number>} */ (
        /** @type {unknown} */ (rustModule(run.memory, FILES_32, FILES_64)));
    const { word, slots } = owner.place;
    const words = [k.LOCAL_FILE, 0, 0, 0, 0, ...span(RECORD, k.MEDIA_BYTES)];
    view.setBigUint64(RESULT, 0n, true);
    refuse(k.BAD_LAYOUT, ()=>kernel.media(word, slots, tree.local, 1, ...words));
    assert.equal(kernel.media(word, slots, tree.local, 0, ...words), 1);
    assert.equal(view.getBigUint64(RESULT, true), view.getBigUint64(SECTION, true));
    assert.equal(local.byteLength, tree.bytes);
}

/** @param {Trial} trial */
function mediaLifetime({ k, run, owner, tree, record, text, span, bytes, state, local, clean }){
    const saved = tree.media;
    assert.equal('ticket' in tree, false);
    record.set([...text(PATH, 'fresh.ini'), ...span(BODY, 40), ...text(SECTION, 'B'),
        ...text(KEY, 'x'), ...text(VALUE, 'one'), ...NIL]);
    const args = [k.INI_WRITE, W, 0, ...pair(NOW), ...span(RECORD, k.MEDIA_BYTES)];
    const empty = state.slice();
    const before = bytes.slice();
    function unchanged(){
        assert.deepEqual(bytes, before);
        assert.deepEqual(state, empty);
        assert.deepEqual(local, clean);
    }
    /** @param {Trial['tree']['media']} send */
    function invalid(send){
        // All nine wrapped values would still create the file after i32 coercion.
        for (let i = 0; i < args.length; i++)
        {
            for (const delta of [FOUR, -FOUR, 0.5])
            {
                const bad = args.slice();
                bad[i] += delta;
                assert.equal(send(...bad), k.BAD_RANGE, 'media word ' + i);
                unchanged();
            }
        }
        assert.equal(send(...args.slice(0, -1)), k.BAD_RANGE);
        assert.equal(send(...args.slice(0, 5), NaN, ...args.slice(6)), k.BAD_RANGE);
        assert.equal(send(...args.slice(0, 6), Infinity, ...args.slice(7)), k.BAD_RANGE);
        unchanged();
    }
    invalid(saved);
    assert.equal(saved(...args), 1);
    const created = state.slice();
    const written = bytes.slice();
    assert.notDeepEqual(created, empty);
    assert.notDeepEqual(written, before);
    tree.dispose();
    assert.equal(saved(...args), k.BAD_LAYOUT);
    assert.equal(saved(NaN), k.BAD_LAYOUT);
    assert.deepEqual(bytes, written);
    owner.dispose();
    bytes.set(before);
    const volume = createFileTree(run, owner.place.slots);
    const current = openFileTree(run, volume.place);
    try
    {
        assert.deepEqual(volume.place, owner.place);
        assert.equal(current.local, tree.local);
        // Recreated tree and workspace bytes include the same admission ticket.
        unchanged();
        assert.equal(saved(...args), k.BAD_LAYOUT);
        assert.equal(saved(NaN), k.BAD_LAYOUT);
        assert.equal(saved(), k.BAD_LAYOUT);
        unchanged();
        invalid(current.media);
        assert.equal(current.media(...args), 1);
        assert.deepEqual(state, created);
        assert.deepEqual(bytes, written);
        assert.deepEqual(local, clean);
        // A second live worker gets a different workspace and a nonzero ticket.
        const peer = openFileTree(run, volume.place);
        try
        {
            assert.notEqual(peer.local, current.local);
            record.set([...span(BODY, 8), ...NIL, ...NIL, ...NIL, ...NIL, ...span(RESULT, 8)]);
            const copy = [k.LOCAL_FILE, 0, 0, 0, 0, ...span(RECORD, k.MEDIA_BYTES)];
            assert.equal(peer.media(...copy), 1);
            assert.deepEqual(bytes.subarray(RESULT, RESULT + 8),
                written.subarray(BODY, BODY + 8));
            assert.equal(current.media(...copy), 1);
        }
        finally
        {
            peer.dispose();
        }
    }
    finally
    {
        current.dispose();
        volume.dispose();
    }
}

/** @param {Awaited<ReturnType<typeof openIso>>} iso */
function discIndex(iso){
    const v = iso.volume;
    const words = [0x495301, 0, iso.entries.length, v.serial, v.blockSize, v.blocks,
        Number(v.joliet), v.label.length];
    /** @param {string} s */
    function packed(s){
        for (let i = 0; i < s.length; i += 2)
        {
            words.push(s.charCodeAt(i) | s.charCodeAt(i + 1) << 16);
        }
    }
    packed(v.label);
    while (words.length < 25)
    {
        words.push(0);
    }
    for (const e of iso.entries)
    {
        const at = words.length;
        const ms = e.modified === null ? [0, W] : pair(e.modified);
        words.push(0, Number(e.hidden) + Number(e.directory) * 2, ...ms, ...pair(e.size),
            e.path.length, e.name.length, e.extents.length, 0);
        packed(e.path);
        for (const part of e.extents)
        {
            words.push(...pair(part.at), part.length, part.unit | part.gap << 8);
        }
        words[at] = words.length - at;
    }
    words[1] = words.length * 4;
    return new Uint8Array(new Uint32Array(words).buffer);
}

/** @param {Trial} trial @param {number} seed @param {boolean} joliet */
async function disc(trial, seed, joliet){
    const { k, bytes, view, span, base, call, media, refuse, text, output } = trial;
    const pick = random(seed);
    const sector = SECTOR_SIZE;
    /** @type {Record<string, string | Uint8Array | null>} */
    const files = { 'Weave.bin': Uint8Array.from({ length: 9011 }, ()=>pick(256)),
        'Mixed/Δelta/путь.txt': 'time', 'Mixed/Blank': null, 'Mixed/zero.': '',
        'Split.bin': Uint8Array.from({ length: 7451 }, ()=>pick(256)) };
    for (let i = 0; i < 52; i++)
    {
        files['Mixed/File ' + i + '.log'] = 'seed' + pick(3000);
    }
    const image = buildIso({ files, label: joliet ? 'Récolte' : 'DISK', joliet,
        hidden: ['Mixed', 'Split.bin'], split: { 'Split.bin': 2048 },
        interleave: { 'Weave.bin': { unit: 1, gap: 2 } },
        time: joliet ? [124, 2, 29, 23, 55, 59, -14] : [60, 12, 31, 1, 5, 6, 22] });
    assert.ok(BODY + image.length < CATALOG);
    bytes.set(image, BODY);
    /** @param {number} offset @param {number} length */
    const read = (offset, length)=>image.slice(offset, offset + length);
    const iso = await openIso(read);
    const expected = discIndex(iso);
    const runs = new Uint32Array(bytes.buffer, base + RUNS, 12);
    /** @param {number} ready */
    const resident = ready=>runs.set([0, 0, ...pair(base + BODY), image.length, ready]);
    resident(image.length);
    const reply = span(REPLY, 12);
    const index = span(INDEX, expected.byteLength);
    const args = [span(RUNS, 24), NIL, reply, NIL, NIL, index];
    const open = ()=>media(k.ISO_OPEN, args);
    assert.equal(media(k.ISO_PROBE, args), Number(await isIsoImage(read)));
    args[5] = span(INDEX, expected.byteLength - 1);
    refuse(expected.byteLength, open);
    args[5] = index;
    args[0] = NIL;
    refuse(k.NEED_SECTOR, open, [16 * sector, 0, sector]);
    args[0] = span(RUNS, 24);
    resident(17 * sector - 9);
    refuse(k.NEED_SECTOR, open, [17 * sector - 9, 0, 9]);
    // Unknown length must wait for the next descriptor. Once EOF is known
    // the same seven bytes terminate the set and leave the primary in force.
    const tail = 17 * sector + 7;
    resident(tail);
    refuse(k.NEED_SECTOR, open, [tail, 0, sector - 7]);
    view.setBigUint64(EXTRA, BigInt(tail), true);
    args[4] = span(EXTRA, 8, 7);
    refuse(k.NEED_E, open);
    args[4] = span(EXTRA, 7);
    refuse(k.BAD_RANGE, open);
    args[4] = span(EXTRA, 8);
    const prefix = image.subarray(0, tail);
    const primary = await openIso((offset, n)=>prefix.subarray(offset, offset + n));
    assert.equal(primary.volume.joliet, false);
    const small = discIndex(primary);
    assert.equal(open(), small.byteLength);
    assert.deepEqual(bytes.subarray(INDEX, INDEX + small.byteLength), small);
    view.setBigUint64(EXTRA, BigInt(16 * sector + 5), true);
    assert.equal(media(k.ISO_PROBE, args), 0);
    refuse(k.INVALID_DATA, open);
    args[4] = NIL;
    const chosen = (joliet ? 17 : 16) * sector;
    const root = view.getUint32(BODY + chosen + 158, true) * sector;
    resident(root + 13);
    refuse(k.NEED_SECTOR, open, [root + 13, 0, 21]);
    const fragment = image.subarray(0, root + 13);
    const clipped = await openIso((offset, n)=>fragment.subarray(offset, offset + n));
    const clippedIndex = discIndex(clipped);
    view.setBigUint64(EXTRA, BigInt(fragment.byteLength), true);
    args[4] = span(EXTRA, 8);
    assert.equal(open(), clippedIndex.byteLength);
    assert.deepEqual(bytes.subarray(INDEX, INDEX + clippedIndex.byteLength), clippedIndex);
    args[4] = NIL;
    resident(image.length);
    const child = BODY + root + 68;
    assert.ok(bytes[child + 25] & 2);
    const childBlock = view.getUint32(child + 2, true);
    view.setUint32(child + 2, root / sector, true);
    refuse(k.INVALID_DATA, open);
    view.setUint32(child + 2, childBlock, true);
    runs.set(pair(base + INDEX), 2);
    refuse(k.BAD_RANGE, open);
    resident(image.length);
    bytes[BODY + 16 * sector + 1] = 0;
    assert.equal(media(k.ISO_PROBE, args), 0);
    refuse(k.INVALID_DATA, open);
    bytes[BODY + 16 * sector + 1] = 67;
    assert.equal(open(), expected.byteLength);
    assert.deepEqual(bytes.subarray(INDEX, INDEX + expected.byteLength), expected);
    args[1] = index;
    args[5] = NIL;
    args[3] = text(PATH, 'absent');
    assert.equal(media(k.ISO_FIND, args), k.NOT_FOUND);
    const word = INDEX + k.ISO_HEADER * 4;
    const old = view.getUint32(word, true);
    view.setUint32(word, 0xffffffff, true);
    refuse(k.BAD_LAYOUT, ()=>media(k.ISO_FIND, args));
    view.setUint32(word, old, true);
    let at = k.ISO_HEADER * 4;
    for (const entry of iso.entries)
    {
        const name = '//' + entry.path.toLowerCase().replaceAll('\\', '//') + '/';
        const js = iso.find(name);
        assert.equal(js, entry);
        args[3] = text(PATH, name);
        assert.equal(media(k.ISO_FIND, args), at);
        at += 4 * view.getUint32(INDEX + at, true);
        if (entry.directory)
        {
            assert.equal(media(k.ISO_READ, args), k.IS_A_DIRECTORY);
            continue;
        }
        for (let i = 0; i < (entry.size > sector ? 24 : 1); i++)
        {
            const start = i === 0 ? 0 : pick(entry.size + 500);
            const size = i === 0 ? entry.size + 9 : pick(3500);
            args[5] = span(RESULT, size);
            bytes.fill(0xbb, RESULT - 1, RESULT + size + 1);
            const oracle = new Uint8Array(size + 2).fill(0xbb);
            const got = await iso.read(entry, start, size);
            oracle.set(got, 1);
            assert.equal(media(k.ISO_READ, args, 0, 0, start), got.length);
            assert.deepEqual(bytes.subarray(RESULT - 1, RESULT + size + 1), oracle);
        }
    }
    assert.equal(at, expected.byteLength);
    const split = iso.find('split.bin');
    assert.ok(split && split.extents.length > 2);
    const last = split.extents[split.extents.length - 1];
    args[3] = text(PATH, split.path);
    args[5] = span(RESULT, split.size);
    const fetch = ()=>media(k.ISO_READ, args);
    resident(last.at + 23);
    refuse(k.NEED_SECTOR, fetch, [last.at + 23, 0, last.length - 23]);
    const eof = last.at + 37;
    view.setBigUint64(EXTRA, BigInt(eof), true);
    args[4] = span(EXTRA, 8);
    runs[4] = eof;
    refuse(k.NEED_SECTOR, fetch, [last.at + 23, 0, 14]);
    runs[5] = eof;
    const cut = image.subarray(0, eof);
    const truncated = await openIso((offset, n)=>cut.subarray(offset, offset + n));
    const part = truncated.find('split.bin');
    assert.ok(part);
    const actual = await truncated.read(part, 0, part.size);
    assert.equal(actual.length, split.size - last.length + 37);
    const guard = new Uint8Array(split.size + 2).fill(0xc5);
    bytes.set(guard, RESULT - 1);
    guard.set(actual, 1);
    assert.equal(fetch(), actual.length);
    assert.deepEqual(bytes.subarray(RESULT - 1, RESULT + split.size + 1), guard);
    assert.equal(media(k.ISO_READ, args, 0, 0, actual.length), 0);
    assert.deepEqual(bytes.subarray(RESULT - 1, RESULT + split.size + 1), guard);
    args[4] = NIL;
    resident(image.length);
    assert.equal(fetch(), split.size);
    assert.deepEqual(bytes.subarray(RESULT, RESULT + split.size), files['Split.bin']);
    const sparse = await openIso((offset, n)=>{
        if (offset >= FOUR)
        {
            return read(offset - FOUR, n);
        }
        const chunk = read(offset, n);
        if (offset === root)
        {
            const v = new DataView(chunk.buffer);
            for (let i = 68; chunk[i]; i += chunk[i])
            {
                if (!(chunk[i + 25] & 2))
                {
                    v.setUint32(i + 2, v.getUint32(i + 2, true) + FOUR / sector, true);
                    chunk.fill(0, i + 18, i + 25);
                }
            }
            bytes.set(chunk, BODY + offset);
        }
        return chunk;
    });
    const far = sparse.find('split.bin');
    assert.ok(far && far.modified === null && far.extents[0].at > FOUR);
    args[1] = NIL;
    args[5] = index;
    assert.equal(open(), expected.byteLength);
    assert.deepEqual(bytes.subarray(INDEX, INDEX + expected.byteLength), discIndex(sparse));
    args[1] = index;
    args[5] = span(RESULT, 4097);
    refuse(k.NEED_SECTOR, fetch, [...pair(far.extents[0].at), sector]);
    runs.set([0, 1, ...pair(base + BODY), image.length, image.length], 6);
    args[0] = span(RUNS, 48);
    assert.equal(fetch(), 4097);
    assert.deepEqual(bytes.subarray(RESULT, RESULT + 4097), await sparse.read(far, 0, 4097));
    view.setBigUint64(EXTRA, BigInt(far.extents[0].at + 15), true);
    args[4] = span(EXTRA, 8);
    assert.equal(fetch(), 15);
    assert.deepEqual(bytes.subarray(RESULT, RESULT + 15), await sparse.read(far, 0, 15));
    args[4] = NIL;
    bytes.set(image, BODY);
    args[0] = span(RUNS, 24);
    args[1] = NIL;
    args[5] = index;
    assert.equal(open(), expected.byteLength);
    args[1] = index;
    args[5] = span(RESULT, split.size);
    if (joliet)
    {
        const cat = span(CATALOG, k.CATALOG_BYTES);
        assert.equal(media(k.DRIVE_INIT, [cat], 67), 1);
        assert.equal(media(k.DRIVE_ADD, [cat, index], 68, 2), 1);
        const info = [cat, text(KEY, 'D:\\'), NIL, span(EXTRA, 12), NIL, span(SECOND, 64)];
        assert.equal(media(k.VOLUME_INFO, info, W), 1);
        assert.equal(view.getUint32(EXTRA, true), iso.volume.serial);
        assert.equal(view.getUint32(EXTRA + 4, true), 110);
        assert.equal(view.getUint16(SECOND + 2, true), 'é'.charCodeAt(0));
        const mount = ()=>media(k.ISO_MOUNT, [NIL, index]);
        const layout = INDEX + expected.byteLength - 4;
        const saved = view.getUint32(layout, true);
        view.setUint32(layout, 0x100, true);
        refuse(k.BAD_LAYOUT, mount);
        view.setUint32(layout, saved, true);
        assert.equal(mount(), iso.entries.length);
        refuse(k.WRITE_PROTECTED, mount);
        assert.equal(call(k.CREATE_FILE, 0, 'extra'), k.WRITE_PROTECTED);
        args[3] = text(PATH, split.path);
        const id = call(k.OPEN_FILE, W, split.path, 7);
        assert.ok(id > 0);
        const number = call(k.HANDLE_ID, id);
        assert.ok(number > 0);
        resident(last.at);
        const held = ()=>media(k.ISO_FETCH, args, id, number);
        refuse(k.NEED_SECTOR, held, [last.at, 0, last.length]);
        assert.equal(call(k.POSITION, id), 0);
        assert.equal(output[0], 0);
        resident(image.length);
        bytes.fill(0, RESULT, RESULT + split.size);
        assert.equal(held(), split.size);
        assert.deepEqual(bytes.subarray(RESULT, RESULT + split.size), files['Split.bin']);
        assert.equal(call(k.POSITION, id), 0);
        assert.equal(output[0], split.size);
        assert.equal(held(), 0);
        assert.equal(call(k.CLOSE_FILE, id), 0);
    }
}

/** The source keeps both versions. The overlay has one slot for both.
 * @param {Trial} trial @param {boolean} joliet */
async function duplicates(trial, joliet){
    const { bytes, view, base, span, media, refuse, text, tree, output, k, call } = trial;
    const image = buildIso({ joliet, hidden: ['AAA11'],
        files: { AAA11: 'old', BBB22: 'second version' } });
    const data = new DataView(image.buffer);
    const volume = (joliet ? 17 : 16) * SECTOR_SIZE;
    const first = data.getUint32(volume + 158, true) * SECTOR_SIZE + 68;
    const second = first + image[first];
    /** @param {number} pos @param {string} name */
    function rename(pos, name){
        const length = name.length * (joliet ? 2 : 1);
        assert.ok(length + 33 <= image[pos]);
        image[pos + 32] = length;
        for (let i = 0; i < name.length; i++)
        {
            const u = name.charCodeAt(i);
            if (joliet)
            {
                data.setUint16(pos + 33 + i * 2, u, false);
            }
            else
            {
                image[pos + 33 + i] = u;
            }
        }
    }
    rename(first, 'DUP;1');
    rename(second, 'dup;2');
    image[second + 18] = 123;
    const iso = await openIso((offset, n)=>image.subarray(offset, offset + n));
    const overlay = createOverlay({ source: createIsoSource(iso), writable: createMemoryStore(),
        readOnly: true, now: ()=>NOW });
    const list = overlay.list([]);
    assert.equal(list.length, 1);
    const entry = list[0];
    assert.equal(entry.name, 'DUP');
    assert.equal(entry.hidden, true);
    assert.equal(entry.modified, iso.entries[1].modified);
    assert.equal(entry.size, iso.entries[1].size);
    assert.equal(iso.find(entry.name), iso.entries[1]);
    const contents = overlay.read([entry.name], 0, entry.size);
    const expected = discIndex(iso);
    bytes.set(image, BODY);
    const runs = new Uint32Array(bytes.buffer, base + RUNS, 6);
    runs.set([0, 0, ...pair(base + BODY), image.length, image.length]);
    const index = span(INDEX, expected.byteLength);
    const args = [span(RUNS, 24), NIL, span(REPLY, 12), NIL, NIL, index];
    assert.equal(media(k.ISO_OPEN, args), expected.byteLength);
    assert.deepEqual(bytes.subarray(INDEX, INDEX + expected.byteLength), expected);
    args[1] = index;
    args[3] = text(PATH, entry.name);
    args[5] = span(RESULT, entry.size);
    const start = k.ISO_HEADER * 4;
    const next = start + view.getUint32(INDEX + start, true) * 4;
    assert.equal(media(k.ISO_FIND, args), next);
    const mount = ()=>media(k.ISO_MOUNT, [NIL, index]);
    const leaf = INDEX + next + k.ISO_ENTRY_BYTES;
    const original = view.getUint16(leaf, true);
    view.setUint16(leaf, 88, true);
    // Two distinct leaves exceed our one free slot, even after the first fits.
    refuse(k.NO_ROOM, mount);
    view.setUint16(leaf, original, true);
    refuse(k.NEED_B, ()=>media(k.ISO_MOUNT,
        [NIL, span(INDEX, expected.byteLength, expected.byteLength - 1)]));
    assert.equal(mount(), list.length);
    assert.deepEqual(bytes.subarray(INDEX, INDEX + expected.byteLength), expected);
    const n = k.ENTRY_PATH + 1 + (entry.path.length >> 1);
    const record = new Uint32Array(n);
    const time = msToFileTime(entry.modified);
    for (const pos of [4, 12, 20])
    {
        new DataView(record.buffer).setBigUint64(pos, time, true);
    }
    record[0] = fileAttributes({ isDirectory: entry.directory, hidden: entry.hidden,
        readOnly: entry.readOnly });
    record[8] = entry.size;
    record.set(pair(entry.modified), k.ENTRY_MS);
    record[k.ENTRY_LENGTH] = entry.path.length;
    new Uint8Array(record.buffer, k.ENTRY_PATH * 4).set(encoded(entry.path, 1).subarray(2));
    output.fill(0xcccccccc);
    assert.equal(tree.call(k.LIST, 0, 0, 0, 0, 0, ...NIL, ...NIL, ...span(COUNT, 64)), n);
    assert.deepEqual(output.subarray(0, n), record);
    assert.equal(output[n], 0xcccccccc);
    const id = call(k.OPEN_FILE, W, entry.path, 7);
    assert.ok(id > 0);
    const number = call(k.HANDLE_ID, id);
    assert.ok(number >= 64);
    assert.equal(call(k.FILE_SIZE, id), 0);
    assert.deepEqual([...output.subarray(0, 2)], pair(overlay.size([entry.path])));
    const at = iso.entries[1].extents[0].at;
    const fetch = ()=>media(k.ISO_FETCH, args, id, number);
    runs[5] = at + 3;
    refuse(k.NEED_SECTOR, fetch, [at + 3, 0, entry.size - 3]);
    runs[5] = image.length;
    assert.equal(fetch(), contents.length);
    assert.deepEqual(bytes.subarray(RESULT, RESULT + entry.size), contents);
    assert.equal(call(k.SEEK, id), 0);
    bytes.fill(0xa6, RESULT, RESULT + entry.size);
    runs[5] = at + 3;
    view.setBigUint64(EXTRA, BigInt(at + 5), true);
    args[4] = span(EXTRA, 8);
    refuse(k.NEED_SECTOR, fetch, [at + 3, 0, 2]);
    runs[5] = at + 5;
    assert.equal(fetch(), 5);
    assert.deepEqual(bytes.subarray(RESULT, RESULT + 5), contents.subarray(0, 5));
    assert.ok(bytes.subarray(RESULT + 5, RESULT + entry.size).every(b=>b === 0xa6));
    assert.equal(fetch(), 0);
    assert.equal(call(k.POSITION, id), 0);
    assert.deepEqual([...output.subarray(0, 2)], [5, 0]);
    assert.equal(call(k.CLOSE_FILE, id), 0);
}

// buildIso's path table fits one sector. Expand only the root directory the
// reader consumes. Empty children have distinct extents and need no data runs.
const MANY = 24577;

/** @param {Trial} trial */
async function manyDirectories({ bytes, view, base, span, media, refuse, k, call }){
    const sector = SECTOR_SIZE;
    const seed = buildIso({ joliet: false, files: {} });
    const data = SPACE;
    const index = 0x1a0000;
    const work = 0x380000;
    const root = new DataView(seed.buffer).getUint32(16 * sector + 158, true) * sector;
    const image = new Uint8Array(root + Math.ceil(MANY / 51) * sector);
    const v = new DataView(image.buffer);
    image.set(seed.subarray(0, root));
    /** @param {number} i */
    const offset = i=>root + Math.floor(i / 51) * sector + i % 51 * 40;
    for (let i = 0; i < MANY; i++)
    {
        const at = offset(i);
        image[at] = 40;
        v.setUint32(at + 2, 1000 + i, true);
        image[at + 25] = 2;
        image[at + 32] = 6;
        const name = 'D' + String(i).padStart(5, '0');
        for (let j = 0; j < name.length; j++)
        {
            image[at + 33 + j] = name.charCodeAt(j);
        }
    }
    const runs = new Uint32Array(bytes.buffer, base + RUNS, 6);
    runs.set([0, 0, ...pair(base + data), image.length, image.length]);
    assert.ok(data + image.length < index);
    assert.equal(k.ISO_OPEN_GRANT, 131072);
    assert.equal(k.ISO_MOUNT_GRANT, 262144);
    bytes.fill(0, work, work + k.ISO_MOUNT_GRANT);
    const grant = span(work, k.ISO_MOUNT_GRANT);
    const args = [span(RUNS, 24), NIL, span(REPLY, 12), NIL, NIL, NIL];
    const open = ()=>media(k.ISO_OPEN, args);
    for (const count of [8192, MANY])
    {
        const end = offset(count - 1) + 40;
        v.setUint32(16 * sector + 166, end - root, true);
        bytes.set(image, data);
        const iso = await openIso((start, n)=>image.subarray(start, start + n));
        assert.equal(iso.entries.length, count);
        const expected = discIndex(iso);
        assert.ok(index + expected.byteLength < work);
        args[1] = NIL;
        args[5] = span(index, expected.byteLength);
        refuse(k.NEED_ISO_WORK, open);
        args[1] = span(work, k.ISO_OPEN_GRANT);
        if (count === MANY)
        {
            refuse(k.NEED_ISO_WORK, open);
            args[1] = grant;
        }
        else
        {
            bytes[work] = 1;
            refuse(k.BAD_LAYOUT, open);
            bytes[work] = 0;
            runs[5] = end - 1;
            refuse(k.NEED_SECTOR, open, [end - 1, 0, 1]);
            runs[5] = image.length;
            const last = data + offset(count - 1) + 2;
            view.setUint32(last, 1000, true);
            refuse(k.INVALID_DATA, open);
            view.setUint32(last, 1000 + count - 1, true);
        }
        assert.equal(open(), expected.byteLength);
        assert.deepEqual(bytes.subarray(index, index + expected.byteLength), expected);
        assert.ok(bytes.subarray(work, work + k.ISO_MOUNT_GRANT).every(b=>b === 0));
    }
    const mount = [NIL, args[5]];
    const send = ()=>media(k.ISO_MOUNT, mount);
    refuse(k.NEED_ISO_WORK, send);
    mount[0] = span(work + 1, k.ISO_MOUNT_GRANT);
    refuse(k.BAD_RANGE, send);
    mount[0] = span(index, k.ISO_MOUNT_GRANT);
    refuse(k.BAD_RANGE, send);
    mount[0] = span(work, k.ISO_MOUNT_GRANT - 4);
    refuse(k.BAD_RANGE, send);
    mount[0] = span(work, k.ISO_MOUNT_GRANT, k.ISO_MOUNT_GRANT - 1);
    refuse(k.NEED_A, send);
    mount[0] = grant;
    assert.equal(send(), MANY);
    assert.ok(bytes.subarray(work, work + k.ISO_MOUNT_GRANT).every(b=>b === 0));
    assert.equal(call(k.FILE_ID, 0, 'd00000'), 64);
    assert.equal(call(k.FILE_ID, 0, 'D24576'), 65);
}

/** @param {string} source @param {number} kind */
function encoded(source, kind){
    if (kind === 0)
    {
        return encodeAnsi(source);
    }
    if (kind === 3)
    {
        return new TextEncoder().encode('\ufeff' + source);
    }
    const data = new Uint8Array((source.length + 1) * 2);
    const v = new DataView(data.buffer);
    v.setUint16(0, 0xfeff, kind === 1);
    for (let i = 0; i < source.length; i++)
    {
        v.setUint16(2 + i * 2, source.charCodeAt(i), kind === 1);
    }
    return data;
}

/** @param {Trial} trial @param {number} seed */
async function profiles(trial, seed){
    const { width, k, bytes, media, span, text, call, transfer, refuse, output } = trial;
    const layer = createFilesystemModule();
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW,
        drives: { C: { writable: createMemoryStore() } } }, await logHost());
    const files = createVolume(fs, null);
    const memory = new Uint8Array(0x8000);
    const guest = guestOver(memory, width);
    let error = 0;
    const api = createProfileFunctions({ guest, heap: NO_HEAP,
        files: /** @type {Parameters<typeof createProfileFunctions>[0]['files']} */ (files),
        setLastError: code=>{ error = code; } });
    const pick = random(seed);
    assert.ok(files.mkdir('C:\\WINDOWS'));
    assert.equal(call(k.CREATE_DIR, 0, 'WINDOWS'), 1);
    try
    {
        const fresh = 'WINDOWS\\new.ini';
        const create = [text(PATH, fresh), span(BODY, 40), text(SECTION, 'B'),
            text(KEY, 'x'), text(VALUE, 'one')];
        guest.setText(PATH, 'new.ini', true);
        guest.setText(SECTION, 'B', true);
        guest.setText(KEY, 'x', true);
        guest.setText(VALUE, 'one', true);
        const freshGet = [...create, span(RESULT, 8)];
        assert.equal(media(k.INI_STRING, freshGet, W),
            await api.GetPrivateProfileStringW.handler([SECTION, KEY, VALUE, RESULT, 4, PATH]));
        assert.deepEqual(bytes.subarray(RESULT, RESULT + 8), memory.subarray(RESULT, RESULT + 8));
        assert.equal(call(k.FILE_ID, 0, fresh), k.NOT_FOUND);
        const save = ()=>media(k.INI_WRITE, create, W, 0, NOW);
        create[1] = span(BODY, 2);
        refuse(k.DISK_FULL, save);
        create[1] = span(BODY, 40);
        assert.equal(save(), await api.WritePrivateProfileStringW.handler([
            SECTION, KEY, VALUE, PATH]));
        const baseFile = files.open('C:\\' + fresh, { read: true });
        assert.ok(baseFile);
        const original = await files.read(baseFile, 0, 40);
        files.close(baseFile);
        assert.deepEqual(bytes.subarray(BODY, BODY + original.length), original);
        const blocked = call(k.OPEN_FILE, W, fresh, 1);
        assert.ok(blocked > 0);
        const bound = call(k.HANDLE_ID, blocked);
        refuse(k.SHARING_VIOLATION, ()=>media(k.INI_WRITE, create, bound, 0, NOW));
        assert.equal(call(k.CLOSE_FILE, blocked), 0);
        assert.equal(media(k.INI_WRITE, create, bound, 0, NOW), 1);
        const huge = create.slice();
        huge[1] = span(BODY, 80000);
        huge[4] = text(0x40000, 'v'.repeat(65536));
        refuse(k.NO_ROOM, ()=>media(k.INI_WRITE, huge, bound, 0, NOW));
        huge[4] = span(BODY + 79999, 2);
        refuse(k.BAD_RANGE, ()=>media(k.INI_WRITE, huge, bound, 0, NOW));
        for (const kind of [0, 1, 2, 3])
        {
            const leaf = 'sample' + kind + '.ini';
            const name = 'WINDOWS\\' + leaf;
            const full = 'C:\\' + name;
            const initial = encoded([
                ' ;ignored=x\r[ A ]\n Key = " x "  \r\nkey=next\n',
                "k2 = '42' \nraw\n;comment\nneg=' -73xx'\n[Other]\r",
                'é=€😀\nlast=\r\n[A]\nkey=third\0unseen',
            ].join(''), kind);
            const node = files.open(full, { write: true, create: true });
            assert.ok(node);
            assert.equal(files.write(node, 0, initial), initial.length);
            files.close(node);
            assert.equal(call(k.CREATE_FILE, 0, name, 0, NOW), 1);
            const handle = call(k.OPEN_FILE, 0xc0000000, name, 3);
            assert.ok(handle > 0);
            const number = call(k.HANDLE_ID, handle);
            assert.ok(number >= 64);
            bytes.set(initial, RESULT);
            transfer(k.WRITE_FILE, handle, number, initial.length);
            const body = span(BODY, 8192);
            const path = text(PATH, name);
            const ask = [text(PATH, leaf), text(SECTION, 'D:\\work'), NIL, NIL, NIL,
                span(RESULT, 128)];
            assert.equal(media(k.INI_PATH, ask), full.length);
            assert.deepEqual(bytes.subarray(RESULT, RESULT + full.length * 2 + 2),
                encoded(full + '\0', 1).subarray(2));
            text(PATH, name);
            guest.setText(PATH, leaf, true);
            /** @param {string | null} s @param {string | null} key
             * @param {string | null} value @param {boolean} [wide] */
            function request(s, key, value, wide = true){
                guest.setText(PATH, leaf, wide);
                guest.setText(SECTION, s ?? '', wide);
                guest.setText(KEY, key ?? '', wide);
                guest.setText(VALUE, value ?? '', wide);
                return [path, body, text(SECTION, s), text(KEY, key), text(VALUE, value)];
            }
            async function checkFile(){
                const size = files.stat(full)?.size;
                assert.ok(typeof size === 'number');
                const reader = files.open(full, { read: true });
                assert.ok(reader);
                const expected = await files.read(reader, 0, size);
                files.close(reader);
                assert.equal(call(k.FILE_SIZE, handle), 0);
                assert.deepEqual([...output.subarray(0, 2)], [size, 0]);
                assert.deepEqual(bytes.subarray(BODY, BODY + size), expected);
                assert.equal(call(k.SEEK, handle), 0);
                transfer(k.READ_FILE, handle, number, size);
                assert.deepEqual(bytes.subarray(RESULT, RESULT + size), expected);
            }
            /** @param {number} op @param {string | null} s @param {string | null} key
             * @param {number} room @param {boolean} [wide] */
            async function get(op, s, key, room, wide = true){
                const args = request(s, key, '  default \t', wide);
                const section = s === null ? 0 : SECTION;
                const arg = key === null ? 0 : KEY;
                const n = op === k.INI_INT ? 4 : room * (wide ? 2 : 1);
                const tag = op + ' ' + s + '/' + key + ' room=' + room;
                args.push(span(RESULT, n));
                bytes.fill(0xaa, RESULT - 1, RESULT + n + 4);
                memory.fill(0xaa, RESULT - 1, RESULT + n + 4);
                error = -1;
                const code = media(op, args, number + (wide ? W : 0), 71);
                const strings = wide ? api.GetPrivateProfileStringW
                    : api.GetPrivateProfileStringA;
                const names = wide ? api.GetPrivateProfileSectionNamesW
                    : api.GetPrivateProfileSectionNamesA;
                const list = wide ? api.GetPrivateProfileSectionW
                    : api.GetPrivateProfileSectionA;
                const integer = wide ? api.GetPrivateProfileIntW : api.GetPrivateProfileIntA;
                if (op === k.INI_INT)
                {
                    assert.equal(code, 1);
                    guest.set32(RESULT, await integer.handler([section, arg, 71, PATH]));
                }
                else
                {
                    const value = op === k.INI_SECTION
                        ? await list.handler([section, RESULT, room, PATH])
                        : op === k.INI_NAMES ? await names.handler([RESULT, room, PATH])
                            : await strings.handler([section, arg, VALUE, RESULT, room, PATH]);
                    assert.equal(code, error > 0 ? -error : value, tag);
                }
                assert.deepEqual(bytes.subarray(RESULT - 1, RESULT + n + 4),
                    memory.subarray(RESULT - 1, RESULT + n + 4), tag);
            }
            /** @param {string} s @param {string | null} key @param {string | null} value
             * @param {boolean} [replace] */
            async function put(s, key, value, replace = false){
                const args = request(s, key, value);
                const op = replace ? k.INI_REPLACE : k.INI_WRITE;
                const v = value === null ? 0 : VALUE;
                const answer = replace
                    ? await api.WritePrivateProfileSectionW.handler([SECTION, v, PATH])
                    : await api.WritePrivateProfileStringW.handler([
                        SECTION, key === null ? 0 : KEY, v, PATH]);
                assert.equal(answer, 1);
                assert.equal(media(op, args, number + W, 0, NOW), answer);
                await checkFile();
            }
            const edit = request('a', 'key', 'grow'.repeat(90));
            const send = ()=>media(k.INI_WRITE, edit, number + W, 0, NOW);
            edit[1] = span(BODY, 8192, initial.length - 1);
            refuse(k.NEED_B, send);
            edit[1] = span(BODY, initial.length);
            refuse(k.DISK_FULL, send);
            edit[1] = body;
            refuse(k.BAD_LAYOUT, ()=>media(k.INI_WRITE, edit, number + 1));
            const short = request('a', 'key', 'answer');
            short.push(span(RESULT, 4, 3));
            refuse(k.NEED_OUT, ()=>media(k.INI_STRING, short, number + W));
            await checkFile();
            for (const room of [0, 1, 2, 3, 5, 10, 11, 12, 80])
            {
                await get(k.INI_STRING, 'a', 'KEY', room);
                await get(k.INI_STRING, 'a', null, room, false);
                await get(k.INI_STRING, null, null, room);
                await get(k.INI_NAMES, null, null, room);
                await get(k.INI_SECTION, 'A', null, room);
            }
            await get(k.INI_INT, 'A', 'neg', 4);
            await get(k.INI_INT, 'A', 'k2', 4);
            await get(k.INI_STRING, 'other', 'É', 15, false);
            await put('a', 'key', 'grow'.repeat(90));
            await put('A', 'KEY', '" β😀€ "');
            await get(k.INI_STRING, 'a', 'key', 25);
            await put('A', 'KEY', null);
            await put('A', null, 'x=one\0plain\0y=two\0\0', true);
            await get(k.INI_SECTION, 'a', null, 64);
            await put('Absent', null, null);
            const data = Uint8Array.of(0, 240, 2, 255);
            const packet = request('a', 'bin', null, false);
            memory.set(data, VALUE);
            bytes.set(data, VALUE);
            packet[4] = span(VALUE, data.length);
            const write = [SECTION, KEY, VALUE, data.length, PATH];
            assert.equal(media(k.INI_PACK, packet, number, 0, NOW),
                await api.WritePrivateProfileStructA.handler(write));
            await checkFile();
            const check = [SECTION, KEY, RESULT, data.length, PATH];
            packet[4] = NIL;
            packet.push(span(RESULT, data.length));
            assert.equal(media(k.INI_STRUCT, packet, number),
                await api.GetPrivateProfileStructA.handler(check));
            assert.deepEqual(bytes.subarray(RESULT, RESULT + 4), data);
            await put('a', 'bin', '00F002FF00');
            request('a', 'bin', null, false);
            assert.equal(await api.GetPrivateProfileStructA.handler(check), 0);
            assert.equal(error, 13);
            refuse(-error, ()=>media(k.INI_STRUCT, packet, number));
            for (let i = 0; i < 32; i++)
            {
                const s = ['a', 'Other', 'new'][pick(3)];
                const key = ['bin', 'x', 'K2', 'é'][pick(4)];
                if (pick(3))
                {
                    const value = [null, '', "' -12xx '", '☀', String(pick(1000))][pick(5)];
                    await put(s, key, value);
                }
                await get(k.INI_STRING, s, key, pick(24));
                await get(k.INI_INT, s, key, 4);
            }
            await put('a', null, null, true);
            for (const digits of ['4294967303', '18446744073709551615', '18446744073709551616'])
            {
                await put('A', 'large', digits);
                await get(k.INI_INT, 'A', 'large', 4);
            }
            assert.equal(call(k.CLOSE_FILE, handle), 0);
        }
    }
    finally
    {
        await layer.dispose();
    }
}

/** @param {Trial} trial @param {number} seed */
function calendar(trial, seed){
    const { width, k, bytes, media, span, call, view, refuse } = trial;
    const memory = new Uint8Array(0x8000);
    const guest = guestOver(memory, width);
    const pick = random(seed);
    const name = 'clock😀.txt';
    const length = FOUR + 333;
    assert.equal(call(k.INDEX_FILE, 0, name, length, NOW), 1);
    const id = call(k.OPEN_FILE, 0xc0000000, name, 7);
    assert.ok(id > 0);
    let modified = NOW;
    let error = 0;
    const api = createFileTimeFunctions({ guest, setLastError: code=>{ error = code; },
        resolveHandle: handle=>handle === id ? { path: 'C:\\' + name } : null,
        stat: ()=>({ size: length, modified, exists: true, isDirectory: false }),
        fileId: ()=>64,
        setModified: (path, ms)=>{
            modified = ms;
            return true;
        } });
    /** @param {number} op @param {number} n @param {number} cap
     * @param {() => number} answer @param {number} [zone] @param {number} [handle] */
    function compare(op, n, cap, answer, zone = 0, handle = 0){
        memory.fill(0xcb, RESULT - 1, RESULT + cap + 1);
        bytes.set(memory.subarray(0, RESULT + cap + 1));
        error = 0;
        const js = answer();
        const rust = media(op, [n ? span(SECTION, n) : NIL, zone ? span(KEY, zone) : NIL,
            NIL, NIL, NIL, span(RESULT, cap)], handle);
        assert.equal(rust, error ? -error : js, 'operation ' + op);
        assert.deepEqual(bytes.subarray(RESULT - 1, RESULT + cap + 1),
            memory.subarray(RESULT - 1, RESULT + cap + 1), 'operation ' + op);
    }
    const fields = new Uint16Array(memory.buffer, SECTION, 8);
    const zone = new DataView(memory.buffer, KEY, 172);
    for (const ms of [Date.UTC(1601, 0, 1), Date.UTC(1900, 1, 28), Date.UTC(2000, 1, 29),
        Date.UTC(2100, 2, 1), Date.UTC(2107, 11, 31, 23, 59, 58), -1, 0, NOW,
        ...Array.from({ length: 60 }, ()=>Date.UTC(1979 + pick(131), pick(12), 1 + pick(28),
            pick(24), pick(60), pick(60), pick(1000)))])
    {
        setSystemTime(guest, SECTION, ms);
        compare(k.FROM_SYSTEM, 16, 8, ()=>{
            guest.set64(RESULT, msToFileTime(ms));
            return 1;
        });
        zone.setInt32(0, pick(2) ? 300 : -570, true);
        zone.setInt32(168, -60, true);
        const southern = pick(2);
        new Uint16Array(memory.buffer, KEY + 68, 8).set([0, southern ? 4 : 11, 0, 1, 2]);
        new Uint16Array(memory.buffer, KEY + 152, 8).set([0, southern ? 10 : 3, 0, 5, 2]);
        const args = [KEY, SECTION, RESULT];
        compare(k.ZONE_LOCAL, 16, 16,
            ()=>api.SystemTimeToTzSpecificLocalTime.handler(args), 172);
        compare(k.ZONE_UTC, 16, 16, ()=>api.TzSpecificLocalTimeToSystemTime.handler(args), 172);
        guest.set64(SECTION, msToFileTime(ms));
        compare(k.TO_SYSTEM, 8, 16, ()=>{
            setSystemTime(guest, RESULT, ms);
            return 1;
        });
        guest.set64(SECTION, msToFileTime(ms) + BigInt(pick(10000)));
        compare(k.LOCAL_FILE, 8, 8, ()=>api.FileTimeToLocalFileTime.handler([SECTION, RESULT]));
        compare(k.TO_DOS, 8, 4,
            ()=>api.FileTimeToDosDateTime.handler([SECTION, RESULT, RESULT + 2]));
        if (!error)
        {
            fields.set(new Uint16Array(memory.buffer, RESULT, 2));
            compare(k.FROM_DOS, 4, 8, ()=>api.DosDateTimeToFileTime.handler([
                fields[0], fields[1], RESULT]));
        }
    }
    fields.set([0, 0]);
    compare(k.FROM_DOS, 4, 8, ()=>api.DosDateTimeToFileTime.handler([0, 0, RESULT]));
    fields.set([2100, 2, 0, 29, 0, 0, 0, 0]);
    compare(k.ZONE_UTC, 16, 16, ()=>api.TzSpecificLocalTimeToSystemTime.handler([
        0, SECTION, RESULT]));
    compare(k.UTC_ZONE, 0, 172, ()=>api.GetTimeZoneInformation.handler([RESULT]));
    compare(k.UTC_DYNAMIC, 0, 432, ()=>api.GetDynamicTimeZoneInformation.handler([RESULT]));
    memory.copyWithin(KEY, RESULT, RESULT + 432);
    compare(k.ZONE_YEAR, 0, 172, ()=>api.GetTimeZoneInformationForYear.handler([
        2024, KEY, RESULT]), 432, 2024);
    guest.setText(KEY + 172, 'synthetic', true);
    compare(k.ZONE_YEAR, 0, 172, ()=>api.GetTimeZoneInformationForYear.handler([
        2024, KEY, RESULT]), 432, 2024);
    compare(k.ZONE_ENUM, 0, 432, ()=>api.EnumDynamicTimeZoneInformation.handler([
        0xffffffff, RESULT]), 0, 0xffffffff);
    memory[KEY + 428] = 1;
    guest.set32(KEY, 300);
    setSystemTime(guest, SECTION, Date.UTC(2024, 0, 1, 0, 10));
    compare(k.DYNAMIC_LOCAL, 16, 16,
        ()=>api.SystemTimeToTzSpecificLocalTimeEx.handler([KEY, SECTION, RESULT]), 432);
    compare(k.DYNAMIC_UTC, 16, 16,
        ()=>api.TzSpecificLocalTimeToSystemTimeEx.handler([KEY, SECTION, RESULT]), 432);
    // Lend a real record for the current year, then make the embedded bias
    // disagree with it so the extended conversion must resolve its key.
    const year = new Date().getUTCFullYear();
    const row = span(INDEX, k.ZONE_ROW);
    assert.equal(k.ZONE_ROW, 436);
    assert.equal(api.EnumDynamicTimeZoneInformation.handler([0, KEY]), 0);
    view.setUint32(INDEX, year, true);
    bytes.set(memory.subarray(KEY, KEY + 432), INDEX + 4);
    const rules = [NIL, NIL, row, NIL, NIL, span(RESULT, 432)];
    assert.equal(media(k.ZONE_ENUM, rules, 0, year), 0);
    assert.deepEqual(bytes.subarray(RESULT, RESULT + 432),
        memory.subarray(KEY, KEY + 432));
    guest.set32(KEY, 9999);
    bytes.set(memory.subarray(KEY, KEY + 432), KEY);
    rules[1] = span(KEY, 432);
    rules[5] = span(RESULT, 172);
    assert.equal(media(k.ZONE_YEAR, rules, year),
        api.GetTimeZoneInformationForYear.handler([year, KEY, RESULT]));
    assert.deepEqual(bytes.subarray(RESULT, RESULT + 172),
        memory.subarray(RESULT, RESULT + 172));
    setSystemTime(guest, SECTION, Date.UTC(year, 5, 1));
    bytes.set(memory.subarray(SECTION, SECTION + 16), SECTION);
    rules[0] = span(SECTION, 16);
    rules[5] = span(RESULT, 16);
    assert.equal(media(k.DYNAMIC_LOCAL, rules),
        api.SystemTimeToTzSpecificLocalTimeEx.handler([KEY, SECTION, RESULT]));
    assert.deepEqual(bytes.subarray(RESULT, RESULT + 16),
        memory.subarray(RESULT, RESULT + 16));
    guest.set64(SECTION, 5n);
    guest.set64(KEY, 1n << 63n);
    compare(k.COMPARE_TIME, 8, 4, ()=>{
        guest.set32(RESULT, guest.u64(SECTION) < guest.u64(KEY) ? -1 : 1);
        return 1;
    }, 8);
    compare(k.SET_CLOCK, 0, 0, ()=>api.SetSystemTime.handler());
    for (const time of [0n, msToFileTime(123456789) + 9999n, msToFileTime(NOW)])
    {
        guest.set64(SECTION, time);
        compare(k.SET_TIME, 8, 0, ()=>api.SetFileTime.handler([id, 0, 0, SECTION]), 0, id);
        compare(k.GET_TIME, 0, 24,
            ()=>api.GetFileTime.handler([id, RESULT, RESULT + 8, RESULT + 16]), 0, id);
        assert.equal(view.getBigUint64(RESULT + 16, true), msToFileTime(modified));
    }
    compare(k.HANDLE_INFO, 0, 52,
        ()=>api.GetFileInformationByHandle.handler([id, RESULT]), 0, id);
    for (const [kind, op, size] of [[0, k.BASIC_INFO, 40], [1, k.STANDARD_INFO, 24],
        [2, k.NAME_INFO, 50], [9, k.TAG_INFO, 8]])
    {
        for (const room of [3, 9, size])
        {
            compare(op, 0, room,
                ()=>api.GetFileInformationByHandleEx.handler([id, kind, RESULT, room]), 0, id);
        }
    }
    assert.equal(call(k.CLOSE_FILE, id), 0);
    refuse(k.INVALID_HANDLE, ()=>media(k.GET_TIME, [NIL, NIL, NIL, NIL, NIL,
        span(RESULT, 24)], id));
}

/** @param {Trial} trial @param {number} seed */
function drives(trial, seed){
    const { width, span, media, bytes, view, text, k, refuse, call } = trial;
    const memory = new Uint8Array(0x8000);
    const guest = guestOver(memory, width);
    const pick = random(seed);
    const file = 'disk.tmp';
    assert.equal(call(k.CREATE_FILE, 0, file), 1);
    const id = call(k.OPEN_FILE, W, file, 7);
    assert.ok(id > 0);
    let error = 0;
    const cd = { kind: 'cdrom', size: FOUR + pick(300000), label: 'DATA', serial: pick(FOUR) };
    const host = { guest, pointerSize: width, drives: ()=>['C', 'D', 'F'],
        currentDirectory: ()=>'C:\\work', setLastError(/** @type {number} */ n){ error = n; },
        handles: { resolve: (/** @type {number} */ n)=>n === id ? { path: 'C:\\' + file } : null },
        volume: (/** @type {string} */ letter)=>letter === 'D' ? cd : null };
    const api = createDriveFunctions(host);
    const cat = span(CATALOG, k.CATALOG_BYTES);
    assert.equal(media(k.DRIVE_INIT, [cat], 67, 1), 1);
    assert.equal(media(k.DRIVE_ADD, [cat], 67), 1);
    view.setUint32(EXTRA, cd.serial, true);
    assert.equal(media(k.DRIVE_ADD, [cat, text(PATH, cd.label), span(EXTRA, 4)],
        68, 1, cd.size), 1);
    assert.equal(media(k.DRIVE_ADD, [cat], 70), 1);
    assert.equal(media(k.DRIVE_MASK, [cat]), api.GetLogicalDrives.handler());
    view.setUint32(CATALOG, 0, true);
    refuse(k.BAD_LAYOUT, ()=>media(k.DRIVE_MASK, [cat]));
    view.setUint32(CATALOG, k.DRIVE_VERSION, true);
    /** @param {number} op @param {string | null} name @param {number} room
     * @param {(path: number) => number} js @param {number} [arg] @param {number} [aux]
     * @param {number[]} [d] @param {number[]} [e] @param {string | null} [c] */
    function check(op, name, room, js, arg = W, aux = 0, d = NIL, e = NIL, c = null){
        error = 0;
        guest.setText(PATH, name ?? '', true);
        guest.setText(KEY, c ?? '', true);
        bytes.fill(0xbb, EXTRA - 1, RESULT + 600);
        memory.fill(0xbb, EXTRA - 1, RESULT + 600);
        if (op === k.HOST_NAME_EX || op === k.HOST_NAME)
        {
            guest.set32(EXTRA, room / 2);
            view.setUint32(EXTRA, room / 2, true);
        }
        const args = [cat, text(PATH, name), text(KEY, c), d, e, span(RESULT, room)];
        const got = media(op, args, arg, aux, width);
        const value = js(name === null ? 0 : PATH);
        const expected = error > 0 ? -error : value | 0;
        const tag = [op, name, room, aux, c].join('/');
        assert.equal(got, expected, tag);
        assert.deepEqual(bytes.subarray(EXTRA - 1, RESULT + 600),
            memory.subarray(EXTRA - 1, RESULT + 600), tag);
        return got;
    }
    const meta = span(EXTRA, 12);
    const length = span(EXTRA, 4);
    check(k.MOUNT_SET, null, 0, ()=>api.SetVolumeMountPointW.handler());
    check(k.MOUNT_DELETE, null, 0, ()=>api.DeleteVolumeMountPointW.handler());
    for (const room of [0, 8, 9])
    {
        check(k.HOST_NAME, null, room * 2,
            ()=>api.GetComputerNameW.handler([RESULT, EXTRA]), W, 0, length);
    }
    for (const room of [0, 1, 12, 13, 30])
    {
        check(k.DRIVE_LIST, null, room,
            ()=>api.GetLogicalDriveStringsA.handler([room, RESULT]), 0);
        check(k.DRIVE_LIST, null, room * 2,
            ()=>api.GetLogicalDriveStringsW.handler([room, RESULT]));
    }
    const roots = [null, '', '\\', 'D:/', 'C:', 'd:', 'x:\\', '\\\\?\\F:\\',
        '\\\\.\\C:\\', 'C:\\dir', 'f:rel', volumeName('D').toUpperCase(), 'rel'];
    for (const root of roots)
    {
        check(k.DRIVE_TYPE, root, 0, p=>api.GetDriveTypeW.handler([p]));
        check(k.DRIVE_SPACE, root, 16, p=>api.GetDiskFreeSpaceW.handler([
            p, RESULT, RESULT + 4, RESULT + 8, RESULT + 12]));
        check(k.DRIVE_BYTES, root, 24, p=>api.GetDiskFreeSpaceExW.handler([
            p, RESULT, RESULT + 8, RESULT + 16]));
        for (const room of [3, 5, 40])
        {
            check(k.VOLUME_INFO, root, room * 2, p=>api.GetVolumeInformationW.handler([
                p, RESULT, room, EXTRA, EXTRA + 4, EXTRA + 8, SECOND, room]),
            W, 0, meta, span(SECOND, room * 2));
            check(k.VOLUME_PATH, root, room * 2, p=>api.GetVolumePathNameW.handler([
                p, RESULT, room]));
        }
        check(k.VOLUME_NAME, root, 100, p=>api.GetVolumeNameForVolumeMountPointW.handler([
            p, RESULT, 50]));
    }
    for (const path of [volumeName('C'), volumeName('Z'), 'bad', volumeName('D') + 'folder'])
    {
        for (const room of [4, 5, 49, 50])
        {
            check(k.VOLUME_PATHS, path, room * 2,
                p=>api.GetVolumePathNamesForVolumeNameW.handler([p, RESULT, room, EXTRA]),
                W, 0, length);
            check(k.VOLUME_PATH, path, room * 2, p=>api.GetVolumePathNameW.handler([
                p, RESULT, room]));
        }
    }
    const find = check(k.VOLUME_FIRST, null, 100,
        ()=>api.FindFirstVolumeW.handler([RESULT, 50]));
    assert.ok(find > 0);
    for (const room of [49, 50, 50, 50])
    {
        check(k.VOLUME_NEXT, null, room * 2,
            ()=>api.FindNextVolumeW.handler([find, RESULT, room]), find + W);
    }
    check(k.VOLUME_CLOSE, null, 0, ()=>api.FindVolumeClose.handler([find]), find);
    check(k.VOLUME_CLOSE, null, 0, ()=>api.FindVolumeClose.handler([find]), find);
    for (const [at, point] of mountPointsOf(host).entries())
    {
        assert.equal(media(k.MOUNT_POINTS, [cat, NIL, NIL, meta, span(SECOND, 128),
            span(RESULT, 128)], at), 1);
        assert.deepEqual(bytes.subarray(EXTRA, EXTRA + 12), point.id);
        for (const [start, s] of /** @type {const} */ ([[RESULT, point.link],
            [SECOND, point.device]]))
        {
            assert.deepEqual(bytes.subarray(start, start + s.length * 2 + 2),
                encoded(s + '\0', 1).subarray(2));
        }
    }
    for (const [flags, target] of /** @type {const} */ ([[0, 'd:/one'], [1, '\\Device\\Two'],
        [6, 'd:/one'], [2, null], [2, null]]))
    {
        check(k.DOS_DEFINE, 'Alias', 0,
            p=>api.DefineDosDeviceW.handler([flags, p, target === null ? 0 : KEY]),
            flags, 0, NIL, NIL, target);
        for (const path of [null, 'alias', 'c:', 'D:', 'F:'])
        {
            check(k.DOS_QUERY, path, 128, p=>api.QueryDosDeviceW.handler([p, RESULT, 64]));
        }
    }
    for (const [device, flags, target] of /** @type {const} */ ([
        ['One', 0, 'd:/a'], ['Two', 0, 'f:/b'], ['ONE', 0, 'c:/c'], ['one', 6, 'd:/a'],
    ]))
    {
        check(k.DOS_DEFINE, device, 0,
            p=>api.DefineDosDeviceW.handler([flags, p, KEY]), flags, 0, NIL, NIL, target);
        check(k.DOS_QUERY, null, 128, p=>api.QueryDosDeviceW.handler([p, RESULT, 64]));
    }
    for (const letter of ['C', 'D'])
    {
        const path = letter + ':\\';
        check(k.VOLUME_LABEL, path, 0, ()=>{
            guest.setText(PATH, path, false);
            guest.setText(KEY, 'updated', false);
            return api.SetVolumeLabelA.handler([PATH, KEY]);
        }, 0, 0, NIL, NIL, 'updated');
    }
    check(k.HANDLE_VOLUME, 'C:', 64, ()=>api.GetVolumeInformationByHandleW.handler([
        id, RESULT, 32, EXTRA, EXTRA + 4, EXTRA + 8, SECOND, 32]), id, 0, meta, span(SECOND, 64));
    check(k.VOLUME_INFO, 'C:', 64, p=>api.GetVolumeInformationW.handler([
        p, RESULT, 32, EXTRA, EXTRA + 4, EXTRA + 8, SECOND, 4]), W, 0, meta, span(SECOND, 8));
    const native = api.GetVolumeInformationByHandleW.natives.NtQueryVolumeInformationFile;
    for (const kind of [1, 3, 4, 5, 7, 2])
    {
        for (const room of [0, 8, 14, 19, 32, 99])
        {
            check(k.VOLUME_QUERY, 'C:', room,
                ()=>native.handler([id, EXTRA, RESULT, room, kind]), id, kind,
                NIL, span(EXTRA, 2 * width));
        }
    }
    for (let i = 0; i < 32; i++)
    {
        const root = String.fromCharCode(65 + pick(8)) + ':\\' + pick(12);
        const room = pick(8);
        check(k.VOLUME_PATH, root, room * 2,
            p=>api.GetVolumePathNameW.handler([p, RESULT, room]));
        const format = pick(9);
        check(k.HOST_NAME_EX, null, room * 2,
            ()=>api.GetComputerNameExW.handler([format, RESULT, EXTRA]), W + format, 0, length);
    }
    assert.equal(call(k.CLOSE_FILE, id), 0);
}

/** @param {Trial} trial */
function directory({ k, bytes, view, call, span, text, media, refuse, tree, width }){
    const name = 'folder';
    const path = 'C:\\' + name;
    assert.equal(call(k.CREATE_DIR, 0, name), 1);
    const entries = ['alpha', 'beta', 'gamma😀'].map((leaf, i)=>({
        name: leaf, size: FOUR + i, modified: NOW + i, isDirectory: false,
    }));
    for (const e of entries)
    {
        assert.equal(call(k.INDEX_FILE, 0, name + '\\' + e.name, e.size, e.modified), 1);
    }
    view.setUint32(KEY, 0x02000000, true);
    const id = tree.call(k.OPEN_FILE, W, 0, 0, 3, 7,
        ...text(PATH, name).slice(0, 2), name.length, name.length,
        ...span(KEY, 2), ...span(COUNT, 2));
    assert.ok(id > 0);
    const memory = new Uint8Array(0x8000);
    /** @type {number} */
    let error;
    const holder = { path };
    const ids = new Map([['C:', 5], [path, 65]]);
    entries.forEach((e, i)=>ids.set(path + '\\' + e.name, 66 + i));
    const api = createFileTimeFunctions({ guest: guestOver(memory, width),
        setLastError: code=>{ error = code; }, resolveHandle: ()=>holder,
        stat: ()=>({ exists: true, isDirectory: true, modified: Date.UTC(1980, 0), size: 0 }),
        fileId: file=>ids.get(file) ?? assert.fail(file), list: ()=>entries });
    const list = span(INDEX, 2048);
    const read = ()=>media(k.DIR_INFO, [list, NIL, NIL, NIL, NIL, span(RESULT, 1024)], id);
    view.setUint32(INDEX, 0, true);
    refuse(k.NO_ROOM, ()=>media(k.DIR_INFO,
        [span(INDEX, 32), NIL, NIL, NIL, NIL, span(RESULT, 512)], id));
    const short = [list, NIL, NIL, NIL, NIL, span(RESULT, 256, 200)];
    refuse(k.NEED_OUT, ()=>media(k.DIR_RESTART, short, id));
    for (const [kind, cap] of [[11, 80], [11, 221], [10, 112], [10, 512], [10, 512],
        [11, 1024]])
    {
        memory.fill(0xbb, RESULT, RESULT + 1100);
        bytes.fill(0xbb, RESULT, RESULT + 1100);
        error = 0;
        const answer = api.GetFileInformationByHandleEx.handler([id, kind, RESULT, cap]);
        const op = kind === 10 ? k.DIR_INFO : k.DIR_RESTART;
        const result = media(op, [list, NIL, NIL, NIL, NIL, span(RESULT, cap)], id);
        assert.equal(result, error ? -error : answer);
        assert.deepEqual(bytes.subarray(RESULT, RESULT + 1100),
            memory.subarray(RESULT, RESULT + 1100));
    }
    assert.equal(view.getUint32(INDEX, true), k.DIR_VERSION);
    view.setUint32(INDEX + 12, 17, true);
    refuse(k.BAD_LAYOUT, read);
    view.setUint32(INDEX + 12, 16, true);
    view.setUint32(INDEX + 16 + 60, 0xfffffffe, true);
    refuse(k.BAD_LAYOUT, read);
    assert.equal(call(k.CLOSE_FILE, id), 0);
}

test('media uses the single current source and only shared memory imports', ()=>{
    assert.equal(sourceDigest(PARTS.files), SOURCE_SHA256);
    for (const wasm of [FILES_32, FILES_64])
    {
        const module = new WebAssembly.Module(wasm);
        assert.deepEqual(WebAssembly.Module.imports(module).map(entry=>entry.name),
            ['memory', '__memory_base', '__table_base']);
    }
});

for (const width of /** @type {const} */ ([4, 8]))
{
    const bits = width * 8;
    test('media rejects narrowing and retired calls after exact reuse, wasm' + bits, async t=>{
        const trial = await setup(width, 64);
        t.after(()=>trial.close());
        mediaLifetime(trial);
    });
    test('sector misses, ISO enumeration and sealed reads, wasm' + bits, async t=>{
        const trial = await setup(width);
        let done = false;
        t.after(()=>trial.close(done));
        guards(trial);
        await disc(trial, 912783, false);
        await disc(trial, 315726, true);
        assert.deepEqual(trial.local, trial.clean);
        done = true;
    });
    for (const joliet of [false, true])
    {
        test('folded ISO versions, Joliet ' + joliet + ', wasm' + bits, async t=>{
            const trial = await setup(width, 2);
            let done = false;
            t.after(()=>trial.close(done));
            await duplicates(trial, joliet);
            assert.deepEqual(trial.local, trial.clean);
            done = true;
        });
    }
    test('ISO directory and mount grants, wasm' + bits, async t=>{
        const trial = await setup(width, MANY + 1, 4 << 20);
        let done = false;
        t.after(()=>trial.close(done));
        await manyDirectories(trial);
        assert.deepEqual(trial.local, trial.clean);
        done = true;
    });
    test('profile files across all four encodings, wasm' + bits, async t=>{
        const trial = await setup(width);
        let done = false;
        t.after(()=>trial.close(done));
        await profiles(trial, 0xba5501);
        assert.deepEqual(trial.local, trial.clean);
        done = true;
    });
    test('calendar, file handle metadata and volumes, wasm' + bits, async t=>{
        const trial = await setup(width);
        let done = false;
        t.after(()=>trial.close(done));
        calendar(trial, 621949);
        drives(trial, 0x31c902);
        directory(trial);
        assert.deepEqual(trial.local, trial.clean);
        done = true;
    });
}
