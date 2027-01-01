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
import { logHost } from '../../log/testing.fixture.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { guestOver, NO_HEAP } from '../../win32/common/guest.fixture.js';
import { createFileFunctions } from '../../win32/kernel32/files.js';
import { createFileTimeFunctions, fileAttributes, msToFileTime }
    from '../../win32/kernel32/filetime.js';
import { createNamedObjects } from '../../win32/kernel32/named-objects.js';
import { createProfileFunctions } from '../../win32/kernel32/profile.js';
import { mountPointBuffer, symbolicLinkBuffer } from '../../win32/kernel32/reparse.js';
import { createVolume } from '../../win32/kernel32/vfs.js';
import { buildIso } from '../internal/iso/build.js';
import { openIso } from '../internal/iso/iso9660.js';
import { createIsoSource } from '../internal/iso/source.js';
import { createMemoryStore } from '../internal/memory-store.fixture.js';
import { createOverlay } from '../internal/tree.js';
import { createUnionSource } from '../internal/union-source.js';
import { createFilesystemModule } from '../module.js';
import { SOURCE_SHA256 } from './files.bytes.js';
import { createFileTree, openDriveMove, openFileTree } from './files.js';

const FOUR = 2 ** 32;
const NOW = 1709302393123;
const DOS = Date.UTC(1980, 0, 1);
const READ = 0x80000000;
const WRITE = 0x40000000;
const NONE = [0, 0, 0, 0];
const SPACE = 1 << 19;
const Q = 0x400;
const FIRST = 65532;
const SECOND = 0x11000;
const META = 0x12000;
const OUT = 0x13000;
const CURSOR = 0x16000;
const TABLE = 0x18000;
const OTHER = 0x19000;
const REPLY = 0x1a000;
const PAGE = 0x1b000;
const COPY = 0x1d000;
const VIEW = 0x20000;
const CAT = 0x30000;
const DISC = 0x40000;
const INDEX = 0x70000;

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];

