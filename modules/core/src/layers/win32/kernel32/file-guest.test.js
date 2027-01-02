/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's file calls (`file-guest.js`) answer and write as their JavaScript, input by input,
 * through the i386 and the x86-64: handles past the table, of other kinds and with a file's row,
 * rows the host has and rows it has not, places all over the window and past it. Against the
 * host's own handlers they are held by `file-guest.itest.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compiledAt } from '../../../system/guest-code.js';
import { COMPILED } from './file-guest.calls.js';
import * as sources from './file-guest.js';
import { EVENT_SLOTS } from './sync-guest.js';
import { compileModule } from '../../../../scripts/guest-code/compile.mjs';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { EVENT_TAG, HANDLE_WORD } from '../../kernel/internal/handle-words.js';

const { BASE, CHANGE_AT, CHANGE_WAS, FILE, GENERATION, LENGTH, LIES, NUMBER, OWNER, PIECES,
    PIECE_BYTES, PIECE_LENGTH, PLACE, READING_32, READING_64, READ_AT, SETS, SIZE_HIGH,
    SIZE_LOW } = sources;
const ROW_BYTES = 48;
/** The handles' words, four rows, two files' change words, what a call answers through a pointer,
 * a thread's block, the table of pieces, what they hold, all of them the same, a buffer. */
const TABLE = DATA;
const ROWS = DATA + 0x100;
const CHANGES = DATA + 0x1c0;
const ANSWER = DATA + 0x200;
const BLOCK = DATA + 0x280;
const HOLDS = DATA + 0x2000;
const HELD = DATA + 0x3000;
const INTO = DATA + 0x3800;
const ALL = 0x4000;
/** What a thread that reads nothing has: no pieces said, and the table with none.
 * @param {Uint8Array} bytes */
const emptied = bytes=>{
    bytes.fill(0, HOLDS - DATA, HOLDS - DATA + SETS * 2 * PIECE_BYTES);
    [READING_32, READING_64].forEach(at=>bytes.fill(0, BLOCK - DATA + at, BLOCK - DATA + at + 8));
};
const HANDLES = 16;

const placedOf = (/** @type {32 | 64} */ bits)=>Object.fromEntries(
    Object.entries(COMPILED).map(([name, fn])=>{
        const record = /** @type {any} */ (fn.at(bits));
        return [name, { ...record, code: compiledAt(record, 0, 0, { HANDLE_WORDS: TABLE }) }];
    }));
sources.HANDLE_WORDS[0] = TABLE;
const { same } = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined,
    /** @type {any} */ (placedOf(64)));
const HANDED = { host: ()=>0x0badf00d };

