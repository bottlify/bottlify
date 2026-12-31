/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The link between the page and the engine's thread, a Cellar link placed in
 * the run or a dedicated control buffer during `createApp`'s `onRunMemory`,
 * its page end handed over once (`page-link`). What the engine tells the page
 * (`page.event`) and every request, input and visibility change of the page's
 * but `start` go on it.
 */

import { liesIn } from '../system/buffer-now.js';
import { LinkClosed, createLinkMemory, linkBytes, openLink } from '@bottlify/cellar';
import { errorText, toldFailure } from '../system/error-text.js';
import { ownBytes } from '../system/events-across.js';
import { linkSide } from '../system/run-link.js';

/** Each way's ring: events are a few hundred bytes, a frame's a few dozen. */
const PAGE_LINK_BYTES = 256 << 10;

/**
 * The link's memory, placed in the run's memory for the run's life.
 *
 * @param {{ memory: WebAssembly.Memory,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 */
export const placePageLink = run=>createLinkMemory({ capacity: PAGE_LINK_BYTES,
    memory: run.memory, at: run.place(linkBytes({ capacity: PAGE_LINK_BYTES }),
        { name: 'page' }) });

/**
 * Two fixed control links, plus the pagehide bell. No guest addresses or growing
 * memory in this mapping. The keeper receives the actual run on a private port.
 * @param {number} extra
 */
export function pageControls(extra){
    const capacity = PAGE_LINK_BYTES;
    const stride = linkBytes({ capacity });
    const memory = new SharedArrayBuffer(2 * stride + extra);
    // cold: once a run.
    return { memory, leaving: 2 * stride,
        page: createLinkMemory({ capacity, memory, at: 0 }),
        keeper: createLinkMemory({ capacity, memory, at: stride }) };
}

/** The event must travel whole by structured clone to keep a native handle live. */
const native = Symbol('native handle');

/** @typedef {import('@bottlify/cellar').LinkEnd['memory']} RunMemory */

/**
 * Keep plain subtrees by reference. Only a container with a changed field needs
 * a replacement, and its earlier fields have already been checked. Events supply
 * the run's memory so the same walk can recognise live ranges and native handles.
 *
 * @param {unknown} value @param {RunMemory | null | undefined} memory
 * @param {number} depth @returns {unknown}
 */
function prepare(value, memory, depth){
    if (value === null || typeof value !== 'object')
    {
        if (typeof value === 'bigint')
        {
            return Number(value);
        }
        return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
    }
    if (depth > 64)
    {
        throw new RangeError('page link value too deeply nested');
    }
    if (ArrayBuffer.isView(value))
    {
        if (memory && typeof SharedArrayBuffer === 'function'
            && value.buffer instanceof SharedArrayBuffer
            && !(value instanceof Uint8Array && liesIn(value, memory)))
        {
            return native;
        }
        if (value instanceof Uint8Array)
        {
            // null denotes a page that must not see the guest's backing store.
            // Cellar refuses views outside its mapping. Snapshot just these bytes.
            return memory === null && typeof SharedArrayBuffer === 'function'
                && value.buffer instanceof SharedArrayBuffer
                ? value.slice() : value;
        }
        if (!(value instanceof DataView))
        {
            return Array.from(/** @type {ArrayLike<number>} */ (/** @type {unknown} */ (value)));
        }
    }
    if (memory && (value instanceof WebAssembly.Memory
        || (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)))
    {
        return native;
    }
    if (value instanceof Map)
    {
        return prepareMap(value, memory, depth);
    }
    if (value instanceof Set)
    {
        return prepareSet(value, memory, depth);
    }
    const record = /** @type {Record<string, unknown>} */ (value);
    const toJSON = record.toJSON;
    if (typeof toJSON === 'function')
    {
        return prepare(toJSON.call(value), memory, depth + 1);
    }
    if (Array.isArray(value))
    {
        return prepareArray(value, memory, depth);
    }
    /** @type {Record<string, unknown> | null} */
    let made = Object.getPrototypeOf(value) === Object.prototype ? null
        : value instanceof Error ? { name: value.name, message: value.message } : {};
    for (const key in record)
    {
        if (!Object.hasOwn(record, key))
        {
            continue;
        }
        const field = record[key];
        const next = prepare(field, memory, depth + 1);
        if (next === native)
        {
            return native;
        }
        if (!made && !Object.is(next, field))
        {
            made = {};
            for (const earlier in record)
            {
                if (earlier === key)
                {
                    break;
                }
                if (Object.hasOwn(record, earlier))
                {
                    keep(made, earlier, record[earlier]);
                }
            }
        }
        if (made)
        {
            keep(made, key, next);
        }
    }
    return made ?? value;
}

/**
 * @param {Map<unknown, unknown>} value @param {RunMemory | null | undefined} memory
 * @param {number} depth @returns {unknown}
 */