/** @param {4 | 8} width */
async function setup(width){
    const reserve = width === 8 ? FOUR : SPACE * 2;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 4 });
    assert.equal(run.address, width === 8 ? 'i64' : 'i32');
    const left = createFileTree(run, 96);
    const right = createFileTree(run, 96);
    const tree = openFileTree(run, left.place);
    const other = openFileTree(run, right.place);
    const route = openDriveMove(run, left.place, right.place);
    const k = tree.numbers;
    const first = run.place(reserve, { name: 'nsdata', reaching: true });
    const base = width === 8 ? FOUR - 65536 : Math.ceil(first / 65536) * 65536;
    run.reach(first, base - first, base - first + SPACE);
    const buffer = bufferReaching(run.memory, base + SPACE);
    const bytes = new Uint8Array(buffer, base, SPACE);
    bytes.fill(0);
    const view = new DataView(buffer, base, SPACE);
    const record = new Uint32Array(buffer, base + Q, k.MEDIA_BYTES / 4);
    const u32 = new Uint32Array(buffer, base, SPACE / 4);
    const areas = [
        new Uint8Array(buffer, left.place.word * 4, left.bytes),
        new Uint8Array(buffer, right.place.word * 4, right.bytes),
        new Uint8Array(buffer, tree.local * 4, tree.bytes),
        new Uint8Array(buffer, other.local * 4, other.bytes),
        new Uint8Array(buffer, route.sourceLocal * 4, route.bytes),
        new Uint8Array(buffer, route.destinationLocal * 4, route.bytes),
    ];
    const catalog = span(CAT, k.CATALOG_BYTES);
    if (width === 8)
    {
        assert.ok(base + FIRST < FOUR && base + FIRST + 6 > FOUR && base + OUT > FOUR);
    }
    /** @param {number} at @param {number} n @param {number} [ready] */
    function span(at, n, ready = n){
        return [...pair(base + at), n, ready];
    }
    /** @param {number} at @param {string} s */
    function text(at, s){
        for (let i = 0; i < s.length; i++)
        {
            view.setUint16(at + i * 2, s.charCodeAt(i), true);
        }
        return span(at, s.length * 2);
    }
    /** @param {number} at @param {number} size */
    function string(at, size){
        assert.ok(size >= 0 && size <= 4096);
        return String.fromCharCode(...new Uint16Array(buffer, base + at, size));
    }
    /** @param {number[][]} args */
    function request(args){
        record.fill(0);
        args.forEach((value, i)=>record.set(value, 4 * i));
        return span(Q, k.MEDIA_BYTES);
    }
    /** @param {number} op @param {number[][]} args @param {number} [id]
     * @param {number} [aux] @param {number} [stamp] @param {typeof tree} [side] */
    function media(op, args, id = 0, aux = 0, stamp = 0, side = tree){
        return side.media(op, id, aux, ...pair(stamp), ...request(args));
    }
    /** @param {number} op @param {string} [path] @param {number} [id]
     * @param {string} [to] @param {number} [x] @param {number} [y]
     * @param {typeof tree} [side] */
    function call(op, path = '', id = 0, to = '', x = 0, y = 0, side = tree){
        const leftAt = text(FIRST, path).slice(0, 2);
        const rightAt = text(SECOND, to).slice(0, 2);
        const words = [k.STAT, k.PATH_OF_ID, k.LIST].includes(op) ? 2048
            : [k.FILE_SIZE, k.SEEK, k.OPEN_FILE, k.POSITION].includes(op) ? 2 : 0;
        return side.call(op, id, ...pair(x), ...pair(y), ...leftAt, path.length, path.length,
            ...rightAt, to.length, to.length, ...words ? span(OUT, words) : NONE);
    }
    /** @param {string} name @param {number} [access] @param {number} [share]
     * @param {number} [flags] @param {typeof tree} [side] */
    function open(name, access = READ, share = 7, flags = 0, side = tree){
        return call(k.OPEN_FILE, name, access,
            String.fromCharCode(flags & 65535, flags >>> 16), NOW, share * FOUR + 3, side);
    }
    /** @param {number} op @param {string} path @param {typeof tree} [side] */
    function named(op, path, side = tree){
        const result = media(op, [text(FIRST, path), NONE, NONE, span(META, 4),
            NONE, span(OUT, 1024)], 0, 0, 0, side);
        assert.ok(result >= 0 && result < 512, String(result));
        assert.equal(view.getUint16(OUT + result * 2, true), 0);
        return string(OUT, result);
    }
    /** @param {number} op @param {string} path @param {number} [size]
     * @param {number} [layer] @param {typeof tree} [side] */
    function mount(op, path, size = 0, layer = 1, side = tree){
        u32.set(pair(size), META / 4);
        return media(op, [text(FIRST, path), span(META, 8)], layer, 0, DOS, side);
    }
    /** @param {number} expected @param {() => number} send
     * @param {number[]} [reply] @param {number} [at] */
    function refuse(expected, send, reply = [], at = REPLY){
        const before = bytes.slice();
        const saved = areas.map(area=>area.slice());
        new Uint32Array(before.buffer, at, reply.length).set(reply);
        for (let i = 0; i < 2; i++)
        {
            assert.equal(send(), expected);
            assert.deepEqual(bytes, before);
            areas.forEach((area, index)=>assert.deepEqual(area, saved[index]));
        }
    }
    /** @param {number} at @param {number} offset @param {number} data
     * @param {number} [ready] @param {number} [access] */
    function loan(at, offset, data, ready = 4096, access = 1){
        u32.set([...pair(offset), ...pair(base + data), 4096, ready, access], at / 4);
        return span(at, 28);
    }
    // cold: the fixture holds one pair of mounted trees for the program.
    return { width, run, base, k, tree, other, left, right, route, call, open, media, mount,
        named, request, span, text, string, bytes, view, u32, refuse, catalog, loan,
        close(){
            route.dispose();
            tree.dispose();
            other.dispose();
            left.dispose();
            right.dispose();
            run.give(first);
            run.close();
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */

/** @param {Trial} h @param {string} directory
 * @param {ReturnType<ReturnType<typeof createOverlay>['list']>} entries */
function listing({ k, call, u32, string, view, bytes }, directory, entries){
    bytes.fill(0xb7, OUT - 1, OUT + 8193);
    const words = call(k.LIST, directory, 0, '*');
    let at = OUT;
    for (const e of entries)
    {
        const flags = fileAttributes({ isDirectory: e.directory, hidden: e.hidden,
            readOnly: e.readOnly, reparseTag: e.reparseTag,
            attributes: e.attributes ?? undefined });
        assert.equal(u32[at / 4], flags, e.name);
        for (const field of [4, 12, 20])
        {
            assert.equal(view.getBigUint64(at + field, true), msToFileTime(e.modified));
        }
        assert.equal(u32[at / 4 + 7] * FOUR + u32[at / 4 + 8], e.size);
        const units = u32[at / 4 + k.ENTRY_LENGTH];
        assert.equal(string(at + 4 * k.ENTRY_PATH, units + 1), e.path + '\0');
        at += 4 * (k.ENTRY_PATH + 1 + (units >> 1));
    }
    assert.equal(words * 4, at - OUT);
    assert.equal(bytes[at], 0xb7);
    assert.equal(bytes[OUT - 1], 0xb7);
}

/** @param {Trial} h */
function linkOrder({ k, media, call, text, named, u32 }){
    const writable = createMemoryStore({ A: 'first' });
    const overlay = createOverlay({ source: createMemoryStore({}), writable, now: ()=>NOW });
    assert.equal(call(k.CREATE_FILE, 'A'), 1);
    for (const name of ['B', 'C'])
    {
        overlay.link(['A'], [name]);
        assert.equal(media(k.HARD_LINK, [text(FIRST, 'A'), text(SECOND, name)]), 1);
    }
    const id = call(k.FILE_ID, 'A');
    assert.equal(overlay.moveFile(['B'], ['D']), true);
    assert.equal(call(k.RENAME, 'B', 0, 'D'), 0);
    overlay.removeFile(['A']);
    assert.equal(call(k.REMOVE_FILE, 'A'), 0);
    assert.equal(call(k.FILE_ID, 'C'), id);
    assert.equal(call(k.FILE_ID, 'D'), id);
    assert.equal(named(k.STORE_KEY, 'D'), overlay.stat(['D'])?.identity);

    assert.equal(call(k.INDEX_FILE, 'private', 1), 1);
    assert.equal(media(k.HARD_LINK, [text(FIRST, 'private'), text(SECOND, 'public')]), 1);
    /** @param {string} path */
    const hidden = path=>{
        assert.ok(call(k.STAT, path) > 0);
        return u32[OUT / 4] & 2;
    };
    assert.equal(hidden('private'), 2);
    assert.equal(hidden('public'), 0);
    assert.equal(call(k.REMOVE_FILE, 'private'), 0);
    assert.equal(hidden('public'), 0);
}

/** @param {Trial} h @param {number} seed */
function layers(h, seed){
    const { k, media, mount, named, call, text, span, u32, refuse, tree, request } = h;
    const stores = [
        createMemoryStore({ 'Data\\Same': 'first', 'Data\\Wall': 'block',
            'Data\\Top': 'upper' }),
        createMemoryStore({ 'data\\SAME': 'shadowed', 'data\\wall\\x': 'blocked',
            'data\\Low': 'lower' }),
    ];
    const writable = createMemoryStore({ 'DATA\\LOCAL': 'patch', 'DATA\\top': 'x' });
    const overlay = createOverlay({ source: createUnionSource(stores), writable, now: ()=>NOW });
    for (const [layer, store] of [...stores, writable].entries())
    {
        for (const e of store.list())
        {
            const op = layer === 2 ? e.directory ? k.WRITABLE_DIR : k.WRITABLE_FILE
                : e.directory ? k.SOURCE_DIR : k.SOURCE_FILE;
            const result = mount(op, e.path, e.size, layer + 1);
            const shadow = layer === 1 && e.path !== 'data\\Low';
            assert.equal(result, Number(!shadow), e.path);
        }
    }
    listing(h, 'data', overlay.list(['data']));
    assert.equal(named(k.SOURCE_KEY, 'DATA\\low'), 'data\\Low');
    assert.equal(u32[META / 4], 2);
    assert.equal(named(k.STORE_KEY, 'data\\low'), 'DATA\\Low');
    assert.equal(call(k.STAT, 'data\\Wall\\x'), k.NOT_A_DIRECTORY);
    overlay.removeFile(['Data', 'Same']);
    assert.equal(media(k.HIDE_SOURCE, [text(FIRST, 'data\\Same')]), 0);
    assert.equal(mount(k.SOURCE_FILE, 'data\\same', 8, 3), 0);
    assert.equal(call(k.STAT, 'data\\Same'), k.NOT_FOUND);
    /** @param {number} limit */
    const pick = limit=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / FOUR * limit);
    };
    for (let i = 0; i < 96; i++)
    {
        const name = (pick(2) ? 'Unit' : 'UNIT') + pick(12);
        const path = ['Data', name];
        const key = path.join('\\');
        const nameSpan = text(FIRST, key);
        const found = overlay.stat(path);
        if (!found)
        {
            overlay.createFile(path);
            assert.equal(call(k.CREATE_FILE, key, 0, '', NOW), 1);
        }
        else if (pick(2))
        {
            const alias = 'Data\\Alias' + pick(11);
            const args = [nameSpan, text(SECOND, alias)];
            const taken = overlay.stat(alias.split('\\'));
            if (!taken)
            {
                overlay.link(path, alias.split('\\'));
            }
            assert.equal(media(k.HARD_LINK, args), taken ? k.ALREADY_EXISTS : 1);
            assert.equal(call(k.FILE_ID, key), overlay.fileId(path));
            assert.equal(media(k.LINK_COUNT, [nameSpan]), overlay.stat(path)?.links);
        }
        else
        {
            overlay.removeFile(path);
            assert.equal(call(k.REMOVE_FILE, key), 0);
        }
        listing(h, 'DATA', overlay.list(['DATA']));
    }
    const p = text(FIRST, 'Data\\Low');
    const req = request([p, span(FIRST, 4)]);
    refuse(k.BAD_RANGE, ()=>tree.media(k.HARD_LINK, 0, 0, 0, 0, ...req));
    request([p, text(SECOND, 'Data\\more').map((v, i)=>i === 3 ? v - 1 : v)]);
    refuse(k.NEED_B, ()=>tree.media(k.HARD_LINK, 0, 0, 0, 0, ...req));
    const alias = text(SECOND, 'Data\\more');
    assert.equal(media(k.HARD_LINK, [p, alias]), 1);
    overlay.link(['data', 'Low'], ['Data', 'more']);
    listing(h, 'data', overlay.list(['data']));
}

