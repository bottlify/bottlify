/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The link between the page and the engine's thread, a Cellar link placed in
 * the run's memory as the run's memory is made (`createApp`'s `onRunMemory`),
 * its page end handed over once (`page-link`). What the engine tells the page
 * (`page.event`) and every request, input and visibility change of the page's
 * but `start` go on it.
 */

import { LinkClosed, createLinkMemory, linkBytes, openLink } from '@bottlify/cellar';
import { errorText, toldFailure } from '../system/error-text.js';
import { linkSide } from '../system/run-link.js';

/** Each way's ring: events are a few hundred bytes, a frame's a few dozen. */
const PAGE_LINK_BYTES = 256 << 10;

/**
 * The link's memory, placed in the run's memory for the run's life.
 *
 * @param {{ memory: WebAssembly.Memory, place: (bytes: number) => number }} run
 */
export const placePageLink = run=>createLinkMemory({ capacity: PAGE_LINK_BYTES,
    memory: run.memory, at: run.place(linkBytes({ capacity: PAGE_LINK_BYTES })) });

/**
 * Whether Cellar's codec carries `value` as it is: undefined, null, booleans,
 * numbers, strings, bytes, and arrays and plain objects of them.
 *
 * @param {unknown} value @returns {boolean}
 */
const crossable = value=>{
    if (value === null || typeof value !== 'object')
    {
        return typeof value !== 'function' && typeof value !== 'symbol'
            && typeof value !== 'bigint';
    }
    if (value instanceof Uint8Array)
    {
        return true;
    }
    if (Array.isArray(value))
    {
        return value.every(crossable);
    }
    return Object.getPrototypeOf(value) === Object.prototype
        && Object.values(value).every(crossable);
};

/**
 * Whether `value` holds shared memory (a SharedArrayBuffer, a view of one, a
 * WebAssembly.Memory), which a link would carry as a dead copy: a process's
 * track table, which the page's worklet reads as the process writes it.
 * Cellar gap: the codec carries no shared memory nor a range naming it; such an
 * event is posted, replace with a link value of a range when it exists.
 *
 * @param {unknown} value @param {number} [depth] @returns {boolean}
 */
export const holdsShared = (value, depth = 0)=>{
    if (value === null || typeof value !== 'object' || depth > 16)
    {
        return false;
    }
    if (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)
    {
        return true;
    }
    if (ArrayBuffer.isView(value))
    {
        return typeof SharedArrayBuffer === 'function'
            && value.buffer instanceof SharedArrayBuffer;
    }
    if (typeof WebAssembly === 'object' && value instanceof WebAssembly.Memory)
    {
        return true;
    }
    return Object.values(value).some(field=>holdsShared(field, depth + 1));
};

/**
 * A value as a link carries it: as it is, or, where the codec would refuse it,
 * made plain - a typed array its numbers, an Error its name, message and own
 * fields, another object its own fields (a `toJSON` one's answer), a function
 * or symbol nothing - as a structured clone's refusal fell back to before.
 *
 * @param {unknown} value @param {number} [depth] @returns {unknown}
 */
export const linkable = (value, depth = 0)=>{
    if (crossable(value))
    {
        return value;
    }
    if (typeof value === 'bigint')
    {
        return Number(value);
    }
    if (value === null || typeof value !== 'object' || depth > 16)
    {
        return undefined;
    }
    if (ArrayBuffer.isView(value) && !(value instanceof DataView))
    {
        return Array.from(/** @type {ArrayLike<number>} */ (/** @type {unknown} */ (value)));
    }
    if (value instanceof Map)
    {
        return new Map([...value].map(([key, field])=>[linkable(key, depth + 1) ?? null,
            linkable(field, depth + 1) ?? null]));
    }
    if (value instanceof Set)
    {
        return new Set([...value].map(item=>linkable(item, depth + 1) ?? null));
    }
    if (typeof (/** @type {any} */ (value)).toJSON === 'function')
    {
        return linkable((/** @type {any} */ (value)).toJSON(), depth + 1);
    }
    if (Array.isArray(value))
    {
        return value.map(item=>linkable(item, depth + 1) ?? null);
    }
    /** @type {Record<string, unknown>} */
    const plain = value instanceof Error ? { name: value.name, message: value.message } : {};
    for (const [key, field] of Object.entries(value))
    {
        const made = linkable(field, depth + 1);
        if (made !== undefined)
        {
            plain[key] = made;
        }
    }
    return plain;
};

/**
 * The engine's end: `event` tells the page, never waiting for it; `handlers` answer the
 * page's `engine.request`, `input` and `visibility`. An event the link refuses is lost,
 * counted (`figures`) and said once (`said`); one refused because the link closed is not:
 * its run is over. A long value goes in a place of `run`, this thread's part of the run's
 * memory (`linkSide`).
 * @param {import('@bottlify/cellar').LinkEnd} end @param {(text: string) => void} [said]
 * @param {Record<string, Record<string, (...args: any[]) => unknown>>} handlers
 * @param {import('../system/run-link.js').PlacingRun | null} [run]
 */
export function openEngineEnd(end, handlers, said = ()=>{}, run = null){
    const side = linkSide({ handlers, run, lost: said });
    const link = side.open(openLink(end, side.handlers, { onTellFailure: (e, target, method)=>
        said(toldFailure(e, target, method)) }));
    link.serve().catch(e=>said(`the page's link stopped: ${errorText(e)}`));
    const figures = { eventsLost: 0, lastLost: '' };
    /** @param {string} name @param {unknown} e */
    const lost = (name, e)=>{
        if (e instanceof LinkClosed)
        {
            return;
        }
        figures.eventsLost++;
        figures.lastLost = `${name}: ${e instanceof Error ? e.message : String(e)}`;
        if (figures.eventsLost === 1)
        {
            said(`an event to the page was lost (${figures.lastLost}); the rest are counted`
                + ' in the page-link table');
        }
    };
    return {
        link,
        /** @param {string} name @param {unknown} payload */
        event(name, payload){
            try
            {
                link.tell('page', 'event', [name, linkable(payload)]);
            }
            catch (e){
                lost(name, e);
            }
        },
        figures: ()=>({ ...figures }),
        close: ()=>link.close(),
    };
}

/**
 * The page's end: each event handed to `event`; what fails of it, or of the link, `said`.
 *
 * @param {import('@bottlify/cellar').LinkEnd} end
 * @param {(name: string, payload: unknown) => void} event
 * @param {(text: string) => void} [said]
 */
export function openPageEnd(end, event, said = console.error){
    // The page holds no part of the run's memory: it reads what the engine placed, and
    // gives it back through the engine.
    const side = linkSide({ handlers: { page: { event } }, lost: said });
    const link = side.open(openLink(end, side.handlers, { onTellFailure: (e, target, method)=>
        said(toldFailure(e, target, method)) }));
    link.serve().catch(e=>said(`the engine's link stopped: ${errorText(e)}`));
    return link;
}
