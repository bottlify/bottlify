/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { LinkClosed } from '@bottlify/cellar';
import { decodeValue, encodeInto } from '@bottlify/cellar/advanced';
import { errorText } from './error-text.js';

/**
 * A side of a Cellar link of the run as core opens every one (`linkSide`). A value of a call,
 * a tell or an answer that may run past `PLACED_FROM` - a report, a record of the store -
 * crosses in a place of the run's memory, named by its range, as Cellar refuses at the sender
 * a value past the record the other side gathers. The reader gives the place back, or, with
 * no part of the run's memory (the page), tells the side that laid it to.
 */

/*
 * And a pump, a serve or an idle turn never throws what Cellar met sending a record it gave
 * up, its sender told already: said as a loss, the side goes on, so a pump inside a host call
 * never turns into a fault of the program.
 */

/**
 * The most a value may measure to go through the ring as it is: a quarter of the smallest
 * record any link of the run gathers (64 KiB), and `measured` bounds what the codec writes.
 */
export const PLACED_FROM = 16 << 10;

/** The first place a value is encoded in: most fit, a game's report takes a few doublings. */
const FIRST_PLACE_BYTES = 64 << 10;

/**
 * `value` encoded by the link's codec straight into a place of the run's memory, its length
 * unknown before: encoded again into a place twice as long where it ran past one. Throws
 * where the codec does not carry the value, or the run's memory has no room for it.
 *
 * @param {PlacingRun} run @param {unknown} value
 * @returns {Uint8Array}
 */
function placeValue(run, value){
    for (let bytes = FIRST_PLACE_BYTES; ; bytes *= 2)
    {
        const at = run.place(bytes);
        let written = -1;
        try
        {
            written = encodeInto(value, new Uint8Array(run.memory.buffer, at, bytes), 0, bytes);
        }
        finally
        {
            if (written < 0)
            {
                run.give(at);
            }
        }
        if (written >= 0)
        {
            return new Uint8Array(run.memory.buffer, at, written);
        }
    }
}

/** The key of the object that stands for a placed value on the link. */
const PLACED = 'bottlify placed value';
/** The target a side that holds no part of the run's memory gives a place back through. */
const GIVE_BACK = 'placed';

/**
 * Whether `value` may write more than `limit` bytes in Cellar's codec: an upper bound of
 * its record, from 16 bytes for each item's tag and lengths, three for each unit of a
 * string and its bytes for a typed array of memory of its own (one of shared memory crosses
 * as its range), stopped as soon as it passes.
 *
 * @param {unknown} value @param {number} limit
 */
export function measuresPast(value, limit){
    let left = limit;
    /** @type {unknown[]} */
    const pending = [value];
    while (pending.length > 0)
    {
        const one = pending.pop();
        left -= 16;
        if (typeof one === 'string')
        {
            left -= 3 * one.length;
        }
        else if (ArrayBuffer.isView(one))
        {
            // A view of shared memory crosses as its range, never its bytes.
            left -= one.buffer instanceof SharedArrayBuffer ? 0 : one.byteLength;
        }
        else if (one instanceof ArrayBuffer)
        {
            left -= one.byteLength;
        }
        else if (one instanceof Map)
        {
            for (const [key, item] of one)
            {
                pending.push(key, item);
            }
        }
        else if (one instanceof Set || Array.isArray(one))
        {
            for (const item of one)
            {
                pending.push(item);
            }
        }
        else if (one !== null && typeof one === 'object')
        {
            if (one instanceof Error)
            {
                pending.push(one.name, one.message, one.cause);
            }
            for (const [key, item] of Object.entries(one))
            {
                pending.push(key, item);
            }
        }
        if (left < 0)
        {
            return true;
        }
    }
    return false;
}

/**
 * Whether `e` is what Cellar met sending a record it gave up, its sender told already:
 * the refusal of a record past the other side's place to gather it, or answers that could
 * not be sent. Cellar names neither by a kind of its own, only by its message.
 *
 * @param {unknown} e
 */
const gaveUp = e=>(e instanceof RangeError && e.message.startsWith('link: a record of '))
    || (e instanceof AggregateError && e.message.startsWith('link: answers that could not'));

/** @param {unknown} value @returns {value is Record<string, Uint8Array>} */
const isPlaced = value=>value !== null && typeof value === 'object'
    && Object.prototype.hasOwnProperty.call(value, PLACED);

/**
 * @typedef {{ memory: WebAssembly.Memory, place: (bytes: number) => number,
 *     give: (at: number) => void }} PlacingRun
 * @typedef {Record<string, Record<string, (...args: any[]) => any>>} Handlers
 */

/**
 * One side of a link of the run. `handlers` are read at each call, so one added after the
 * opening answers too; `lost` hears what a pump met that no caller could be told. `run`, the
 * thread's part of the run's memory, may come with the link (`open`): a worker has it once
 * joined, the page never - it places nothing and gives a place back through the other side.
 *
 * @param {{ handlers: Handlers, lost: (detail: string) => void, run?: PlacingRun | null }}
 *     options
 */