/** @param {Trial} h */
async function mounts(h){
    const { k, catalog, media, span, text, call, named, open, bytes, view, other, u32 } = h;
    const layer = createFilesystemModule();
    const drives = { C: { writable: createMemoryStore() }, D: { writable: createMemoryStore() } };
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW, drives },
        await logHost());
    const files = createVolume(fs, null);
    try
    {
        assert.equal(media(k.DRIVE_INIT, [catalog], 67), 1);
        assert.equal(media(k.BIND_DRIVE, [catalog], 67), 1);
        assert.equal(media(k.BIND_DRIVE, [catalog], 68, 0, 0, other), 1);
        assert.equal(media(k.DRIVE_MASK, [catalog]), 12);
        const root = 'C:\\';
        for (const dir of ['Data', 'Junction', 'WINDOWS'])
        {
            assert.equal(call(k.CREATE_DIR, dir), Number(files.mkdir(root + dir)));
        }
        assert.equal(media(k.ENTER_DIR, [catalog, text(FIRST, 'c:/Data')]),
            Number(files.setCurrentDirectory('C:\\Data')));
        assert.equal(call(k.REMOVE_DIR, 'Data'), k.SHARING_VIOLATION);
        for (const raw of ['.', 'c:', '..\\..', '\\', 'C:\\', 'C:/Data/../Test. ', 'sub\\x'])
        {
            const n = media(k.ROUTE, [catalog, text(FIRST, raw), NONE, NONE, NONE,
                span(OUT, 1024)]);
            assert.equal(h.string(OUT, n), fs.resolve(raw).path.slice(3));
        }
        for (const raw of ['\\\\server\\share', '//server', '\\\\?\\UNC\\host\\x'])
        {
            assert.throws(()=>fs.resolve(raw), { code: 'INVALID_PATH' });
            assert.equal(media(k.ROUTE, [catalog, text(FIRST, raw)]), k.INVALID_PATH);
        }
        assert.equal(media(k.ROUTE, [catalog, text(FIRST, 'D:\\')]), k.NOT_SAME_DEVICE);
        const n = media(k.PROFILE_PATH, [catalog, NONE, NONE, NONE, NONE, span(OUT, 256)]);
        assert.equal(h.string(OUT, n), 'WINDOWS\\win.ini');
        const tag = 0xa0000003;
        const data = mountPointBuffer('C:\\Data');
        bytes.set(data, PAGE);
        assert.equal(files.setReparse(root + 'Junction', { tag, data, target: root + 'Data' }),
            null);
        const junction = text(FIRST, 'Junction');
        assert.equal(media(k.SET_POINT, [junction, span(PAGE, data.length)], tag), 1);
        assert.equal(media(k.GET_POINT, [junction, NONE, NONE, span(META, 4), NONE,
            span(OUT, 512)]), data.length);
        assert.equal(u32[META / 4], tag);
        assert.deepEqual(bytes.slice(OUT, OUT + data.length),
            files.reparseOf(root + 'Junction')?.data);
        assert.equal(named(k.POINT_TARGET, 'Junction'), 'Data');
        const legacy = [junction, NONE, text(SECOND, 'Data')];
        assert.equal(media(k.SET_POINT, legacy, tag), 1);
        const get = h.request([junction, NONE, NONE, span(META, 4), NONE,
            span(OUT, data.length - 1)]);
        h.refuse(data.length, ()=>h.tree.media(k.GET_POINT, 0, 0, 0, 0, ...get));
        bytes.fill(0x9a, OUT, OUT + data.length);
        assert.equal(media(k.GET_POINT, [junction, NONE, NONE, span(META, 4), NONE,
            span(OUT, data.length)]), data.length);
        assert.deepEqual(bytes.slice(OUT, OUT + data.length), data);
        h.request([junction, span(PAGE, data.length - 1)]);
        h.refuse(-4392, ()=>h.tree.media(k.SET_POINT, tag, 0, 0, 0, ...get));
        const name = 'Data\\Long file name.ini';
        const second = 'Data\\Long file number.ini';
        for (const file of [name, second])
        {
            const node = files.open(root + file, { create: true, write: true });
            assert.ok(node);
            files.close(node);
            assert.equal(call(k.CREATE_FILE, file, 0, '', NOW), 1);
        }
        const path = 'Junction\\Long file name.ini';
        assert.equal(named(k.LONG_PATH, path), files.finalPath(root + path).slice(3));
        assert.equal(call(k.LIST, 'Junction'), call(k.LIST, 'Data'));
        assert.equal(named(k.SHORT_PATH, name), name);
        assert.equal(media(k.MAKE_SHORT, [text(FIRST, name)]), 12);
        assert.equal(media(k.MAKE_SHORT, [text(FIRST, second)]), 12);
        assert.equal(named(k.SHORT_PATH, name), 'Data\\LONGFI~1.INI');
        assert.equal(named(k.SHORT_PATH, second), 'Data\\LONGFI~2.INI');
        assert.equal(named(k.LONG_PATH, 'junction\\longfi~2.ini'), second);
        const id = call(k.FILE_ID, name);
        assert.equal(id, files.fileId(root + name));
        assert.equal(call(k.FILE_ID, 'Data\\longfi~1.ini'), id);
        const more = 'DATA\\extra';
        assert.equal(files.link(root + more, root + name), null);
        assert.equal(media(k.HARD_LINK, [text(FIRST, name), text(SECOND, more)]), 1);
        assert.equal(media(k.LINK_COUNT, [text(FIRST, more)]), files.stat(root + name)?.links);
        assert.equal(files.link('D:\\extra', root + name), 'NOT_SAME_DEVICE');
        assert.equal(media(k.HARD_LINK, [text(FIRST, name), text(SECOND, 'extra')], 0, 68),
            k.NOT_SAME_DEVICE);
        const held = open(more, READ, 1);
        assert.ok(held > 0);
        assert.equal(call(k.REMOVE_FILE, more), k.SHARING_VIOLATION);
        assert.equal(call(k.REMOVE_FILE, name), 0);
        assert.ok(files.remove(root + name));
        assert.equal(call(k.HANDLE_ID, '', held), id);
        assert.equal(call(k.CLOSE_FILE, '', held), 0);
        assert.equal(call(k.PATH_OF_ID, '', id), k.ENTRY_PATH + 1 + (more.length >> 1));
        assert.equal(h.string(OUT + 4 * k.ENTRY_PATH, more.length),
            files.pathOfFileId(root, id)?.slice(3));
        assert.equal(call(k.CREATE_FILE, 'link'), 1);
        const link = symbolicLinkBuffer('Data\\extra', p=>p);
        bytes.set(link, PAGE);
        assert.equal(media(k.SET_POINT, [text(FIRST, 'link'), span(PAGE, link.length)],
            0xa000000c), 1);
        const reached = open('link');
        assert.ok(reached > 0);
        assert.equal(call(k.HANDLE_ID, '', reached), id);
        assert.equal(call(k.CLOSE_FILE, '', reached), 0);
        const literal = open('link', READ, 7, 0x200000);
        assert.ok(literal > 0);
        assert.equal(media(k.TAG_INFO, [NONE, NONE, NONE, NONE, NONE, span(OUT, 8)], literal), 1);
        assert.equal(view.getUint32(OUT + 4, true), 0xa000000c);
        assert.equal(call(k.CLOSE_FILE, '', literal), 0);
        assert.equal(media(k.SET_POINT, [text(FIRST, 'link'), NONE, text(SECOND, 'link')],
            0xa000000c), 1);
        assert.equal(open('link'), -1921);
        assert.equal(media(k.DROP_POINT, [text(FIRST, 'link')]), 1);
        assert.equal(media(k.DROP_POINT, [text(FIRST, 'link')]), k.NOT_POINT);
        const change = h.request([catalog, text(FIRST, 'D:\\')]);
        assert.equal(h.route.move(0, k.SWITCH_DIR, 0, 0, ...change),
            Number(files.setCurrentDirectory('D:\\')));
        const back = media(k.ROUTE, [catalog, text(FIRST, 'C:one'), NONE, NONE, NONE,
            span(OUT, 512)]);
        assert.equal(h.string(OUT, back), fs.resolve('C:one').path.slice(3));
        assert.equal(call(k.RENAME, 'Data', 0, 'old'), 0);
        assert.ok(files.rename('C:\\Data', 'C:\\old'));
    }
    finally
    {
        await layer.dispose();
    }
}

