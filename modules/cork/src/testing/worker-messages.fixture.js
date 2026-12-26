/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the messages between a runtime and its workers carry of shared memory. A thread's set-up
 * has the memory; no message after it may: JavaScriptCore counts what it unpacks of a shared
 * memory, a view of a few bytes too, as all of the memory allocated on the thread that hears it,
 * and collects its heap for nearly every one (985 collections of 3000 messages, a memory of
 * 512 MB, Bun 1.5.0; none carrying it, 7).
 */

import { Worker } from 'node:worker_threads';

/** The paths in a message to what lies in shared memory. @param {any} value @param {string} at
 * @returns {string[]} */
function sharedIn(value, at){
    if (value === null || typeof value !== 'object')
    {
        return [];
    }
    const bytes = ArrayBuffer.isView(value) ? value.buffer : value;
    const shared = value instanceof WebAssembly.Memory
        || typeof SharedArrayBuffer === 'function' && bytes instanceof SharedArrayBuffer;
    return shared ? [at] : ArrayBuffer.isView(value) || value instanceof ArrayBuffer ? []
        : Object.entries(value).flatMap(([name, one])=>sharedIn(one, `${at}.${name}`));
}

/** A set-up is said once a worker. @param {any} message */
const isSetUp = message=>message?.ready === true || message?.memory !== undefined;

/**
 * Watches every worker's messages, both ways, until `stop`.
 * @returns {{ carried: Set<string>, counts: { asked: number, answered: number },
 *     stop: () => void }}  `carried`: the paths to shared memory met
 */
export function watchMessages(){
    const { postMessage, on } = Worker.prototype;
    /** @type {Set<string>} */
    const carried = new Set();
    const counts = { asked: 0, answered: 0 };
    /** @param {keyof typeof counts} way @param {any} message */
    const look = (way, message)=>{
        if (!isSetUp(message))
        {
            counts[way]++;
            sharedIn(message, way).forEach(path=>carried.add(path));
        }
    };
    Worker.prototype.postMessage = /** @type {any} */ (
        /** @this {Worker} @param {any} message @param {any} transfer */
        function(message, transfer){
            look('asked', message);
            return postMessage.call(this, message, transfer);
        });
    Worker.prototype.on = /** @type {any} */ (
        /** @this {Worker} @param {string} name @param {(data: any) => void} heard */
        function(name, heard){
            return on.call(this, name, name !== 'message' ? heard : data=>{
                look('answered', data);
                heard(data);
            });
        });
    return { carried, counts, stop(){
        Worker.prototype.postMessage = postMessage;
        Worker.prototype.on = on;
    } };
}
