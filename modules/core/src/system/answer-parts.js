/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An answer of no fixed bound - a report, a process's tables - across a link in parts. As one
 * record it needs a range of the run's memory as long as itself, and is refused where there is
 * none: just where a report is wanted. Here it is encoded once on the side that answers, and the
 * side that asked takes it a part at a time, each within what any link gathers in its own place.
 *
 * cold: for what a person or a tool asks, and once as a process ends.
 */

import { decodeValue, encodeValue } from '@bottlify/cellar/advanced';

/** A part, half the least a link of the engine's gathers (an executor's, 64 KiB). */
export const PART_BYTES = 32 * 1024;
/** An answer whose asker has not come back for so long is let go: it went without a word. */
export const QUIET_MS = 30_000;

/** @typedef {{ held: number, length: number, bytes: Uint8Array }} FirstPart  `held`: what the
 *     rest is asked for by, zero where there is none */

/** @typedef {Pick<import('@bottlify/cellar').Link, 'call'>
 *     & Partial<Pick<import('@bottlify/cellar').Link, 'tell' | 'closed'>>} Asked */

/** Its answers of one side: `answer` in a handler, `handlers` among the side's as `parts`. */
export function answersInParts(quietMs = QUIET_MS){
    /** Each answer being taken, encoded, and the clock on its asker. No longer than that.
     * @type {Map<number, { bytes: Uint8Array, quiet: any }>} */
    const held = new Map();
    let last = 0;
    /** @param {number} id */
    const drop = id=>{
        clearTimeout(held.get(id)?.quiet);
        held.delete(id);
    };
    /** @param {number} id */
    const waited = id=>{
        const quiet = setTimeout(()=>held.delete(id), quietMs);
        // It keeps no thread of Node's from its end.
        /** @type {any} */ (quiet).unref?.();
        return quiet;
    };
    const side = {
        /** @param {unknown} value @returns {FirstPart} */
        answer(value){
            // In buffers of its own from the start: the encoder's, which it keeps, stays small.
            const bytes = encodeValue(value, 0, null, { from: PART_BYTES,
                take: length=>new Uint8Array(length), give: ()=>{} });
            const first = bytes.subarray(0, PART_BYTES);
            if (bytes.length <= PART_BYTES)
            {
                return { held: 0, length: bytes.length, bytes: first };
            }
            held.set(++last, { bytes, quiet: waited(last) });
            return { held: last, length: bytes.length, bytes: first };
        },
        handlers: {
            /** @param {number} id @param {number} at */
            next(id, at){
                const one = held.get(id);
                if (one === undefined)
                {
                    throw new Error('it is held no more');
                }
                const { bytes } = one;
                const part = bytes.subarray(at, at + PART_BYTES);
                clearTimeout(one.quiet);
                if (at + part.length >= bytes.length)
                {
                    held.delete(id);
                }
                else
                {
                    one.quiet = waited(id);
                }
                return part;
            },
            /** Its asker wants no more of it. */
            drop,
        },
        /** The link is over, and every talk on it. */
        end: ()=>held.forEach((_, id)=>drop(id)),
        /** The bytes held for those that ask now. */
        heldBytes(){
            let sum = 0;
            held.forEach(({ bytes })=>{
                sum += bytes.length;
            });
            return sum;
        },
        /** Every handler of a target answering so: each is asked by `callInParts`.
         * @param {Record<string, (...args: any[]) => any>} target
         * @returns {Record<string, (...args: any[]) => Promise<FirstPart>>} */
        all: target=>Object.fromEntries(Object.entries(target).map(([name, handler])=>
            [name, async(/** @type {any[]} */ ...args)=>side.answer(await handler(...args))])),
    };
    return side;
}

/**
 * The whole of an answer whose first part came. One broken off is an error that says how much of
 * it came, never a part of it.
 *
 * @param {Asked} link @param {FirstPart} first
 * @returns {Promise<any>}
 */
export async function wholeOf(link, { held, length, bytes: first }){
    if (held === 0)
    {
        return decodeValue(first);
    }
    const bytes = new Uint8Array(length);
    bytes.set(first);
    for (let at = first.length; at < length;)
    {
        /** @type {Uint8Array} */
        let part;
        try
        {
            part = await link.call('parts', 'next', [held, at]);
        }
        catch (e){
            link.closed?.() === false && link.tell?.('parts', 'drop', [held]);
            throw new Error(`an answer of ${length} bytes broke off at ${at}: ${
                e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
        bytes.set(part, at);
        at += part.length;
    }
    return decodeValue(bytes);
}

/**
 * A call answered in parts.
 *
 * @param {Asked} link
 * @param {string} target @param {string} method @param {unknown[]} args
 */
export const callInParts = async(link, target, method, args)=>
    wholeOf(link, await link.call(target, method, args));