/** @param {Trial} h */
function identities(h){
    const { call, media, other, text, span, k, view, request, refuse, open } = h;
    const source = createOverlay({ writable: createMemoryStore({ first: '', second: '' }) });
    const next = createOverlay({ writable: createMemoryStore({ first: '', second: '' }) });
    for (const name of ['first', 'second'])
    {
        assert.equal(call(k.CREATE_FILE, name), 1);
        assert.equal(call(k.CREATE_FILE, name, 0, '', 0, 0, other), 1);
    }
    source.setAttributes(['first'], 6);
    assert.equal(call(k.SET_ATTR, 'first', 6), 0);
    const number = source.fileId(['second']);
    assert.equal(call(k.FILE_ID, 'second'), number);
    assert.equal(call(k.FILE_ID, 'first'), source.fileId(['first']));
    next.restoreLinks(source.links());
    const n = media(k.SAVE_IDS, []);
    assert.ok(n > 12);
    const saved = span(INDEX, n);
    assert.equal(media(k.SAVE_IDS, [NONE, NONE, NONE, NONE, NONE, saved]), n);
    assert.equal(view.getUint32(INDEX, true), k.ID_VERSION);
    const req = request([saved]);
    const load = ()=>other.media(k.LOAD_IDS, 0, 0, 0, 0, ...req);
    const end = view.getUint16(INDEX + n - 4, true);
    view.setUint16(INDEX + n - 4, 1, true);
    refuse(k.BAD_LAYOUT, load);
    view.setUint16(INDEX + n - 4, end, true);
    assert.equal(load(), 2);
    assert.equal(call(k.FILE_ID, 'second', 0, '', 0, 0, other), next.fileId(['second']));
    assert.equal(call(k.STAT, 'first', 0, '', 0, 0, other), k.ENTRY_PATH + 3);
    assert.equal(view.getUint32(OUT, true), next.stat(['first'])?.attributes);
    const id = media(k.OPEN_ID, [NONE, NONE, NONE, NONE, NONE, span(OUT, 8)],
        number, READ, 7, other);
    assert.ok(id > 0);
    assert.equal(call(k.HANDLE_ID, '', id, '', 0, 0, other), number);
    assert.equal(call(k.CLOSE_FILE, '', id, '', 0, 0, other), 0);
    assert.equal(media(k.RESTORE_ID, [text(FIRST, 'first')], number), k.ALREADY_EXISTS);
    const holder = open('second', READ + 0x10000);
    const reader = open('second');
    assert.ok(holder > 0 && reader > 0);
    assert.equal(call(k.DELETE_PENDING, '', holder, '', 0, 1), 0);
    assert.equal(open('second'), k.ACCESS_DENIED);
    assert.equal(media(k.STANDARD_INFO, [NONE, NONE, NONE, NONE, NONE, span(OUT, 24)],
        reader), 1);
    assert.equal(view.getUint8(OUT + 20), 1);
    assert.equal(call(k.CLOSE_FILE, '', holder), 0);
    assert.equal(call(k.FILE_ID, 'second'), number);
    assert.equal(call(k.CLOSE_FILE, '', reader), 0);
    assert.equal(call(k.PATH_OF_ID, '', number), k.NOT_FOUND);
}