export function linkSide({ handlers, lost, run = null }){
    /** @type {import('@bottlify/cellar').Link | null} */
    let raw = null;
    /** @param {number} at */
    const give = at=>{
        if (run !== null)
        {
            run.give(at);
            return;
        }
        try
        {
            raw?.tell(GIVE_BACK, 'give', [at]);
        }
        catch (e){
            if (!(e instanceof LinkClosed))
            {
                lost(`link: a place of the run's memory read here was not given back: ${
                    errorText(e)}`);
            }
        }
    };
    /** A value as it came: read from its place, which goes back. @param {unknown} value */
    const taken = value=>{
        if (!isPlaced(value))
        {
            return value;
        }
        const placed = value[PLACED];
        try
        {
            return decodeValue(placed);
        }
        finally
        {
            give(placed.byteOffset);
        }
    };
    /** A value as it goes: laid in a place where it may be long. @param {unknown} value */
    const sent = value=>(run !== null && measuresPast(value, PLACED_FROM)
        ? { [PLACED]: placeValue(run, value) } : value);
    /** @param {any[]} args */
    const sentArgs = args=>(run !== null && measuresPast(args, PLACED_FROM)
        ? [{ [PLACED]: placeValue(run, args) }] : args);
    /** @param {any[]} args */
    const takenArgs = args=>(args.length === 1 && isPlaced(args[0])
        ? /** @type {any[]} */ (taken(args[0])) : args);

    /** @type {WeakMap<Function, Function>} */
    const methods = new WeakMap();
    /** @param {Function} handler */
    const answering = handler=>{
        let made = methods.get(handler);
        if (made === undefined)
        {
            made = (/** @type {any[]} */ ...args)=>{
                const result = handler(...takenArgs(args));
                return typeof result?.then === 'function' ? result.then(sent) : sent(result);
            };
            methods.set(handler, made);
        }
        return made;
    };
    /** @type {WeakMap<object, object>} */
    const groups = new WeakMap();
    const ownGive = { give: (/** @type {number} */ at)=>run?.give(at) };
    const answered = /** @type {Handlers} */ (new Proxy(handlers, {
        get(target, name){
            if (name === GIVE_BACK && !(GIVE_BACK in target))
            {
                return ownGive;
            }
            const group = /** @type {any} */ (target)[name];
            if (group === null || typeof group !== 'object')
            {
                return group;
            }
            let made = groups.get(group);
            if (made === undefined)
            {
                made = new Proxy(group, { get: (methodsOf, method)=>{
                    const handler = methodsOf[method];
                    return typeof handler === 'function' ? answering(handler) : handler;
                } });
                groups.set(group, /** @type {object} */ (made));
            }
            return made;
        },
    }));

    /**
     * Runs `turn` (a pump, a serve, an idle wait) again past what Cellar met sending a
     * record it gave up (`gaveUp`), said as a loss; anything else is thrown.
     *
     * @template T @param {() => T} turn @returns {T}
     */
    const goingOn = turn=>{
        for (let last = /** @type {unknown} */ (null); ;)
        {
            try
            {
                return turn();
            }
            catch (e){
                if (e === last || !gaveUp(e) || /** @type {any} */ (raw)?.closed())
                {
                    throw e;
                }
                last = e;
                lost(`link: ${errorText(e)}`);
            }
        }
    };
    /** @template T @param {() => Promise<T>} turn @returns {Promise<T>} */
    const goingOnAsync = async turn=>{
        for (let last = /** @type {unknown} */ (null); ;)
        {
            try
            {
                return await turn();
            }
            catch (e){
                if (e === last || !gaveUp(e) || /** @type {any} */ (raw)?.closed())
                {
                    throw e;
                }
                last = e;
                lost(`link: ${errorText(e)}`);
            }
        }
    };

    return {
        /** What the side answers with: hand it to the opening (`openLink`, `attach`, `joined`). */
        handlers: answered,
        /**
         * The side as core uses it, over the link the opening made, with the thread's part
         * of the run's memory where it has one by then.
         *
         * @param {import('@bottlify/cellar').Link} link @param {PlacingRun | null} [placing]
         * @returns {import('@bottlify/cellar').Link}
         */
        open(link, placing = run){
            raw = link;
            run = placing;
            const side = Object.create(link);
            return Object.assign(side, {
                /** @param {string} target @param {string} method @param {any[]} args @param {number} [timeoutMs] */
                ask: (target, method, args, timeoutMs)=>taken(link.ask(target, method,
                    sentArgs(args), timeoutMs)),
                /** @param {string} target @param {string} method @param {any[]} args @param {number} [timeoutMs] */
                call: (target, method, args, timeoutMs)=>link.call(target, method,
                    sentArgs(args), timeoutMs).then(taken),
                /** @param {string} target @param {string} method @param {any[]} args */
                tell: (target, method, args)=>link.tell(target, method, sentArgs(args)),
                /** @param {string} target @param {string} method @param {any[]} args */
                tellAsync: (target, method, args)=>link.tellAsync(target, method,
                    sentArgs(args)),
                /** @param {string} target @param {string} method @param {any[][]} lists */
                tellEach: (target, method, lists)=>link.tellEach(target, method,
                    lists.map(sentArgs)),
                /** @param {any} [options] */
                pump: options=>goingOn(()=>link.pump(options)),
                serve: ()=>goingOnAsync(()=>link.serve()),
                /** @param {number} timeoutMs @param {() => boolean} [ready] */
                idle: (timeoutMs, ready)=>goingOn(()=>link.idle(timeoutMs, ready)),
                /** @param {number} timeoutMs @param {() => boolean} [ready] */
                idleAsync: (timeoutMs, ready)=>goingOnAsync(()=>link.idleAsync(timeoutMs,
                    ready)),
            });
        },
    };
}
