#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which locks of a capture (`game.mjs --graphics-capture FILE`) the graphics worker was lent
 * without their first bytes: a lock that begins inside a word, right where the buffer's last
 * one ended, whose unlock lent from the next word on. The worker had left those bytes out of
 * the last lock too, so the draws that read them read older ones.
 *
 *     node tools/read/lock-lends.mjs FILE [--json]
 *
 * It counts in a capture made without the program's memory as well: a call names what it was
 * lent by address.
 */

import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { CAPTURE, captureRecords, capturedBatches }
    from '../../modules/core/src/layers/graphics/remote/capture.js';
import { createReader, eachLend } from '../../modules/core/src/layers/graphics/remote/wire.js';
import { isMain } from '../lib/common.mjs';

/** @param {number} bytes */
const toWord = bytes=>Math.ceil(bytes / 4) * 4;

export function createLockLends(){
    const counts = { locks: 0, insideAWord: 0, behindTheLast: 0, short: 0, shortBytes: 0,
        buffers: 0 };
    /** @type {Map<string, { held: { from: number, to: number }[], ended: number, short: boolean }>} */
    const buffers = new Map();
    return {
        /**
         * @param {number} root @param {import(
         *     '../../modules/core/src/layers/graphics/remote/wire.js').ReadCall} call
         */
        call(root, call){
            if (call.m !== 'Lock' && call.m !== 'Unlock')
            {
                return;
            }
            const key = `${root}:${call.t}`;
            const buffer = buffers.get(key) ?? { held: [], ended: -1, short: false };
            buffers.set(key, buffer);
            if (call.m === 'Lock')
            {
                const [from, size] = call.a ?? [];
                buffer.held.push({ from, to: size > 0 ? from + size : -1 });
                return;
            }
            const { held } = buffer;
            const { from, to } = held[0] ?? { from: 0, to: -1 };
            const alone = held.length === 1 && to >= 0;
            held.length = 0;
            const behind = buffer.ended === from;
            buffer.ended = alone ? to : -1;
            if (!alone)
            {
                // One of the whole buffer, or several at once: where it ends is not said.
                return;
            }
            counts.locks++;
            if (from % 4 === 0)
            {
                return;
            }
            counts.insideAWord++;
            if (!behind)
            {
                return;
            }
            counts.behindTheLast++;
            let first = Infinity;
            let end = 0;
            eachLend(call, (_, address, length)=>{
                first = Math.min(first, address);
                end = Math.max(end, address + length);
            });
            // What is lent ends with the lock's last word, which says where the buffer lies.
            const lentFrom = first - (end - toWord(to));
            const next = toWord(from);
            if (lentFrom === next || (first === Infinity && to <= next))
            {
                counts.short++;
                counts.shortBytes += Math.min(next, to) - from;
                counts.buffers += buffer.short ? 0 : 1;
                buffer.short = true;
            }
        },
        counts: ()=>({ ...counts }),
    };
}

/** @param {ReturnType<ReturnType<typeof createLockLends>['counts']>} counts @param {number} presents */
export const lockLines = (counts, presents)=>[
    `${counts.locks} locks of a part of a buffer in ${presents} presents;`
        + ` ${counts.insideAWord} begin inside a word, ${counts.behindTheLast} of them right`
        + ' behind the buffer\'s last',
    `lent without their first bytes: ${counts.short} (${counts.shortBytes} bytes),`
        + ` in ${counts.buffers} buffers`];

/** @param {string} file */
export async function readLockLends(file){
    const lends = createLockLends();
    /** @type {Map<number, ReturnType<typeof createReader>>} */
    const readers = new Map();
    let presents = 0;
    const records = capturedBatches(captureRecords(createReadStream(file)
        .pipe(createGunzip({ chunkSize: 1 << 20 }))));
    for await (const record of records)
    {
        if (record.kind === CAPTURE.ROOT)
        {
            readers.set(record.root, createReader({ ref: number=>number, service: ()=>null }));
        }
        else if (record.kind === CAPTURE.CALLS)
        {
            presents += record.presents ?? 0;
            const reader = readers.get(record.root);
            if (!reader)
            {
                throw new Error(`a batch of root ${record.root}, which the capture never made`);
            }
            reader.read(/** @type {ArrayBuffer} */ (record.buffer), call=>lends.call(record.root, call));
        }
    }
    return { presents, ...lends.counts() };
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    const file = args.find(arg=>!arg.startsWith('--'));
    if (!file)
    {
        console.error('usage: node tools/read/lock-lends.mjs FILE [--json]');
        process.exit(2);
    }
    const { presents, ...counts } = await readLockLends(file);
    if (counts.locks === 0)
    {
        console.error(`${file}: not measured, no lock of a part of a buffer in the capture`);
        process.exit(1);
    }
    console.log(args.includes('--json') ? JSON.stringify({ presents, ...counts })
        : lockLines(counts, presents).join('\n'));
}