function prepareMap(value, memory, depth){
    /** @type {Map<unknown, unknown> | null} */
    let made = null;
    for (const [key, field] of value)
    {
        const k = prepare(key, memory, depth + 1) ?? null;
        if (k === native)
        {
            return native;
        }
        const v = prepare(field, memory, depth + 1) ?? null;
        if (v === native)
        {
            return native;
        }
        if (!made && (!Object.is(key, k) || !Object.is(field, v)))
        {
            made = new Map();
            for (const [earlier, item] of value)
            {
                if (Object.is(earlier, key))
                {
                    break;
                }
                made.set(earlier, item);
            }
        }
        made?.set(k, v);
    }
    return made ?? value;
}

/**
 * @param {Set<unknown>} value @param {RunMemory | null | undefined} memory
 * @param {number} depth @returns {unknown}
 */
function prepareSet(value, memory, depth){
    /** @type {Set<unknown> | null} */
    let made = null;
    for (const item of value)
    {
        const next = prepare(item, memory, depth + 1) ?? null;
        if (next === native)
        {
            return native;
        }
        if (!made && !Object.is(item, next))
        {
            made = new Set();
            for (const earlier of value)
            {
                if (Object.is(earlier, item))
                {
                    break;
                }
                made.add(earlier);
            }
        }
        made?.add(next);
    }
    return made ?? value;
}

/**
 * @param {unknown[]} value @param {RunMemory | null | undefined} memory
 * @param {number} depth @returns {unknown}
 */
function prepareArray(value, memory, depth){
    /** @type {unknown[] | null} */
    let made = null;
    for (let i = 0; i < value.length; i++)
    {
        const field = value[i];
        const next = prepare(field, memory, depth + 1);
        if (next === native)
        {
            return native;
        }
        if (!made && !Object.is(next, field))
        {
            made = [];
            for (let j = 0; j < i; j++)
            {
                made.push(value[j] ?? null);
            }
        }
        made?.push(next ?? null);
    }
    return made ?? value;
}

/** @param {Record<string, unknown>} target @param {string} key @param {unknown} field */
function keep(target, key, field){
    if (field === undefined)
    {
        return;
    }
    if (key === '__proto__')
    {
        Object.defineProperty(target, key, { value: field, enumerable: true, writable: true,
            configurable: true });
    }
    else
    {
        target[key] = field;
    }
}

/** A reply always travels on the link. @param {unknown} value */
export const linkable = value=>prepare(value, undefined, 0);

/**
 * The engine's end: `event` tells the page, never waiting for it; `handlers` answer the
 * page's `engine.request`, `input` and `visibility`. An event the link refuses is lost,
 * counted (`figures`) and said once (`said`); one refused because the link closed is not:
 * its run is over. A long value goes in a place of `run`, its part of the memory (`linkSide`).
 * @param {import('@bottlify/cellar').LinkEnd} end @param {(text: string) => void} [said]
 * @param {Record<string, Record<string, (...args: any[]) => unknown>>} handlers
 * @param {import('../system/run-link.js').PlacingRun | null} [run]
 * @param {boolean} [isolated] Send the bytes of events without sharing live handles.
 */
export function openEngineEnd(end, handlers, said = ()=>{}, run = null, isolated = false){
    const side = linkSide({ handlers, lost: said });
    const link = side.open(openLink(end, side.handlers, { arena: run?.arena,
        onTellFailure: (e, target, method)=>said(toldFailure(e, target, method)) }));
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
        /**
         * False asks the caller to post the original event with its native handles.
         * @param {string} name @param {unknown} payload
         */
        event(name, payload){
            try
            {
                // A view into another mapping must cross as data. The normal
                // native fallback would forward its entire backing store.
                const made = prepare(payload, isolated ? null : end.memory, 0);
                if (made === native)
                {
                    return false;
                }
                link.tell('page', 'event', [name, made]);
            }
            catch (e){
                lost(name, e);
            }
            return true;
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
 * @param {(places: unknown, base: number) => Promise<void>} [journal]
 * @param {(id: number, places: unknown) => Promise<void>} [process]
 *     the tables of a process in a worker of its own, null as it goes
 */
export function openPageEnd(end, event, said = console.error, journal = async()=>{},
    process = async()=>{})
{
    // The page holds no part of the run's memory: it reads what the engine placed, and
    // gives it back through the engine.
    /** @type {(name: string, payload: unknown) => void} */
    const heard = (name, payload)=>event(name, ownBytes(link, payload));
    const side = linkSide({ handlers: { page: { event: heard, journal, process } }, lost: said });
    const link = side.open(openLink(end, side.handlers, { onTellFailure: (e, target, method)=>
        said(toldFailure(e, target, method)) }));
    link.serve().catch(e=>said(`the engine's link stopped: ${errorText(e)}`));
    return link;
}
