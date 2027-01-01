/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's stream calls (`inguest-streams.js`), input by input: the i386 and the x86-64
 * against the JavaScript (`same`), and what was answered against a model of the file. The model
 * is asked with a line feed after the window and with another byte there: an answer that hangs on
 * what the window does not hold is the host's to give. Against the host itself they are held by
 * `stream-guest.itest.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compiledAt } from '../../../system/guest-code.js';
import { COMPILED } from './inguest-streams.calls.js';
import * as sources from './inguest-streams.js';
import { compileModule } from '../../../../scripts/guest-code/compile.mjs';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';

const { BASE_HIGH, BASE_LOW, BYTES_AT, CHANGE_AT, CHANGE_WAS, GENERATION, LENGTH, OWNER, PLACE,
    ROWS, ROW_BYTES, SIZE_HIGH, SIZE_LOW, TEXT, UNGOT } = sources;
const [TABLE, STREAM, CHANGE, WINDOW, INTO] = [DATA, DATA + 0x400, DATA + 0x480, DATA + 0x500,
    DATA + 0x800];
const [EOF_FLAG, ERROR_FLAG] = [0x10, 0x20];
const PAST_THE_BUFFER = 0xcc;

const placedOf = (/** @type {32 | 64} */ bits)=>Object.fromEntries(
    Object.entries(COMPILED).map(([name, fn])=>{
        const record = /** @type {any} */ (fn.at(bits));
        return [name, { ...record, code: compiledAt(record, 0, 0,
            record.tables?.STREAM_ROWS === undefined ? {} : { STREAM_ROWS: TABLE }) }];
    }));
sources.STREAM_ROWS[0] = TABLE;
const { same } = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined,
    /** @type {any} */ (placedOf(64)));

/**
 * What a reading call makes of a file from `place` on: how many bytes of it, and those the
 * program has; null at the end of the data.
 *
 * @param {number[]} file @param {number} place @param {number} limit
 * @param {{ text: boolean, line: boolean }} how
 */
const readOf = (file, place, limit, { text, line })=>{
    /** @type {number[]} */
    const out = [];
    let at = place;
    while (out.length < limit)
    {
        if (at >= file.length || text && file[at] === 26)
        {
            return null;
        }
        const folded = text && file[at] === 13 && file[at + 1] === 10;
        out.push(folded ? 10 : file[at]);
        at += folded ? 2 : 1;
        if (line && out[out.length - 1] === 10)
        {
            break;
        }
    }
    return { out, place: at };
};

test('every stream call in the guest answers as its JavaScript, and as the file says', ()=>{
    const next = random(23);
    /** @type {Record<string, number[]>} */
    const taken = {};
    for (let round = 0; round < 400; round++)
    {
        const bytes = new Uint8Array(0xa00).fill(PAST_THE_BUFFER);
        const view = new DataView(bytes.buffer);
        const at = (/** @type {number} */ address)=>address - DATA;
        const fd = next() % 15 === 0 ? [ROWS, 0xffffffff, 2][next() % 3] : next() % 4;
        const row = at(TABLE) + (fd % 4) * ROW_BYTES;
        const length = next() % 9 === 0 ? 0 : 1 + next() % 40;
        const text = next() % 2 === 0;
        const window = Array.from({ length }, ()=>[13, 10, 0x61, 0x62, 13, 26, 0x63, 0x64, 0x65,
            0x66][next() % 10]);
        bytes.set(window, at(WINDOW));
        const place = [next() % (length + 1), next() % (length + 1), 0, length, -3,
            length + 9][next() % 6];
        const [baseLow, baseHigh] = [[0, 0], [next() % 5000, 0], [0xfffffff0, 0],
            [0xfffffff0, 2], [70, 1]][next() % 5];
        const base = baseLow + baseHigh * 2 ** 32;
        const size = base + length + next() % 900;
        const isHost = next() % 12 === 0;
        const isOther = next() % 14 === 0;
        const isChanged = next() % 6 === 0;
        const ungot = next() % 5 === 0 ? Math.min(length, Math.max(0, place) + next() % 3) : 0;
        bytes.fill(0, 0, at(WINDOW) - 4);
        view.setInt32(row + PLACE, place, true);
        view.setUint32(row + GENERATION, (next() & ~1 | (isHost ? 1 : 0)) >>> 0, true);
        view.setUint32(row + BASE_LOW, baseLow, true);
        view.setUint32(row + BASE_HIGH, baseHigh, true);
        view.setUint32(row + LENGTH, length, true);
        view.setUint32(row + UNGOT, ungot, true);
        view.setUint32(row + SIZE_LOW, size % 2 ** 32, true);
        view.setUint32(row + SIZE_HIGH, Math.floor(size / 2 ** 32), true);
        view.setUint32(row + CHANGE_AT, CHANGE, true);
        view.setUint32(row + CHANGE_WAS, 5, true);
        view.setUint32(at(CHANGE), isChanged ? 6 : 5, true);
        view.setUint32(row + OWNER, isOther ? STREAM + 32 : STREAM, true);
        view.setUint32(row + BYTES_AT, WINDOW, true);
        view.setUint32(row + TEXT, text ? 1 : 0, true);
        const flags = [0x80, 1, 1 | EOF_FLAG, 1 | EOF_FLAG | ERROR_FLAG,
            1 | ERROR_FLAG][next() % 5];
        // A FILE of either width: `_flag` and `_file` where each has them.
        for (const [offset, value] of [[12, flags], [16, fd], [24, flags], [28, fd]])
        {
            view.setUint32(at(STREAM) + offset, value, true);
        }
        const isLent = !isHost && !isOther && fd < ROWS;
        /** @type {[number, Uint8Array][]} */
        const memory = [[DATA, bytes]];
        /** A call; what it left, or null where the host has it. @param {string} name
         * @param {number[]} stack */
        const run = (name, stack)=>{
            const after = /** @type {any} */ (same(name, { stack, memory },
                { host: ()=>(name === '_ftelli64' ? 0x0badf00dn : 0x0badf00d) }));
            (taken[name] ??= [0, 0])[after.handedOver ? 1 : 0]++;
            if (after.handedOver)
            {
                return null;
            }
            assert.ok(isLent || name === 'feof' || name === 'ferror', `${name}: a row not lent`);
            const left = new DataView(after.data.buffer, after.data.byteOffset);
            return { eax: after.eax, edx: after.edx, data: after.data,
                place: left.getInt32(row + PLACE, true), ungot: left.getUint32(row + UNGOT, true),
                flags: left.getUint32(at(STREAM) + 12, true) };
        };
        /** What either file would have a call read. @param {number} limit @param {boolean} line */
        const expected = (limit, line)=>{
            const [one, other] = [10, 0x78].map(after=>
                readOf([...window, after, after], place, limit, { text, line }));
            assert.deepEqual(one, other, 'it hangs on what the window does not have');
            return /** @type {{ out: number[], place: number }} */ (one);
        };
        const into = (/** @type {{ data: Uint8Array }} */ { data }, /** @type {number} */ count)=>
            [...data.subarray(at(INTO), at(INTO) + count)];

        for (const name of ['fgetc', '_filbuf'])
        {
            const got = run(name, [STREAM]);
            if (got)
            {
                const read = expected(1, false);
                assert.deepEqual([got.eax, got.place], [read.out[0], read.place], name);
            }
        }
        const [each, count] = [[1, 1], [1, 3], [3, 4], [length - Math.max(place, 0), 1], [0, 3],
            [0x10000, 1], [1, 30]][next() % 7];
        const read = run('fread', [INTO, each, count, STREAM]);
        if (read)
        {
            const { out, place: end } = expected(each * count, false);
            assert.deepEqual([read.eax, read.place], [count, end], 'fread');
            assert.deepEqual(into(read, out.length + 1), [...out, PAST_THE_BUFFER]);
        }
        const room = [2, 4, 12, 60, 1, 0][next() % 6];
        const line = run('fgets', [next() % 9 === 0 ? 0 : INTO, room, STREAM]);
        if (line)
        {
            const { out, place: end } = expected(room - 1, true);
            assert.deepEqual([line.eax, line.place], [INTO, end], 'fgets');
            assert.deepEqual(into(line, out.length + 2), [...out, 0, PAST_THE_BUFFER]);
        }
        const back = place > 0 && next() % 3 > 0 ? window[place - 1] ?? 0x61
            : [-1, 0x61][next() % 2];
        const given = run('ungetc', [back, STREAM]);
        if (given)
        {
            assert.deepEqual([given.eax, given.place, given.flags, given.ungot], [back, place - 1,
                flags & ~EOF_FLAG, Math.max(place, ungot)], 'ungetc');
            assert.equal(window[place - 1], back);
        }
        const origin = next() % 9 === 0 ? 3 : next() % 3;
        const by = [next() % 40 - 20, origin === 0 ? baseLow + next() % 60 : -(next() % 60), -place,
            0, next()][next() % 5] | 0;
        /** @param {ReturnType<typeof run>} got @param {number} target @param {number} cleared */
        const moved = (got, target, cleared)=>{
            assert.ok(target >= 0 && !isChanged, 'a place before the start, or a file changed');
            const { place: now, ungot: left, flags: kept } = /** @type {any} */ (got);
            assert.deepEqual([now, left, kept], [target - base, 0, flags & ~cleared]);
        };
        const sought = run('fseek', [STREAM, by, origin]);
        const from = [0, base + place, size][origin];
        sought && moved(sought, from + by, EOF_FLAG);
        const far = next() % 4 === 0 ? [1, 2, -1][next() % 3] : by >> 31;
        const wide = run('_fseeki64', [STREAM, by, far, origin]);
        wide && moved(wide, from + far * 2 ** 32 + (by >>> 0), EOF_FLAG);
        const wound = run('rewind', [STREAM]);
        wound && moved(wound, 0, EOF_FLAG | ERROR_FLAG);
        const told = run('ftell', [STREAM]);
        told && assert.equal(told.eax | 0, (base + place) | 0, 'ftell');
        const long = run('_ftelli64', [STREAM]);
        long && assert.equal((long.edx | 0) * 2 ** 32 + (long.eax >>> 0), base + place,
            '_ftelli64');
        assert.equal(run('feof', [STREAM])?.eax, flags & EOF_FLAG);
        assert.equal(run('ferror', [STREAM])?.eax, flags & ERROR_FLAG);
        run('feof', [0]);
        run('ferror', [0]);
    }
    for (const name of ['fgetc', '_filbuf', 'fread', 'fgets', 'ungetc', 'fseek', '_fseeki64',
        'rewind', 'ftell', '_ftelli64', 'feof', 'ferror'])
    {
        assert.ok(taken[name].every(count=>count > 40), `${name}: ${taken[name]}`);
    }
});

test('a call that loses its exchange is the host\'s, with nothing changed', async()=>{
    // The same source with a generation no row has: another thread was first each time.
    const text = (await readFile(new URL('./inguest-streams.js', import.meta.url), 'utf8'))
        .replaceAll(/exchangePair\(row, place, generation,/g, 'exchangePair(row, place, generation ^ 2,');
    const lost = await import(`data:text/javascript,${encodeURIComponent(text)}`);
    lost.STREAM_ROWS[0] = TABLE;
    const compiled = (/** @type {32 | 64} */ bits)=>Object.fromEntries(compileModule(text, { bits,
        file: 'lost.js', values: lost }).map((/** @type {any} */ fn)=>[fn.name, { ...fn,
        code: compiledAt(fn, 0, 0, fn.tables?.STREAM_ROWS === undefined ? {}
            : { STREAM_ROWS: TABLE }) }]));
    const held = equivalence(/** @type {any} */ (compiled(32)), lost, undefined,
        /** @type {any} */ (compiled(64)));
    const words = new TextEncoder().encode('one\r\ntwo\nthree and more');
    for (const text_ of [0, 1])
    {
        const bytes = new Uint8Array(0xa00).fill(PAST_THE_BUFFER);
        bytes.fill(0, 0, 0x500);
        bytes.set(words, WINDOW - DATA);
        const view = new DataView(bytes.buffer);
        for (const [at, value] of [[GENERATION, 8], [PLACE, 1], [LENGTH, words.length],
            [OWNER, STREAM], [BYTES_AT, WINDOW], [TEXT, text_], [SIZE_LOW, words.length],
            [CHANGE_AT, CHANGE], [STREAM - DATA + 12, 0x11], [STREAM - DATA + 24, 0x11]])
        {
            view.setUint32(at, value, true);
        }
        for (const [name, ...stack] of /** @type {[string, ...number[]][]} */ ([['fgetc', STREAM],
            ['_filbuf', STREAM], ['fread', INTO, 2, 5, STREAM], ['fgets', INTO, 30, STREAM],
            ['fgets', INTO, 3, STREAM], ['ungetc', 0x6f, STREAM], ['fseek', STREAM, 4, 0],
            ['_fseeki64', STREAM, 4, 0, 1], ['rewind', STREAM]]))
        {
            // `same` holds a call handed over to memory, registers and stack as it found them.
            assert.ok(held.same(name, { stack, memory: [[DATA, bytes]] }, { host: ()=>1 })
                .handedOver, name);
            assert.ok(!same(name, { stack, memory: [[DATA, bytes]] }, { host: ()=>1 }).handedOver,
                `${name}: the guest's where the exchange is not lost`);
        }
    }
});
