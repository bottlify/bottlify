/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the page sends the engine, through a ring rather than the event loop:
 * the inbound channel, read between turns with `concurrency` above 1 and as
 * its bell moves the signal word otherwise.
 *
 * A message posted to a worker is delivered only when the worker returns to
 * its event loop, so a thread running a program has had to give itself away
 * every few milliseconds just to find out whether the page said anything,
 * and an idle one has had to look again on a timer. Written here, input and
 * requests are read between two guest turns where they are, and an idle
 * engine sleeps on the ring's doorbell until the page writes or its own next
 * deadline comes.
 *
 * Input and visibility go this way, the stream that arrives while a program
 * runs. Requests are still posted: one sent when no program runs -- a report
 * after it exited -- has no turn boundary to be read at, and a post wakes the
 * engine where a record would not. The engine reads the ring before each
 * posted message, so the two channels keep the page's order.
 *
 * A record is the message in a binary form of its own (`encodeInbound`), not
 * JSON: an input event was a string made, encoded and parsed back per event.
 * One longer than a record - a paste of a long text - is posted, in order.
 */

import { RingClosed, openRing } from '@bottlify/cellar';

/** The inbound ring's size: input arrives in bursts of a few tens of bytes a message. */
export const INBOUND_BYTES = 1 << 20;

/** An input event's kinds, by their number in a record. */
const KINDS = Object.freeze(['key', 'text', 'type', 'paste', 'pointerMove', 'pointerButton',
    'wheel', 'focus', 'padAxis', 'padButton']);
/**
 * An input event's fields, by their bit in a record's mask, each with how it
 * is written: a number as a float64, a string as its length and UTF-16 units,
 * a boolean as its bit in the second mask.
 */
const FIELDS = Object.freeze(/** @type {[string, 'number' | 'string' | 'boolean'][]} */ ([
    ['code', 'string'], ['vk', 'number'], ['scan', 'number'], ['extended', 'boolean'],
    ['scanGiven', 'number'], ['injected', 'boolean'], ['down', 'boolean'], ['text', 'string'],
    ['x', 'number'], ['y', 'number'], ['dx', 'number'], ['dy', 'number'],
    ['button', 'string'], ['delta', 'number'], ['gained', 'boolean'], ['axis', 'number'],
    ['value', 'number'], ['index', 'number'],
]));
/** Each field's bit, by its name. */
const BIT = new Map(FIELDS.map(([name], bit)=>[name, bit]));
/** A record's first byte: what it is. */
const INPUT = 1;
const VISIBILITY = 2;
/** The head: what it is, its kind, the mask of fields there, the mask of booleans true. */
const HEAD = 12;

/**
 * Where a message is encoded, kept between messages and grown as one needs:
 * the ring copies a record in, and one that waits is copied out of it.
 */
let scratch = new Uint8Array(256);
let scratchView = new DataView(scratch.buffer);

/** @param {number} length */
const room = length=>{
    if (scratch.length < length)
    {
        scratch = new Uint8Array(Math.max(length, scratch.length * 2));
        scratchView = new DataView(scratch.buffer);
    }
};

/**
 * An input or visibility message as a record's bytes: a view of the scratch
 * memory, good until the next message is encoded. A field the record has no
 * room for, or of a type it does not write, is refused, not dropped.
 *
 * @param {import('./messages.js').InputMessage | import('./messages.js').VisibilityMessage} message
 * @returns {Uint8Array}
 */
export function encodeInbound(message){
    if (message.type === 'visibility')
    {
        room(2);
        scratch[0] = VISIBILITY;
        scratch[1] = message.hidden ? 1 : 0;
        return scratch.subarray(0, 2);
    }
    const event = /** @type {Record<string, unknown>} */ (message.event);
    const kind = KINDS.indexOf(/** @type {string} */ (event.kind));
    if (kind < 0)
    {
        throw new TypeError(`an input event of kind ${String(event.kind)}, which the inbound`
            + ' ring has no number for');
    }
    let length = HEAD;
    for (const name in event)
    {
        const value = event[name];
        if (name === 'kind' || value === undefined)
        {
            continue;
        }
        const bit = BIT.get(name);
        const field = bit === undefined ? undefined : FIELDS[bit];
        if (!field || typeof value !== field[1])
        {
            throw new TypeError(`an input event's ${name} (${typeof value}), which the inbound`
                + ' ring does not carry');
        }
        length += field[1] === 'number' ? 8 : field[1] === 'string'
            ? 4 + 2 * /** @type {string} */ (value).length : 0;
    }
    room(length);
    let present = 0;
    let truth = 0;
    let at = HEAD;
    for (let bit = 0; bit < FIELDS.length; bit++)
    {
        const [name, type] = FIELDS[bit];
        const value = event[name];
        if (value === undefined)
        {
            continue;
        }
        present |= 1 << bit;
        if (type === 'boolean')
        {
            truth |= value ? 1 << bit : 0;
        }
        else if (type === 'number')
        {
            scratchView.setFloat64(at, /** @type {number} */ (value), true);
            at += 8;
        }
        else
        {
            const text = /** @type {string} */ (value);
            scratchView.setUint32(at, text.length, true);
            at += 4;
            for (let unit = 0; unit < text.length; unit++, at += 2)
            {
                scratchView.setUint16(at, text.charCodeAt(unit), true);
            }
        }
    }
    scratch[0] = INPUT;
    scratch[1] = kind;
    scratchView.setUint32(4, present, true);
    scratchView.setUint32(8, truth, true);
    return scratch.subarray(0, at);
}