test('every file call in the guest answers and writes as its JavaScript', ()=>{
    const next = random(11);
    /** @type {Record<string, number[]>} */
    const taken = {};
    /** @param {string} name @param {any} input */
    const run = (name, input)=>{
        (taken[name] ??= [0, 0])[same(name, input, HANDED).handedOver ? 1 : 0]++;
    };
    for (let round = 0; round < 500; round++)
    {
        const bytes = new Uint8Array(ALL).map(()=>next());
        emptied(bytes);
        const view = new DataView(bytes.buffer);
        for (let slot = 0; slot < HANDLES; slot++)
        {
            const row = ROWS + (slot % 4) * ROW_BYTES;
            view.setUint32(slot * 4, [row, row, row, row, row, row, HANDLE_WORD.NONE,
                row | EVENT_TAG][next() % 8] >>> 0, true);
        }
        for (let one = 0; one < 4; one++)
        {
            const at = 0x100 + one * ROW_BYTES;
            const far = next() % 8 === 0 ? 1 : 0;
            const file = next() % 10 === 0 ? 0 : 3 + one;
            // About a piece's end, or its start, or a file's.
            const places = [next() % 300, PIECE_LENGTH - next() % 300,
                2 * PIECE_LENGTH + next() % 90, next() >>> 0, 0xffffffff - next() % 40];
            const place = places[next() % 9 === 0 ? 3 + next() % 2 : next() % 3] >>> 0;
            const words = { [PLACE]: place, [FILE]: file, [PIECES]: HOLDS, [BASE]: far * 9,
                [GENERATION]: (next() & ~1 | (next() % 6 === 0 ? 1 : 0)) >>> 0,
                [SIZE_LOW]: (place + [0, 0, next() % 900][next() % 3]) >>> 0, [SIZE_HIGH]: far,
                // One in six is of a file changed since.
                [CHANGE_AT]: CHANGES + one % 2 * 4,
                [CHANGE_WAS]: 7 + one % 2 + (next() % 6 === 0 ? 1 : 0) };
            for (const [word, value] of Object.entries(words))
            {
                view.setUint32(at + Number(word), value, true);
            }
            for (let number = far * 9; number < far * 9 + 3; number++)
            {
                const where = HOLDS - DATA + sources.placesOf(3 + one, number)
                    + (next() % 2) * PIECE_BYTES;
                // So that what is read of it lies in the room there is.
                const first = number === far * 9 + (place >>> 16) ? place & 0xff00 : 0;
                for (const [word, value] of /** @type {[number, number][]} */ ([
                    [OWNER, next() % 12 === 0 ? 0 : 3 + one],
                    [NUMBER, number + (next() % 12 === 0 ? 1 : 0)],
                    [LENGTH, next() % 4 === 0 ? next() % 400 : PIECE_LENGTH],
                    [LIES, HELD - first],
                    [READ_AT, 7 + one % 2 + (next() % 12 === 0 ? 1 : 0)]]))
                {
                    view.setUint32(where + word, value, true);
                }
            }
        }
        const handle = [(next() % HANDLES) * 4 + next() % 4, EVENT_SLOTS * 4, 0xffffffff,
            0][next() % 12 === 0 ? 1 + next() % 3 : 0];
        view.setUint32(CHANGES - DATA, 7, true);
        view.setUint32(CHANGES - DATA + 4, 8, true);
        const row = 0x100 + ((handle >>> 2) % 4) * ROW_BYTES;
        const place = view.getUint32(row + PLACE, true);
        const count = [0, 1, 2, 4, 64, next() % 300, 0xffffffff][next() % 7];
        const method = next() % 9 === 0 ? 3 + next() : next() % 3;
        // About where the window is, for the method; or anywhere.
        const by = [next() % 40 - 20, method === 0 ? place + next() % 300 : -(next() % 200),
            -place, next(), 0][next() % 5] | 0;
        const input = { teb: BLOCK, memory: /** @type {[number, Uint8Array][]} */ ([[DATA, bytes]]) };
        const answer = next() % 5 === 0 ? 0 : ANSWER;
        run('ReadFile', { stack: [handle, INTO, count, answer, next() % 9 === 0 ? ANSWER + 32 : 0],
            ...input });
        run('SetFilePointer', { stack: [handle, by, next() % 9 === 0 ? ANSWER : 0, method],
            ...input });
        run('SetFilePointerEx', { stack: [handle, by, next() % 9 === 0 ? next() : by >> 31, answer,
            method], ...input });
        run('GetFileSize', { stack: [handle, answer], ...input });
        run('GetFileSizeEx', { stack: [handle, answer], ...input });
        run('GetFileType', { stack: [handle], ...input });
    }
    assert.deepEqual(Object.keys(taken).sort(), Object.keys(COMPILED).sort(), 'every one of them');
    for (const [name, [answered, handed]] of Object.entries(taken))
    {
        assert.ok(answered > 50 && handed > 50, `${name}: ${answered} answered, ${handed} not`);
    }
});

test('a call that loses its exchange is the host\'s, with nothing changed', async()=>{
    // The same source with a generation no row has: another thread was first each time.
    const text = (await readFile(new URL('./file-guest.js', import.meta.url), 'utf8'))
        .replaceAll(/exchangePair\(row, place, generation,/g, 'exchangePair(row, place, generation ^ 2,');
    const lost = await import(`data:text/javascript,${encodeURIComponent(text)}`);
    lost.HANDLE_WORDS[0] = TABLE;
    const compiled = (/** @type {32 | 64} */ bits)=>Object.fromEntries(compileModule(text, { bits,
        file: 'lost.js', values: lost }).map((/** @type {any} */ fn)=>[fn.name, { ...fn,
        code: compiledAt(fn, 0, 0, { HANDLE_WORDS: TABLE }) }]));
    const held = equivalence(/** @type {any} */ (compiled(32)), lost, undefined,
        /** @type {any} */ (compiled(64)));
    const bytes = new Uint8Array(ALL).fill(0xcc);
    const view = new DataView(bytes.buffer);
    bytes.fill(0, 0, ROW_BYTES + 0x100);
    emptied(bytes);
    const piece = HOLDS - DATA + sources.placesOf(3, 0);
    for (const [at, value] of [[4, ROWS], [0x100 + GENERATION, 8], [0x100 + PLACE, 5],
        [0x100 + FILE, 3], [0x100 + PIECES, HOLDS], [0x100 + SIZE_LOW, 900],
        [piece + OWNER, 3], [piece + LENGTH, 900], [piece + LIES, HELD], [piece + READ_AT, 7],
        [0x100 + CHANGE_AT, CHANGES], [0x100 + CHANGE_WAS, 7], [CHANGES - DATA, 7]])
    {
        view.setUint32(at, value, true);
    }
    for (const [name, ...stack] of /** @type {[string, ...number[]][]} */ ([
        ['ReadFile', 4, INTO, 60, ANSWER, 0], ['SetFilePointer', 4, 30, 0, 0],
        ['SetFilePointerEx', 4, 30, 0, ANSWER, 0]]))
    {
        const input = { stack, memory: /** @type {[number, Uint8Array][]} */ ([[DATA, bytes]]),
            teb: BLOCK };
        // `same` holds a call handed over to memory, registers and stack as it found them.
        assert.ok(held.same(name, input, HANDED).handedOver, name);
        assert.ok(!same(name, input, HANDED).handedOver,
            `${name}: the guest's where the exchange is not lost`);
    }
});
