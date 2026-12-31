/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The thread a bundle's blocks are checked and unpacked on (`unpacker.js`): each from where its
 * packed bytes lie in the run's memory straight into its room there, which a stored one lies in
 * already. It brings the ranges of a server's bundle too, into the same rooms, so that what the
 * platform makes for a network's bytes is made here. It is told once where the words it and the
 * engine tell each other by lie, and holds nothing of the run between two blocks.
 */

import '../system/last-words.js';
import { bufferReaching } from '@bottlify/cellar';
import { rangeFetcher } from '../bundle-fetch.js';
import { crc32 } from '../system/hash.js';
import { inflaterOf } from '../system/inflate.js';
import { inflateRaw } from '../system/recode.js';
import { decompressZstd } from '../zstd.js';
import { Codec } from '../layers/filesystem/internal/bundle/codec.js';
import { DAMAGED, DESK_BYTES, NOT_MADE, SLOTS, openDesk } from './unpacker-desk.js';

/** @param {any} memory @param {number} at @param {number} length */
const bytesIn = (memory, at, length)=>new Uint8Array(memory instanceof WebAssembly.Memory
    ? bufferReaching(memory, at + length) : memory, at, length);

/** What inflates in the run's memory, once a block asks for it.
 * @type {ReturnType<typeof inflaterOf> | null} */
let inflate = null;

/** @param {any} memory @param {number} room  what is unpacked by, of `ROOM_BYTES`
 * @param {import('./unpacker-desk.js').Job} job */
async function unpack(memory, room, { codec, from, packed, to, length, crc }){
    const bytes = bytesIn(memory, from, packed);
    if (crc !== null && crc32(bytes) !== crc)
    {
        return DAMAGED;
    }
    if (codec === Codec.STORED)
    {
        return packed;
    }
    if (codec !== Codec.ZSTD && memory instanceof WebAssembly.Memory)
    {
        // Not made is what a stream that is none comes to: the engine's to say why.
        inflate ??= inflaterOf(memory);
        return inflate(from, packed, to, length, room);
    }
    const into = bytesIn(memory, to, length);
    const made = codec === Codec.ZSTD ? decompressZstd(bytes, length, into)
        : await inflateRaw(bytes, into);
    return made.length;
}

/** A line whose bytes come fills no place for long: the engine hears of them so often, ms. */
const TOLD_EVERY_MS = 1000;

/** The run's memory and the desk in it, once told. @type {{ memory: any, desk: any }} */
let here;
/** What can be said to a request under way. @type {Map<number, { stop: () => void,
 *     hear: () => void }>} */
const requests = new Map();

/**
 * One range brought into its places, all there is to say of it told by its line's words.
 *
 * @param {import('./unpacker.js').Asked} asked
 */
async function bring({ line, url, offset, places }){
    const { memory, desk } = here;
    const stopped = new AbortController();
    let hear = ()=>{};
    let toldAt = 0;
    const tell = ()=>{
        toldAt = performance.now();
        desk.tell();
    };
    requests.set(line, { stop: ()=>stopped.abort(), hear(){
        // What came is told now, and what this lets go of as it comes.
        tell();
        toldAt = -Infinity;
        hear();
    } });
    let why = null;
    try
    {
        await rangeFetcher(url)(offset, places.map(place=>(typeof place === 'number' ? place
            : bytesIn(memory, place[0], place[1]))), {
            signal: stopped.signal,
            version: version=>desk.answer(line, version),
            asks: how=>{
                hear = how;
            },
            filled: place=>{
                desk.fill(line, place + 1);
                tell();
            },
            arrived: (bytes = 0)=>{
                desk.came(line, bytes);
                if (performance.now() - toldAt >= TOLD_EVERY_MS)
                {
                    tell();
                }
            },
        });
    }
    catch (e){
        why = /** @type {any} */ (e)?.message ?? String(e);
    }
    requests.delete(line);
    desk.over(line, why);
}

/** @param {{ memory: any, at: number }} place */
async function work({ memory, at }){
    const desk = openDesk(memory, at);
    here = { memory, desk };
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
                desk.done(slot, await unpack(memory, at + DESK_BYTES, job).catch(()=>NOT_MADE));
            }
        }
        if (idle)
        {
            await desk.ask(seen);
        }
    }
}

/** @param {any} message */
const told = message=>{
    if (message.memory)
    {
        work(message);
    }
    else if (message.url)
    {
        bring(message);
    }
    else
    {
        requests.get(message.line)?.[/** @type {'stop' | 'hear'} */ (message.say)]();
    }
};

if (typeof /** @type {any} */ (globalThis).postMessage === 'function')
{
    globalThis.addEventListener('message', (/** @type {any} */ event)=>told(event.data));
}
else
{
    const { parentPort } = await import('node:worker_threads');
    parentPort?.on('message', told);
}
