/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded before anything else in every thread of a run (`map-keys.mjs`): each key new to a Map or
 * a Set, and each taken out, counted by the place that called, between two moments of the clock.
 * A thread writes what it counted into a file of its own once the second has passed: it may
 * sleep, and answers no message then.
 */

import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';
import { placeOf } from './map-keys-place.mjs';

const { MAP_KEYS_DIR = '', MAP_KEYS_FROM = '0', MAP_KEYS_UNTIL = '0' } = process.env;
const from = Number(MAP_KEYS_FROM);
const until = Number(MAP_KEYS_UNTIL);
const file = join(MAP_KEYS_DIR, `${threadId}.json`);
const name = isMainThread ? 'engine' : basename(process.argv[1] ?? `worker ${threadId}`);

const maps = Map.prototype;
const sets = Set.prototype;
const { set, get, has, delete: remove, clear } = maps;
const { add, has: holds, delete: take, clear: empty } = sets;

/** @type {Map<string, number>} the counts, reached by the functions as they were */
const counted = new Map();
/** Keys set that were there: what the counter saw of a thread that makes none. */
let again = 0;
let told = false;
/** While the counter itself is at work. */
let busy = false;

/** @param {boolean} last */
const tell = last=>{
    writeFileSync(file, JSON.stringify({ name, last, again, counted: [...counted] }));
};

/** Whether now is counted; the first look after it is over tells. */
const open = ()=>{
    if (busy || told)
    {
        return false;
    }
    const now = Date.now();
    if (now >= until)
    {
        told = true;
        busy = true;
        tell(true);
        busy = false;
        return false;
    }
    return now >= from;
};

/** @param {string} what @param {number} [count] */
const note = (what, count = 1)=>{
    busy = true;
    const kept = Error.stackTraceLimit;
    Error.stackTraceLimit = 8;
    const key = `${what} ${placeOf(String(new Error().stack), import.meta.url)}`;
    Error.stackTraceLimit = kept;
    set.call(counted, key, (get.call(counted, key) ?? 0) + count);
    busy = false;
};

maps.set = function(/** @type {any} */ key, /** @type {any} */ value){
    if (open())
    {
        if (has.call(this, key))
        {
            again++;
        }
        else
        {
            note('Map new');
        }
    }
    return set.call(this, key, value);
};
maps.delete = function(/** @type {any} */ key){
    if (open() && has.call(this, key))
    {
        note('Map gone');
    }
    return remove.call(this, key);
};
maps.clear = function(){
    if (this.size > 0 && open())
    {
        note('Map gone', this.size);
    }
    return clear.call(this);
};
sets.add = function(/** @type {any} */ value){
    if (open())
    {
        if (holds.call(this, value))
        {
            again++;
        }
        else
        {
            note('Set new');
        }
    }
    return add.call(this, value);
};
sets.delete = function(/** @type {any} */ value){
    if (open() && holds.call(this, value))
    {
        note('Set gone');
    }
    return take.call(this, value);
};
sets.clear = function(){
    if (this.size > 0 && open())
    {
        note('Set gone', this.size);
    }
    return empty.call(this);
};

tell(false);
setInterval(open, 100).unref();