/** @param {Trial} h */
async function enumeration(h){
    const { k, width, call, open, span, media, view, bytes, string, text } = h;
    const layer = createFilesystemModule();
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW,
        drives: { C: { writable: createMemoryStore() } } }, await logHost());
    const files = createVolume(fs, null);
    try
    {
        const path = 'C:\\Folder';
        assert.equal(call(k.CREATE_DIR, 'Folder'), Number(files.mkdir(path)));
        for (const name of ['Alpha', 'BETA', 'c😀', 'Straße'])
        {
            const node = files.open(path + '\\' + name, { write: true, create: true });
            assert.ok(node);
            files.close(node);
            assert.equal(call(k.CREATE_FILE, 'Folder\\' + name, 0, '', NOW), 1);
        }
        const id = open('Folder', READ, 7, 0x2000000);
        assert.ok(id > 0);
        const holder = { path };
        const memory = new Uint8Array(4096);
        const guest = guestOver(memory, width);
        let error = 0;
        const api = createFileTimeFunctions({ guest, resolveHandle: ()=>holder,
            stat: name=>files.stat(name), list: (name, pattern)=>files.list(name, pattern),
            fileId: name=>files.fileId(name), setLastError: code=>{ error = code; } });
        const cursor = span(CURSOR, 4096);
        for (const [kind, cap] of [[11, 222], [10, 114], [10, 900], [10, 900], [11, 900]])
        {
            if (cap === 114)
            {
                assert.ok(files.rename(path + '\\Alpha', path + '\\omega'));
                assert.equal(call(k.RENAME, 'Folder\\Alpha', 0, 'Folder\\omega'), 0);
            }
            memory.fill(0x71);
            bytes.fill(0x71, OUT - 1, OUT + cap + 1);
            error = 0;
            const answer = api.GetFileInformationByHandleEx.handler([id, kind, 256, cap]);
            const op = kind === 11 ? k.DIR_RESTART : k.DIR_INFO;
            assert.equal(media(op, [cursor, NONE, NONE, NONE, NONE, span(OUT, cap)], id),
                error ? -error : answer);
            assert.deepEqual(bytes.slice(OUT - 1, OUT + cap + 1), memory.slice(255, 257 + cap));
        }
        bytes.fill(0, CURSOR, CURSOR + 4096);
        const handles = createHandleTable();
        const handle = handles.open('directory', holder);
        const native = createFileFunctions({ guest, pointerSize: width, heap: NO_HEAP, handles,
            files: /** @type {Parameters<typeof createFileFunctions>[0]['files']} */ (files),
            namedObjects: createNamedObjects(), setLastError: code=>{ error = code; },
            writeConsole: ()=>{} });
        /** @param {number} kind @param {number} cap @param {number} flags
         * @param {string} [mask] */
        function query(kind, cap, flags, mask){
            memory.fill(0x67);
            memory.fill(0, 64, 80);
            if (mask !== undefined)
            {
                guest.setText(128, mask, true);
                guest.set32(64, mask.length * 2);
                guest.set32(64 + width, 128);
            }
            const queryFile = native.CreateFileW.natives.NtQueryDirectoryFile;
            const result = queryFile.handler([handle, 0, 0, 0, 32, 256, cap,
                kind, flags >> 1, mask === undefined ? 0 : 64, flags & 1]);
            bytes.fill(0x67, META - 1, META + width * 2 + 1);
            bytes.fill(0x67, OUT - 1, OUT + cap + 1);
            const pattern = mask === undefined ? NONE : text(FIRST, mask);
            const args = [cursor, pattern, NONE, NONE, span(META, 2 * width), span(OUT, cap)];
            const code = media(k.NATIVE_DIR, args, id, kind, flags) >>> 0;
            assert.equal(code, Number(result) >>> 0);
            assert.deepEqual(bytes.slice(META - 1, META + width * 2 + 1),
                memory.slice(31, 33 + width * 2));
            assert.deepEqual(bytes.slice(OUT - 1, OUT + cap + 1), memory.slice(255, 257 + cap));
            return code;
        }
        assert.equal(query(12, 15, 1, 'STRASSE'), 0x80000005);
        assert.equal(view.getUint32(OUT + 8, true), 12);
        assert.equal(string(OUT + 12, 1), 'S');
        assert.equal(bytes[OUT + 14], 0);
        assert.equal(view.getUint32(META + width, true), 15);
        assert.equal(query(12, 15, 0), 0x80000006);
        assert.equal(query(37, 200, 1), 0);
        assert.equal(string(OUT + 104, 6), 'Straße');
        assert.equal(view.getUint32(OUT + 96, true), files.fileId(path + '\\Straße'));
        assert.equal(query(1, 200, 1, 'none'), 0xc000000f);
        for (const kind of [1, 2, 3, 12, 37, 38])
        {
            assert.equal(query(kind, 1024, 3, '*'), 0);
            assert.equal(query(kind, 1024, 0), 0);
            assert.equal(query(kind, 1024, 0), 0x80000006);
        }
        assert.equal(query(37, 512, 3, '*'), 0);
        const victim = 'Folder\\BETA';
        /** @param {number} access */
        function claim(access){
            guest.setText(512, 'C:\\' + victim, true);
            return native.CreateFileW.handler([512, access, 7, 0, 3, 0, 0]);
        }
        const owner = claim(READ + 0x10000);
        const watcher = claim(READ);
        const first = open(victim, READ + 0x10000);
        const last = open(victim);
        assert.ok(first > 0 && last > 0 && watcher !== 0xffffffff && owner !== 0xffffffff);
        guest.set8(64, 1);
        assert.equal(native.SetFileInformationByHandle.handler([owner, 4, 64, 1]), 1);
        assert.equal(call(k.DELETE_PENDING, '', first, '', 0, 1), 0);
        assert.equal(claim(READ), 0xffffffff);
        assert.equal(open(victim), -error);
        assert.equal(native.CloseHandle.handler([owner]), 1);
        assert.equal(call(k.CLOSE_FILE, '', first), 0);
        assert.equal(call(k.FILE_ID, victim), files.fileId('C:\\' + victim));
        assert.equal(native.CloseHandle.handler([watcher]), 1);
        assert.equal(call(k.CLOSE_FILE, '', last), 0);
        assert.equal(query(37, 1024, 0), 0);
        assert.equal(query(37, 1024, 1), 0);
        handles.close(handle);
        assert.equal(call(k.CLOSE_FILE, '', id), 0);
    }
    finally
    {
        await layer.dispose();
    }
}

