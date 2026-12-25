/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A bundle's request that breaks half way: the next one asks for what is left (`retryingFetch`). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rangeFetcher } from '../bundle-fetch.js';
import { retryingFetch } from './bundle-mount.js';

const MIB = 1 << 20;
/** What a pour reads at a time: the most a break loses. */
const PIECE = 32 << 10;

/** @param {number} length */
const bytesOf = length=>new Uint8Array(length).map((_, at)=>at * 7 + (at >> 8));

/**
 * A server of `file` in 8 KB pieces: each answer breaks after what `breaks` says of it (by its
 * number), and has the headers `headers` does. It counts what went over the line.
 *
 * @param {import('node:test').TestContext} t @param {Uint8Array} file
 * @param {{ breaks: (answer: number) => number,
 *     headers?: (answer: number) => Record<string, string>,
 *     spoil?: (answer: number, piece: Uint8Array, at: number) => void }} how
 */
function serverOf(t, file, { breaks, headers = ()=>({ etag: '"one"' }), spoil }){
    const line = { bytes: 0, asked: /** @type {number[]} */ ([]) };
    t.mock.method(globalThis, 'fetch', async(/** @type {any} */ url, /** @type {any} */ init)=>{
        const [first, last] = /(\d+)-(\d+)/.exec(init.headers.Range)?.slice(1).map(Number) ?? [];
        const answer = line.asked.push(first) - 1;
        const upTo = Math.min(last + 1, first + breaks(answer));
        let at = first;
        const body = new ReadableStream({ type: 'bytes', pull(controller){
            if (at === upTo)
            {
                upTo > last ? controller.close() : controller.error(new Error('line broke'));
                controller.byobRequest?.respond(0);
                return;
            }
            const piece = file.slice(at, Math.min(upTo, at + (8 << 10)));
            spoil?.(answer, piece, at);
            line.bytes += piece.length;
            at += piece.length;
            controller.enqueue(piece);
        } });
        return new Response(body, { status: 206, headers: {
            'content-range': `bytes ${first}-${last}/${file.length}`, ...headers(answer) } });
    });
    return line;
}

/** @param {number} [attempts] */
function retried(attempts = 6){
    /** @type {string[]} */
    const said = [];
    return { said, get: retryingFetch({ fetch: rangeFetcher('https://example.invalid/b.btl'),
        retry: { attempts, baseDelayMs: 0 },
        events: { emit: (/** @type {string} */ name, /** @type {any} */ what)=>
            said.push(`${name} ${what.attempt ?? ''}: ${what.reason}`) } }) };
}

test('a line that breaks at every megabyte brings 16 MiB once, and a piece a break', async t=>{
    const file = bytesOf(16 * MIB + 100);
    const line = serverOf(t, file, { breaks: ()=>MIB });
    const { get, said } = retried();
    // Places cut where no break is, one of them passed over.
    const places = [new Uint8Array(3 * MIB + 5), 700_000, new Uint8Array(13 * MIB - 700_005)];
    /** @type {number[]} */
    const filled = [];
    await get(100, places, undefined, { filled: place=>void filled.push(place) });
    assert.deepEqual(places[0], file.subarray(100, 100 + 3 * MIB + 5));
    assert.deepEqual(places[2], file.subarray(100 + 3 * MIB + 700_005));
    assert.deepEqual(filled, [0, 2], 'each view told of once, by its number among all');
    const breaks = said.length;
    assert.ok(breaks >= 15, `${breaks} breaks`);
    assert.ok(line.bytes <= 16 * MIB + breaks * PIECE,
        `${line.bytes} bytes over the line for ${16 * MIB}, ${breaks} breaks`);
    assert.ok(said.every(one=>one.startsWith('bundle-retry 1:')), 'each the first in a row');
});

for (const [name, headers] of /** @type {[string, (answer: number) => Record<string, string>][]} */ ([
    ['has another tag', answer=>({ etag: answer === 0 ? '"one"' : '"two"' })],
    ['has another length', answer=>({ etag: '"one"',
        ...answer > 0 && { 'content-range': 'bytes 0-1/7' } })],
    ['says nothing of its version', ()=>({})],
]))
{
    test(`a file that ${name} is asked for from the range's start`, async t=>{
        const file = bytesOf(MIB);
        const line = serverOf(t, file, { headers,
            breaks: answer=>(answer === 0 ? MIB / 2 : MIB) });
        const into = new Uint8Array(MIB);
        await retried().get(0, [into]);
        assert.deepEqual(into, file);
        assert.equal(line.asked.at(-1), 0);
    });
}

test('a file told apart by its date alone is gone on with', async t=>{
    const file = bytesOf(MIB);
    const line = serverOf(t, file, {
        headers: ()=>({ 'last-modified': 'Fri, 25 Dec 2026 00:00:00 GMT' }),
        breaks: answer=>(answer === 0 ? MIB / 2 : MIB) });
    const into = new Uint8Array(MIB);
    await retried().get(0, [into]);
    assert.deepEqual(into, file);
    assert.ok(line.asked[1] >= MIB / 2 - PIECE, `asked from ${line.asked}`);
});

test('bytes that came damaged are asked for again from the start, not gone on from', async t=>{
    const file = bytesOf(MIB);
    const line = serverOf(t, file, { breaks: ()=>MIB, spoil: (answer, piece, at)=>{
        if (answer === 0 && at === 0)
        {
            piece[9] ^= 1;
        }
    } });
    const places = [new Uint8Array(MIB / 2), new Uint8Array(MIB / 2)];
    await retried().get(0, places, undefined, { filled: place=>{
        if (place === 0 && places[0][9] !== file[9])
        {
            throw new Error('damaged');
        }
    } });
    assert.deepEqual([places[0], places[1]], [file.subarray(0, MIB / 2), file.subarray(MIB / 2)]);
    assert.deepEqual(line.asked, [0, 0]);
});

test('a line that brings next to nothing, or two files by turns, is given up on', async t=>{
    const file = bytesOf(4 * MIB);
    const crawl = serverOf(t, file, { breaks: ()=>PIECE });
    await assert.rejects(retried(3).get(0, [new Uint8Array(4 * MIB)]), /in 3 attempts: line broke/);
    assert.equal(crawl.asked.length, 3);
    t.mock.restoreAll();
    const turns = serverOf(t, file, { breaks: ()=>MIB,
        headers: answer=>({ etag: `"${answer}"` }) });
    await assert.rejects(retried(3).get(0, [new Uint8Array(4 * MIB)]), /did not arrive/);
    assert.ok(turns.asked.length <= 6, `${turns.asked.length} requests`);
});
