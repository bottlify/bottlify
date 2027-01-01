/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * user32's guest code (`inguest.js`) answers and writes as its JavaScript,
 * input by input, through its i386 and its x86-64: positions in and out of
 * what the cursor's word holds, a null pointer, counts on either side of zero
 * and at a LONG's ends, a queue resting or not and a look at a part of it.
 * Against the host's own handlers it is held by `user-words.itest.js` and
 * `queue-words.itest.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compiledAt } from '../../../system/guest-code.js';
import { TEB, TEB64 } from '../kernel32/teb.js';
import { COMPILED } from './inguest.calls.js';
import * as sources from './inguest.js';
import { CURSOR_UNKNOWN, PLACE, PLACE_COUNT, QUEUE_WORD, USER_WORD, cursorWord }
    from './user-words.js';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';

const POINT = DATA + 0x20;

/** The code as `user-words.js` places it, USER_WORDS holding the block's address. */
const placedOf = (/** @type {32 | 64} */ bits)=>Object.fromEntries(
    Object.entries(COMPILED).map(([name, fn])=>{
        const record = /** @type {any} */ (fn.at(bits));
        return [name, { ...record, code: compiledAt(record, 0, 0,
            record.tables ? { USER_WORDS: DATA } : {}) }];
    }));
sources.USER_WORDS[0] = DATA;
const { same, sameAt64 } = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined,
    /** @type {any} */ (placedOf(64)));
/** The i386 alone, for a block laid out as only one width has it. */
const { same: only32 } = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined, {});
const HANDED = { host: ()=>0x0badf00d };

test('the places the guest code reads are the block\'s', async()=>{
    const text = await readFile(new URL('./inguest.js', import.meta.url), 'utf8');
    const literal = (/** @type {string} */ name)=>Number(
        new RegExp(`^const ${name} = (0x[0-9a-f]+|\\d+);`, 'm').exec(text)?.[1]);
    assert.equal(literal('CURSOR'), USER_WORD.CURSOR);
    assert.equal(literal('SHOW_COUNT'), USER_WORD.SHOW_COUNT);
    assert.equal(literal('UNKNOWN'), CURSOR_UNKNOWN);
    assert.equal(literal('FOREGROUND'), USER_WORD.FOREGROUND);
    for (const name of /** @type {const} */ (['FOCUS', 'TURN', 'FOCUSED', 'ACTIVE', 'PLACES']))
    {
        assert.equal(literal(name), USER_WORD[name], name);
    }
    const place = PLACE.at(4);
    for (const name of /** @type {const} */ (['LEFT', 'TOP', 'RIGHT', 'BOTTOM', 'CLIENT_X',
        'CLIENT_Y', 'CLIENT_WIDTH', 'CLIENT_HEIGHT']))
    {
        assert.equal(literal(name), place[name], name);
    }
    assert.equal(literal('PLACE_SIZE'), place.SIZE);
    assert.equal(literal('PLACE_COUNT'), PLACE_COUNT);
});

test('a position past 16 bits, or one the word\'s own mark would be, is the host\'s to say', ()=>{
    for (const [x, y] of [[0x8000, 0], [0, -0x8001], [-0x8000, -0x8000], [-0x8000, 5]])
    {
        assert.equal(cursorWord(x, y), CURSOR_UNKNOWN, `${x},${y}`);
    }
    for (const [x, y] of [[0, 0], [-1, -1], [0x7fff, -0x7fff], [-0x7fff, 0x7fff]])
    {
        assert.notEqual(cursorWord(x, y), CURSOR_UNKNOWN, `${x},${y}`);
    }
});

test('the words in the guest are answered and written as in their JavaScript', ()=>{
    const next = random(5);
    const words = [CURSOR_UNKNOWN, 0, 0xffffffff, cursorWord(-0x7fff, 0x7fff)];
    const counts = [0, -1, 1, -2, 0x7fffffff, -0x80000000];
    for (let round = 0; round < 150; round++)
    {
        const bytes = new Uint8Array(0x30).fill(0x5a);
        const view = new DataView(bytes.buffer);
        view.setUint32(USER_WORD.CURSOR, words[next() % 8] ?? next(), true);
        view.setInt32(USER_WORD.SHOW_COUNT, counts[next() % 8] ?? next() | 0, true);
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, bytes]]);
        const hwnd = next() % 3 === 0 ? 0 : next();
        view.setUint32(USER_WORD.FOREGROUND, hwnd, true);
        const asked = same('GetForegroundWindow', { stack: [], memory }, HANDED);
        assert.equal(asked.eax, hwnd || HANDED.host());
        same('ShowCursor', { stack: [[0, 1, 0xffffffff, next()][next() % 4]], memory }, HANDED);
    }
});

test('PeekMessage in the guest answers by the calling thread\'s word, or hands over', ()=>{
    const next = random(9);
    for (let round = 0; round < 120; round++)
    {
        const teb = DATA + 0x1000 * (1 + next() % 2);
        const block = new Uint8Array(0x840).fill(0x5a);
        const view = new DataView(block.buffer);
        const resting = next() % 3;
        const tsc = next() * 2 ** 20 + next() % 2 ** 20;
        const by = [-3, -1, 0, 1, 2, 0x10000][next() % 6];
        for (const at of [TEB.WIN32_CLIENT_INFO, TEB64.WIN32_CLIENT_INFO])
        {
            view.setUint32(at, resting, true);
            view.setUint32(at + 4, (Math.floor(tsc / 2 ** 20) + by) >>> 0, true);
        }
        const some = ()=>(next() % 4 === 0 ? next() : 0);
        const stack = [POINT, some(), some(), some(), next() % 2];
        const { handedOver } = same('PeekMessage', { stack, teb, tsc,
            memory: /** @type {[number, Uint8Array][]} */ ([[teb, block]]) }, HANDED);
        assert.equal(handedOver, resting === QUEUE_WORD.ASK || stack[1] !== 0
            || resting === QUEUE_WORD.UNTIL && by <= 0);
    }
});

test('GetCursorPos writes in the guest inside the calling thread\'s stack alone', ()=>{
    const next = random(13);
    const [teb, limit, top] = [DATA + 0x1000, DATA + 0x2000, DATA + 0x2100];
    let written = 0;
    for (let round = 0; round < 200; round++)
    {
        const words = new Uint8Array(USER_WORD.SIZE);
        new DataView(words.buffer).setUint32(USER_WORD.CURSOR,
            next() % 6 === 0 ? CURSOR_UNKNOWN : next(), true);
        const block = new Uint8Array(0x40);
        const view = new DataView(block.buffer);
        // Laid for the width that runs: the other's fields overlap it.
        for (const bits of [32, 64])
        {
            const wide = bits === 64;
            const put = (/** @type {number} */ at, /** @type {number} */ value)=>(wide
                ? view.setBigUint64(at, BigInt(value), true) : view.setUint32(at, value, true));
            put(wide ? TEB64.STACK_BASE : TEB.STACK_BASE, top);
            put(wide ? TEB64.STACK_LIMIT : TEB.STACK_LIMIT, limit);
            const point = [limit, limit - 1, limit - 4, limit - 8, top - 8, top - 7, top - 4, top,
                0, 0x10, 0xfffffffc, limit + next() % 0x100][next() % 12];
            const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, words], [teb, block]]);
            const input = { stack: [point], memory, teb };
            const { handedOver } = wide ? sameAt64('GetCursorPos', input, HANDED)
                : only32('GetCursorPos', input, HANDED);
            const inside = point >= limit && point + 8 <= top;
            const known = new DataView(words.buffer).getUint32(0, true) !== CURSOR_UNKNOWN;
            assert.equal(handedOver, !(inside && known), `${bits}: 0x${point.toString(16)}`);
            written += handedOver ? 0 : 1;
        }
    }
    assert.ok(written > 50);
});

test('a window is answered from its place, whole, into the stack alone, and in no turn', ()=>{
    const next = random(17);
    const [teb, limit, top] = [DATA + 0x1000, DATA + 0x2000, DATA + 0x2100];
    const THREAD = 0x2c;
    /** How often each answered by itself. @type {Record<string, number>} */
    const answered = {};
    for (let round = 0; round < 600; round++)
    {
        const words = new Uint8Array(USER_WORD.SIZE);
        const view = new DataView(words.buffer);
        for (let at = 0; at < words.length; at += 4)
        {
            view.setUint32(at, next(), true);
        }
        const some = ()=>[0, 0x10010, 0x10012, 0x10014][next() % 4];
        const window = some();
        view.setUint32(USER_WORD.TURN, next() % 5 === 0 ? 7 : 6, true);
        for (const at of [USER_WORD.FOCUS, USER_WORD.FOCUSED, USER_WORD.ACTIVE,
            ...Array.from({ length: PLACE_COUNT }, (_, one)=>
                USER_WORD.PLACES + one * PLACE.at(4).SIZE)])
        {
            view.setUint32(at, some(), true);
        }
        for (const at of [USER_WORD.FOCUSED + 4, USER_WORD.ACTIVE + 4])
        {
            view.setUint32(at, next() % 4 === 0 ? 1 : THREAD, true);
        }
        const out = next() % 4 === 0
            ? [limit - 4, top - 4, 0, top, 0xfffffff8][next() % 5] : limit + 0x20;
        for (const wide of [false, true])
        {
            const block = new Uint8Array(0x80);
            const its = new DataView(block.buffer);
            const layout = wide ? TEB64 : TEB;
            for (const [at, value] of [[layout.STACK_BASE, top], [layout.STACK_LIMIT, limit],
                [layout.THREAD_ID, THREAD]])
            {
                its.setUint32(at, value, true);
            }
            const stack = new Uint8Array(0x100).map(()=>next());
            const memory = /** @type {[number, Uint8Array][]} */ (
                [[DATA, words], [teb, block], [limit, stack]]);
            for (const name of ['GetWindowRect', 'GetClientRect', 'ClientToScreen',
                'ScreenToClient', 'GetFocus', 'GetActiveWindow'])
            {
                const input = { stack: name.endsWith('us') || name.startsWith('GetA') ? []
                    : [window, out], memory, teb };
                const { handedOver } = wide ? sameAt64(name, input, HANDED)
                    : only32(name, input, HANDED);
                answered[name] = (answered[name] ?? 0) + (handedOver ? 0 : 1);
            }
        }
    }
    assert.ok(Object.values(answered).length === 6
        && Object.values(answered).every(count=>count > 40 && count < 900),
    JSON.stringify(answered));
});

test('what the host wrote as the guest read is the host\'s to answer, in every call', ()=>{
    const THREAD = 7;
    const [teb, point] = [0x1000, 0x2000];
    for (const name of /** @type {const} */ (['GetWindowRect', 'GetClientRect', 'ClientToScreen',
        'ScreenToClient', 'GetFocus', 'GetActiveWindow']))
    {
        // The turn moves on at each look at it in turn; at none, it is answered.
        for (const moves of [0, 1, 2])
        {
            /** @type {Map<number, number>} */
            const memory = new Map([[DATA + USER_WORD.TURN, 6], [DATA + USER_WORD.FOCUS, 5],
                [DATA + USER_WORD.FOCUSED, 5], [DATA + USER_WORD.FOCUSED + 4, THREAD],
                [DATA + USER_WORD.ACTIVE, 5], [DATA + USER_WORD.ACTIVE + 4, THREAD],
                [DATA + USER_WORD.PLACES, 5], [teb + TEB.STACK_BASE, 0x3000],
                [teb + TEB.STACK_LIMIT, 0x1800], [teb + TEB.THREAD_ID, THREAD]]);
            const u32 = (/** @type {number} */ at)=>memory.get(at) ?? 0;
            let looks = 0;
            let wrote = 0;
            const guest = { u32, ptr: u32, teb: ()=>teb, pointerBytes: 4, host: HANDED.host,
                setU32: ()=>{ wrote++; },
                compareExchange: (/** @type {number} */ at)=>{
                    looks++;
                    looks === moves && memory.set(at, u32(at) + 2);
                    return u32(at);
                } };
            const answer = name.startsWith('GetF') || name.startsWith('GetA')
                ? /** @type {any} */ (sources[name])(guest)
                : /** @type {any} */ (sources[name])(guest, 5, point);
            assert.equal(answer === HANDED.host(), moves > 0, `${name}, moved at look ${moves}`);
            assert.equal(moves > 0 && wrote > 0, false, `${name}: nothing written`);
        }
    }
});