/** @param {Trial} h */
async function profiles(h){
    const { k, width, call, open, span, media, tree, text, bytes, base, view, loan, request,
        refuse, u32 } = h;
    const initial = '[main]\r\nsize=one\r\n';
    const name = 'WINDOWS\\win.ini';
    const layer = createFilesystemModule();
    const writable = createMemoryStore({ [name]: initial });
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW,
        drives: { C: { writable } } }, await logHost());
    const files = createVolume(fs, null);
    const memory = new Uint8Array(4096);
    const guest = guestOver(memory, width);
    const api = createProfileFunctions({ guest, heap: NO_HEAP,
        files: /** @type {Parameters<typeof createProfileFunctions>[0]['files']} */ (files),
        setLastError: code=>assert.fail(String(code)) });
    try
    {
        const nameAt = text(FIRST, name);
        const section = text(SECOND, 'main');
        const key = text(SECOND + 128, 'size');
        guest.setText(256, 'main', true);
        guest.setText(512, 'size', true);
        guest.setText(768, 'win.ini', true);
        assert.equal(h.mount(k.WRITABLE_FILE, name, initial.length), 1);
        assert.equal(media(k.HARD_LINK, [nameAt, text(SECOND + 256, 'alt')]), 1);
        assert.equal(files.link('C:\\alt', 'C:\\' + name), null);
        const id = open('alt', READ + WRITE);
        assert.ok(id > 0);
        const number = call(k.HANDLE_ID, '', id);
        text(FIRST, name);
        text(SECOND, 'main');
        bytes.set(new TextEncoder().encode(initial), PAGE);
        loan(TABLE + 28, 0, PAGE, 1);
        const grants = span(TABLE, 56);
        const args = [nameAt, grants, section, key, NONE, span(OUT, 40)];
        const req = request(args);
        const send = ()=>tree.media(k.INI_PAGED, READ + number, k.INI_STRING, 0, 0, ...req);
        refuse(k.NEED_PAGE, send, [number, 0, 0, initial.length, 0], TABLE + 4);
        loan(TABLE + 28, 0, OUT);
        refuse(k.BAD_RANGE, send);
        loan(TABLE + 28, 0, PAGE);
        async function compare(){
            const n = await api.GetPrivateProfileStringW.handler([256, 512, 0, 1024, 20, 768]);
            assert.equal(send(), n);
            assert.deepEqual(bytes.slice(OUT, OUT + 2 * n + 2),
                memory.slice(1024, 1026 + 2 * n));
        }
        await compare();
        const reply = span(REPLY, k.IO_WORDS);
        const pages = span(TABLE + 28, 1);
        assert.equal(tree.io(k.PAGE_READ, id, number, 0, 0, 0, ...pair(NOW), 0,
            ...span(OUT, 24), ...pages, ...reply), 0);
        assert.equal(u32[REPLY / 4], initial.length);
        assert.deepEqual(bytes.slice(OUT, OUT + initial.length),
            bytes.slice(PAGE, PAGE + initial.length));
        namedSize(initial.length);
        request(args);
        const sectionId = tree.io(k.CREATE_MAPPING, id, number, 4, 0, 0, ...pair(NOW), 0,
            ...NONE, ...NONE, ...reply);
        assert.ok(sectionId > 0);
        assert.equal(tree.io(k.MAP_VIEW, sectionId, number, 2, 0, 0, ...pair(NOW), 0,
            ...span(VIEW, initial.length), ...pages, ...reply), 0);
        const address = pair(base + VIEW);
        const changed = initial.indexOf('one');
        bytes.set(new TextEncoder().encode('two'), VIEW + changed);
        assert.equal(tree.io(k.DIRTY_VIEW, 0, number, 0, ...address, 0, 0, initial.length,
            ...NONE, ...NONE, ...reply), 0);
        const writer = files.open('C:\\alt', { write: true, shareWrite: true });
        assert.ok(writer);
        assert.equal(files.write(writer, changed, new TextEncoder().encode('two')), 3);
        files.close(writer);
        await compare();
        assert.equal(tree.io(k.FLUSH_VIEW, 0, number, 0, ...address, ...pair(NOW), 0,
            ...NONE, ...pages, ...reply), 0);
        /** @param {number} size */
        function namedSize(size){
            for (const path of ['alt', name])
            {
                assert.equal(media(k.NAMED_SIZE, [text(FIRST, path), NONE, NONE, NONE, NONE,
                    span(OUT, 8)]), 1);
                assert.equal(view.getBigUint64(OUT, true), BigInt(size));
                assert.equal(call(k.STAT, path) > 0, true);
                assert.equal(u32[OUT / 4 + 8], size);
            }
            assert.equal(call(k.FILE_SIZE, '', id), 0);
            assert.equal(u32[OUT / 4], size);
            text(FIRST, name);
        }
        namedSize(initial.length);
        const value = 'three';
        const edit = [nameAt, grants, section, key, text(SECOND + 256, value)];
        guest.setText(1280, value, true);
        const save = ()=>tree.media(k.INI_PAGED, number, k.INI_WRITE, ...pair(NOW), ...req);
        request(edit);
        loan(TABLE + 28, 0, PAGE, initial.length, 2);
        refuse(k.DISK_FULL, save);
        loan(TABLE + 28, 0, PAGE);
        assert.equal(save(),
            await api.WritePrivateProfileStringW.handler([256, 512, 1280, 768]));
        const current = files.stat('C:\\alt')?.size;
        assert.ok(current && current > initial.length);
        namedSize(current);
        const file = files.open('C:\\alt', { read: true });
        assert.ok(file);
        assert.deepEqual(bytes.slice(PAGE, PAGE + current), await files.read(file, 0, current));
        files.close(file);
        assert.deepEqual(bytes.slice(VIEW, VIEW + initial.length),
            bytes.slice(PAGE, PAGE + initial.length));
        assert.equal(tree.io(k.UNMAP_VIEW, 0, number, 0, ...address, ...pair(NOW), 0,
            ...NONE, ...pages, ...reply), 0);
        assert.equal(tree.io(k.CLOSE_MAPPING, sectionId, number, 0, 0, 0, 0, 0, 0,
            ...NONE, ...NONE, ...reply), 0);
        assert.equal(call(k.SEEK, '', id, '', 7), 0);
        assert.equal(call(k.SET_END, '', id, '', NOW), 0);
        namedSize(7);
        args[1] = span(PAGE, 4096);
        assert.equal(media(k.INI_STRING, args, READ + number), 0);
        assert.equal(call(k.CLOSE_FILE, '', id), 0);
        assert.equal(call(k.SEAL), 0);
        request(edit);
        refuse(k.WRITE_PROTECTED, save);
        edit[1] = span(PAGE, 4096);
        request(edit);
        refuse(k.WRITE_PROTECTED, ()=>tree.media(k.INI_WRITE, number, 0, ...pair(NOW), ...req));
    }
    finally
    {
        await layer.dispose();
    }
}