/** The view records are read through. @type {DataView | null} */
let readView = null;

/**
 * The message a record holds, read where it lies (a view of shared memory;
 * no decoder reads one in a browser).
 *
 * @param {Uint8Array} bytes
 * @returns {import('./messages.js').InputMessage | import('./messages.js').VisibilityMessage}
 */
export function decodeInbound(bytes){
    if (bytes[0] === VISIBILITY)
    {
        return { type: 'visibility', hidden: bytes[1] === 1 };
    }
    if (bytes[0] !== INPUT || bytes.length < HEAD || bytes[1] >= KINDS.length)
    {
        throw new Error(`an inbound record that is no message (${bytes[0]},`
            + ` ${bytes.length} bytes)`);
    }
    // One view of the ring's memory, made the first time it is read.
    if (readView?.buffer !== bytes.buffer)
    {
        readView = new DataView(bytes.buffer);
    }
    const view = readView;
    const base = bytes.byteOffset;
    const present = view.getUint32(base + 4, true);
    const truth = view.getUint32(base + 8, true);
    /** @type {Record<string, unknown>} */
    const event = { kind: KINDS[bytes[1]] };
    let at = base + HEAD;
    for (let bit = 0; bit < FIELDS.length; bit++)
    {
        if ((present & (1 << bit)) === 0)
        {
            continue;
        }
        const [name, type] = FIELDS[bit];
        if (type === 'boolean')
        {
            event[name] = (truth & (1 << bit)) !== 0;
        }
        else if (type === 'number')
        {
            event[name] = view.getFloat64(at, true);
            at += 8;
        }
        else
        {
            const units = view.getUint32(at, true);
            at += 4;
            let text = '';
            for (let unit = 0; unit < units; unit++, at += 2)
            {
                text += String.fromCharCode(view.getUint16(at, true));
            }
            event[name] = text;
        }
    }
    return { type: 'input',
        event: /** @type {import('../layers/input/router.js').HostInputEvent} */ (event) };
}

/**
 * The page's side: input and visibility through the ring, everything else
 * posted -- in one order.
 *
 * A message the ring refuses waits, and so does anything posted after it,
 * until room appears: a post that overtook a queued record would reach the
 * engine before what the page sent first. The wait is the ring's own on the
 * event loop (`writeWaitingAsync`), woken when the engine reads.
 *
 * @param {import('@bottlify/cellar').RingMemory} memory
 */
export function createInboundWriter(memory){
    const ring = openRing(memory);
    /** @type {(Uint8Array | (() => void))[]} */
    const queued = [];
    let waiting = false;
    const flush = ()=>{
        try
        {
            write();
        }
        catch (e){
            // The engine closed the ring: what it would have read goes nowhere.
            if (!(e instanceof RingClosed))
            {
                throw e;
            }
            queued.length = 0;
        }
    };
    /** @param {Uint8Array} bytes @returns {boolean} whether it went */
    const writeNow = bytes=>{
        try
        {
            return ring.write(bytes);
        }
        catch (e){
            // The engine closed the ring: what it would have read goes nowhere.
            if (!(e instanceof RingClosed))
            {
                throw e;
            }
            return true;
        }
    };
    const write = ()=>{
        while (queued.length > 0 && !waiting)
        {
            const next = queued[0];
            if (typeof next === 'function')
            {
                next();
            }
            else if (!ring.write(next))
            {
                waiting = true;
                ring.writeWaitingAsync(next).then(written=>{
                    waiting = false;
                    if (written)
                    {
                        queued.shift();
                    }
                    flush();
                }, ()=>{
                    // The engine closed the ring: what it would have read goes nowhere.
                    queued.length = 0;
                });
                return;
            }
            queued.shift();
        }
    };
    return {
        /**
         * @param {any} message
         * @param {() => void} post  how the message goes when it does not go through the ring
         */
        send(message, post){
            const bytes = message.type === 'input' || message.type === 'visibility'
                ? encodeInbound(message) : null;
            if (!bytes || bytes.length > ring.maxRecord)
            {
                queued.push(post);
            }
            else if (queued.length > 0 || waiting || !writeNow(bytes))
            {
                // The scratch it was encoded in is the next message's.
                queued.push(bytes.slice());
            }
            flush();
        },
        /** Messages still waiting for room. */
        waiting: ()=>queued.length,
    };
}

/**
 * The engine's side: every message in the ring, handed on in order.
 *
 * @param {import('@bottlify/cellar').RingMemory} memory
 * @param {(message: any) => void} receive
 */
export function createInboundReader(memory, receive){
    const ring = openRing(memory);
    return {
        bell: ring.bell,
        /** Ends the ring: the page's writes after it go nowhere, and its reader is rung. */
        close: ()=>ring.close(),
        /** Whether either side ended the ring. */
        closed: ()=>ring.closed(),
        /** @returns {number} how many messages there were */
        drain: ()=>ring.drain(bytes=>receive(decodeInbound(bytes))),
    };
}
