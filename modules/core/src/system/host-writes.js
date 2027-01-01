/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The host's last writes into a program's memory, by page, on this thread: a diagnostic, kept
 * where a run asks (`cork.config.hostWrites`). Each says its place, its length, when, and the host
 * call it was made in.
 * cold: a diagnostic.
 */

const PAGE = 4096;
/** Writes kept of a page, and of them all. */
const OF_PAGE = 8;
const OF_ALL = 4096;
/** A write's numbers: its place, its length, when, whose. */
const WORDS = 4;

/** @type {Map<number, Float64Array>} the last of a page's first, its count past them */
const pages = new Map();
const all = new Float64Array(OF_ALL * WORDS);
let count = 0;
/** A number by what wrote, by the call it was made in. @type {Map<string, Map<string | null, number>>} */
const numbers = new Map();
/** @type {string[]} */
const names = [];
/** @param {string} how @param {string | null} call */
const numberOf = (how, call)=>{
    let calls = numbers.get(how);
    if (calls === undefined)
    {
        calls = new Map();
        numbers.set(how, calls);
    }
    let number = calls.get(call);
    if (number === undefined)
    {
        number = names.push(`${call ?? 'no host call'} (${how})`) - 1;
        calls.set(call, number);
    }
    return number;
};

/** The thread's channel to the others that keep writes of their own. @type {BroadcastChannel | null} */
let channel = null;
/** @type {() => string | null} */
let caller = ()=>null;

/** Whether a write made in no host call, one put off, is told by where the host was. */
let stacks = false;
/** @param {() => string | null} current  the host call being answered @param {boolean} [byStack] */
export const writesCharged = (current, byStack = false)=>{
    caller = current;
    stacks = byStack;
};
/** What every write of the host's goes through, which says nothing of whose it is. */
const ON_THE_WAY = /cork-host|accessors|host-writes|port\.js|\/(?:cpu|memory)\/module\.js/u;
/** Where the host is: its functions, the nearest first. */
const standing = ()=>{
    const { stackTraceLimit } = Error;
    Error.stackTraceLimit = 30;
    const lines = String(new Error().stack).split('\n').slice(1);
    Error.stackTraceLimit = stackTraceLimit;
    const own = lines.filter(line=>!ON_THE_WAY.test(line));
    return (own.length > 0 ? own : lines).slice(0, 10).map(line=>
        line.trim().replace(/^at /u, '').replace(/\(?\S*\/([^/]+?)\)?$/u, '$1')).join(' < ');
};
/** @param {number} address @param {number} length @param {string} how */
export function noteHostWrite(address, length, how){
    if (length <= 0)
    {
        return;
    }
    const at = performance.now();
    const call = caller();
    const whose = numberOf(how, call ?? (stacks ? standing() : null));
    const own = count++ % OF_ALL * WORDS;
    all[own] = address;
    all[own + 1] = length;
    all[own + 2] = at;
    all[own + 3] = whose;
    for (let page = Math.floor(address / PAGE); page * PAGE < address + length; page++)
    {
        let kept = pages.get(page);
        if (kept === undefined)
        {
            kept = new Float64Array(1 + OF_PAGE * WORDS);
            pages.set(page, kept);
        }
        const to = 1 + kept[0]++ % OF_PAGE * WORDS;
        kept[to] = address;
        kept[to + 1] = length;
        kept[to + 2] = at;
        kept[to + 3] = whose;
    }
}

/** @param {Float64Array} list @param {number} from */
const told = (list, from)=>`${list[from + 2].toFixed(1)} ms: 0x${list[from].toString(16)}+0x${
    list[from + 1].toString(16)} by ${names[list[from + 3]]}`;

/** How many writes were noted here. */
export const hostWriteCount = ()=>count;

/**
 * The last writes of the pages [from, to) lies in, those that reach it marked, the newest first.
 *
 * @param {number} from @param {number} to @returns {string[]}
 */
export function hostWritesOf(from, to){
    const lines = [];
    for (let page = Math.floor(from / PAGE); page * PAGE < to; page++)
    {
        const kept = pages.get(page);
        if (kept === undefined)
        {
            lines.push(`page 0x${(page * PAGE).toString(16)}: none`);
            continue;
        }
        lines.push(`page 0x${(page * PAGE).toString(16)}: ${kept[0]} in all`);
        for (let back = 1; back <= Math.min(kept[0], OF_PAGE); back++)
        {
            const at = 1 + (kept[0] - back) % OF_PAGE * WORDS;
            const reaches = kept[at] < to && kept[at] + kept[at + 1] > from;
            lines.push(`  ${reaches ? 'REACHES IT ' : ''}${told(kept, at)}`);
        }
    }
    return lines;
}

/** The last writes of all, the newest first. @param {number} most @returns {string[]} */
export function lastHostWrites(most){
    const lines = [];
    for (let back = 1; back <= Math.min(count, most, OF_ALL); back++)
    {
        lines.push(told(all, (count - back) % OF_ALL * WORDS));
    }
    return lines;
}

/** What else happened, as a line each: memory given and taken back, a thread stopped. @type {string[]} */
const events = [];
const EVENTS = 2048;
let eventCount = 0;
let noting = false;
/** Events are kept from now on. */
export const keepEvents = ()=>{
    noting = true;
};
/** @param {() => string} line  made only where events are kept */
export function noteEvent(line){
    if (noting)
    {
        events[eventCount++ % EVENTS] = `${performance.now().toFixed(1)} ms: ${line()}`;
    }
}
/** The last of them that `wanted` takes, the newest first.
 * @param {number} most @param {(line: string) => boolean} [wanted] */
export function lastEvents(most, wanted = ()=>true){
    const lines = [];
    for (let back = 1; back <= Math.min(eventCount, EVENTS) && lines.length < most; back++)
    {
        const line = events[(eventCount - back) % EVENTS];
        wanted(line) && lines.push(line);
    }
    return lines;
}

const CHANNEL = 'bottlify host writes';

/**
 * Has this thread, an executor's, say its own writes when another's report asks for them.
 *
 * @param {string} who @param {(line: string) => void} say
 */
export function answerForWrites(who, say){
    channel ??= new BroadcastChannel(CHANNEL);
    /** @type {any} */ (channel).unref?.();
    channel.onmessage = ({ data })=>{
        say(`${who}: ${count} writes of the host's in all`);
        for (const [from, to] of data)
        {
            hostWritesOf(from, to).forEach(line=>say(`${who}: ${line}`));
        }
    };
}

/** Asks the other threads for theirs. @param {[number, number][]} ranges */
export function askForWrites(ranges){
    const asking = new BroadcastChannel(CHANNEL);
    /** @type {any} */ (asking).unref?.();
    asking.postMessage(ranges);
}