/** @param {Trial} h */
async function move(h){
    const { k, route, call, request, span, text, loan, bytes, other, refuse, media } = h;
    const data = Uint8Array.from({ length: 4157 }, (_, i)=>i * 13);
    const layer = createFilesystemModule();
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW,
        drives: { C: { writable: createMemoryStore({ 'a\\x': data }) },
            D: { writable: createMemoryStore() } } }, await logHost());
    const files = createVolume(fs, null);
    try
    {
        assert.equal(h.mount(k.WRITABLE_FILE, 'a\\x', data.length), 1);
        const id = call(k.FILE_ID, 'a');
        const file = call(k.FILE_ID, 'a\\x');
        bytes.set(data, PAGE);
        loan(TABLE, 0, PAGE);
        loan(TABLE + 28, 4096, PAGE + 4096, 60);
        loan(OTHER, 0, COPY, 0);
        loan(OTHER + 28, 4096, COPY + 4096, 0);
        const req = request([text(FIRST, 'a'), text(SECOND, 'b'), span(TABLE, 56),
            span(OTHER, 56), span(REPLY, 32)]);
        const saved = route.move;
        const send = ()=>saved(id, 0, ...pair(NOW), ...req);
        refuse(k.NEED_PAGE, send, [file, 4096, 0, 61, 0, 4096, 0], REPLY + 4);
        loan(TABLE + 28, 4096, PAGE + 4096);
        loan(OTHER + 28, 4096, PAGE, 0);
        refuse(k.BAD_RANGE, send);
        loan(OTHER + 28, 4096, COPY + 4096, 0, 2);
        refuse(k.DISK_FULL, send);
        loan(OTHER + 28, 4096, COPY + 4096, 0);
        assert.ok(files.rename('C:\\a', 'D:\\b'));
        assert.equal(send(), files.fileId('D:\\b'));
        assert.equal(call(k.STAT, 'a'), k.NOT_FOUND);
        assert.equal(files.stat('C:\\a'), null);
        assert.equal(call(k.FILE_ID, 'b\\x', 0, '', 0, 0, other), files.fileId('D:\\b\\x'));
        const node = files.open('D:\\b\\x', { read: true });
        assert.ok(node);
        assert.deepEqual(bytes.slice(COPY, COPY + data.length),
            await files.read(node, 0, data.length));
        assert.equal(bytes[COPY + data.length], 0);
        files.close(node);
        assert.equal(media(k.NAMED_SIZE, [text(FIRST, 'b\\x'), NONE, NONE, NONE, NONE,
            span(OUT, 8)], 0, 0, 0, other), 1);
        assert.equal(h.view.getBigUint64(OUT, true), BigInt(data.length));
        refuse(k.BAD_RANGE, ()=>saved(id, FOUR, ...pair(NOW), ...req));
        route.dispose();
        const again = openDriveMove(h.run, h.left.place, h.right.place);
        try
        {
            assert.deepEqual(new Set([again.sourceLocal, again.destinationLocal]),
                new Set([route.sourceLocal, route.destinationLocal]));
            refuse(k.BAD_LAYOUT, send);
        }
        finally
        {
            again.dispose();
        }
        const same = openDriveMove(h.run, h.left.place, h.left.place);
        try
        {
            refuse(k.BAD_RANGE, ()=>same.move(id, 0, ...pair(NOW), ...req));
        }
        finally
        {
            same.dispose();
        }
    }
    finally
    {
        await layer.dispose();
    }
}

