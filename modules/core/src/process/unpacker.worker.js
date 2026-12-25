/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The thread a bundle's blocks are checked and unpacked on (`unpacker.js`): each from where its
 * packed bytes lie in the run's memory straight into its room there, which a stored one lies in
 * already. It is told once where the words blocks are handed over by lie, and holds nothing of
 * the run between two blocks.
 */

import '../system/last-words.js';
import { bufferReaching } from '@bottlify/cellar';
import { crc32 } from '../system/hash.js';
import { inflateRaw } from '../system/recode.js';
import { decompressZstd } from '../zstd.js';
import { Codec } from '../layers/filesystem/internal/bundle/codec.js';
import { DAMAGED, NOT_MADE, SLOTS, openDesk } from './unpacker-desk.js';

/** @param {any} memory @param {import('./unpacker-desk.js').Job} job */
async function unpack(memory, { codec, from, packed, to, length, crc }){
    const end = Math.max(from + packed, to + length);
    const buffer = memory instanceof WebAssembly.Memory ? bufferReaching(memory, end) : memory;
    const bytes = new Uint8Array(buffer, from, packed);
    if (crc !== null && crc32(bytes) !== crc)
    {
        return DAMAGED;
    }
    if (codec === Codec.STORED)
    {
        return packed;
    }
    const room = new Uint8Array(buffer, to, length);
    const made = codec === Codec.ZSTD ? decompressZstd(bytes, length, room)
        : await inflateRaw(bytes, room);
    return made.length;
}

/** @param {{ memory: any, at: number }} place */
async function work({ memory, at }){
    const desk = openDesk(memory, at);
    desk.come();
    while (true)
    {
        const seen = desk.asked();
        let idle = true;
        for (let slot = 0; slot < SLOTS; slot++)
        {
            const job = desk.given(slot);
            if (job !== null)
            {
                idle = false;
                // One that cannot be unpacked here is the engine's to try, and to say why.
                desk.done(slot, await unpack(memory, job).catch(()=>NOT_MADE));
            }
        }
        if (idle)
        {
            await desk.ask(seen);
        }
    }
}

if (typeof /** @type {any} */ (globalThis).postMessage === 'function')
{
    globalThis.addEventListener('message', (/** @type {any} */ event)=>void work(event.data));
}
else
{
    const { parentPort } = await import('node:worker_threads');
    parentPort?.on('message', work);
}
