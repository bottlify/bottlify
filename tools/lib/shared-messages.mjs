/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No message carries shared memory but those that set a thread up. JavaScriptCore counts what a
 * thread unpacks of a shared memory, a view of a page too, as all of that memory allocated there,
 * and collects its heap for nearly every such message: a batch's messages did, and in Safari the
 * collector took a quarter of a core (Crysis, 512 MB). What lies there is told by numbers.
 *
 * Every thread of the tests has it (`test-preload.mjs`): a message past the list throws where it
 * is sent.
 */

import { MessagePort, Worker } from 'node:worker_threads';

/** The messages that may, each sent once for a thread or a loan. @type {[string,
 *     (message: any) => boolean][]} */
const SET_UPS = [
    ['a thread joining the run\'s memory (Cellar\'s attach)',
        message=>'@bottlify/cellar attach' in message],
    ['node\'s own first message to a worker', message=>'cwdCounter' in message],
    ['esbuild\'s own, for a build waited for (`buildSync`)',
        message=>typeof message.command === 'string' && message.sharedBuffer?.byteLength === 8],
    ['a translator\'s workspace', message=>message.ready === true],
    ['the memory of a thread with one task: the unpacker, the ahead compiler',
        message=>message.memory instanceof WebAssembly.Memory],
    ['the words a scan of an image counts in', message=>typeof message.scan === 'number'],
    ['a translator lent by the pool', message=>message.type === 'translator-port'],
    ['the page\'s links with the engine and with its log keeper, told once as a run starts',
        message=>message.type === 'page-link' && message.end !== undefined],
    ['a run\'s start answered: the table of its sound output, for the page\'s audio thread',
        message=>message.result?.audio?.memory !== undefined],
    ['a process\'s sound table for the page\'s audio thread, told as it opens sound',
        message=>message.type === 'event' && message.name === 'sound-table'],
    ['the buffers of a run\'s files, answered once as it ends', message=>message.type === 'answer'
        && Array.isArray(message.result) && message.result.every((/** @type {any} */ one)=>
        one instanceof SharedArrayBuffer || one instanceof ArrayBuffer)],
    ['the page\'s log keeper joining its link', message=>message.type === 'join'],
    // Its pages are the run's in a process, whose messages `rust-forming.itest.js` looks through.
    ['the program\'s memory where it is no run\'s: the package\'s machine in a test',
        message=>typeof message.batch === 'number' && message.ram !== undefined],
];

/**
 * What sets up the threads of a page that holds none of the run's memory (`isolatePage`), by the
 * very fields each has, for a name as short as `run` says little: once to a port, a second is a
 * message a run sends again and again. The log keeper is told the run, its clock and its sound on
 * a port of its own, and the clock the page reads; it hands the sound on to the audio thread.
 * @type {[string, string | undefined, string[]][]}  what it is, its `type`, its other fields
 */
const ONCE = [
    ['run', 'run', ['ram', 'controls', 'keeperAt', 'leaving', 'leavingAt', 'sleepsAt']],
    ['clock', 'clock', ['clock']],
    ['sound', 'sound', ['output']],
    ['meter', 'meter', ['clock']],
    ['output', undefined, ['memory', 'session']],
];

/** What of `ONCE` each port was sent. @type {WeakMap<object, Set<string>>} */
const sent = new WeakMap();

/** Whether `message` is one of `ONCE` and `port`'s first. @param {any} message @param {object} port */
function isFirst(message, port){
    const fields = Object.keys(message).filter(field=>field !== 'type').sort().join();
    const what = ONCE.find(([, type, its])=>message.type === type && [...its].sort().join()
        === fields)?.[0];
    const before = sent.get(port) ?? new Set();
    if (what === undefined || before.has(what))
    {
        return false;
    }
    sent.set(port, before.add(what));
    return true;
}

/** The deepest a message is looked into. */
const DEPTH = 6;

/** @param {any} value */
const isShared = value=>value instanceof SharedArrayBuffer || value instanceof WebAssembly.Memory
    || ArrayBuffer.isView(value) && value.buffer instanceof SharedArrayBuffer;

/**
 * Where in a message shared memory lies: the path to the first, or null.
 * @param {any} value @param {string} [at] @param {number} [depth] @returns {string | null}
 */
export function sharedIn(value, at = 'message', depth = 0){
    if (value === null || typeof value !== 'object')
    {
        return null;
    }
    if (isShared(value))
    {
        return at;
    }
    if (depth === DEPTH || ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    {
        return null;
    }
    const entries = value instanceof Map ? value : value instanceof Set ? [...value].entries()
        : Object.entries(value);
    for (const [name, one] of entries)
    {
        const found = sharedIn(one, `${at}.${String(name)}`, depth + 1);
        if (found !== null)
        {
            return found;
        }
    }
    return null;
}

/**
 * Throws for a message that carries shared memory and sets no thread up.
 * @param {any} message @param {object} [port]  what it is sent to
 */
export function checkMessage(message, port = {}){
    const found = sharedIn(message);
    if (found !== null && !SET_UPS.some(([, is])=>is(message)) && !isFirst(message, port))
    {
        throw new Error(`${found} is shared memory in a message that sets no thread up: name where`
            + ' it lies by numbers (tools/lib/shared-messages.mjs)');
    }
}

/** Every message of this thread is looked at as it is sent. */
export function watchSharedMessages(){
    for (const of of /** @type {any[]} */ ([Worker.prototype, MessagePort.prototype]))
    {
        const { postMessage } = of;
        of.postMessage = looked;
        /** @this {any} @param {any} message @param {any} transfer */
        function looked(message, transfer){
            checkMessage(message, this);
            return postMessage.call(this, message, transfer);
        }
    }
}