/** @param {Trial} h */
async function disc(h){
    const { k, bytes, u32, base, span, media, catalog, request, refuse, tree, open, call,
        string, view } = h;
    const image = buildIso({ files: { 'Dup;1': 'old', 'dup;2': 'a longer body' },
        hidden: ['Dup;1'], label: 'Données' });
    const data = new DataView(image.buffer);
    const root = data.getUint32(17 * 2048 + 158, true) * 2048;
    const second = root + 68 + image[root + 68];
    const sector = data.getUint32(second + 2, true);
    data.setUint32(second + 2, sector + FOUR / 2048, true);
    const at = FOUR + sector * 2048;
    const end = at + 7;
    const iso = await openIso((offset, n)=>{
        const local = offset >= FOUR ? offset - FOUR : offset;
        return image.subarray(local, local + Math.max(0, Math.min(n, end - offset)));
    });
    const overlay = createOverlay({ source: createIsoSource(iso), writable: createMemoryStore(),
        readOnly: true });
    const entries = overlay.list([]);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'Dup');
    const expected = overlay.read(['DUP'], 0, 100);
    assert.equal(expected.length, 7);
    assert.equal(media(k.DRIVE_INIT, [catalog], 68), 1);
    bytes.set(image, DISC);
    u32.set([0, 0, ...pair(base + DISC), image.length, image.length], TABLE / 4);
    u32.set(pair(end), META / 4);
    const args = [span(TABLE, 24), NONE, span(REPLY, 12), catalog, span(META, 8), NONE];
    const n = media(k.ISO_LOAD, args, 68);
    assert.equal(n, 4 * (k.ISO_HEADER + 2 * (k.ISO_ENTRY_BYTES / 4 + 2 + 4)));
    args[5] = span(INDEX, n - 1);
    const req = request(args);
    const send = ()=>tree.media(k.ISO_LOAD, 68, 0, 0, 0, ...req);
    refuse(n, send);
    args[5] = span(INDEX, n);
    request(args);
    u32[TABLE / 4 + 5] = root;
    refuse(k.NEED_SECTOR, send, [root, 0, 1]);
    u32[TABLE / 4 + 5] = image.length;
    assert.equal(send(), n);
    listing(h, '', entries);
    const id = open('dUP');
    assert.ok(id > 0);
    const number = call(k.HANDLE_ID, '', id);
    assert.equal(media(k.HANDLE_VOLUME, [catalog, NONE, NONE, span(META + 16, 12), NONE,
        span(OUT, 64)], id), 1);
    assert.equal(view.getUint32(META + 16, true), iso.volume.serial);
    assert.equal(string(OUT, iso.volume.label.length), iso.volume.label);
    args[1] = args[5];
    args[3] = NONE;
    args[5] = span(OUT, 32);
    request(args);
    const read = ()=>tree.media(k.ISO_HANDLE, id, number, 0, 0, ...req);
    refuse(k.NEED_SECTOR, read, [...pair(at), 7]);
    u32.set([...pair(at), ...pair(base + DISC + sector * 2048), 7, 7], TABLE / 4 + 6);
    args[0] = span(TABLE, 48);
    request(args);
    bytes.fill(0xb7, OUT - 1, OUT + 33);
    assert.equal(read(), expected.length);
    assert.deepEqual(bytes.slice(OUT, OUT + 7), expected);
    assert.equal(bytes[OUT - 1], 0xb7);
    assert.equal(bytes[OUT + 7], 0xb7);
    refuse(0, read);
    assert.equal(call(k.POSITION, '', id), 0);
    assert.equal(view.getBigUint64(OUT, true), 7n);
    assert.equal(call(k.CLOSE_FILE, '', id), 0);
}

test('the namespace gate uses the current files source', ()=>{
    assert.equal(sourceDigest(PARTS.files), SOURCE_SHA256);
});

for (const width of /** @type {const} */ ([4, 8]))
{
    for (const seed of [101, 2123])
    {
        test('layer priority and linked names, seed ' + seed + ', wasm' + width * 8, async t=>{
            const h = await setup(width);
            t.after(()=>h.close());
            layers(h, seed);
        });
    }
    for (const program of [mounts, identities, linkOrder, enumeration, profiles, move, disc])
    {
        test('mounted namespace ' + program.name + ', wasm' + width * 8, async t=>{
            const h = await setup(width);
            t.after(()=>h.close());
            await program(h);
        });
    }
}
