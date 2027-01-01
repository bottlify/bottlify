/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { parentPort, workerData } from 'node:worker_threads';
import { bufferReaching, openMemory } from '@bottlify/cellar';
import { openFileTree } from './files.js';

const { memory, place, count, lane } = workerData;
const run = openMemory(memory);
const tree = openFileTree(run, place);
const at = run.place(4096, { name: 'test' });
const name = new Uint16Array(bufferReaching(memory, at + 4096), at, 64);
const { numbers: k } = tree;
let busy = 0;

/** @param {number} op @param {string} path */
function apply(op, path){
    for (let i = 0; i < path.length; i++)
    {
        name[i] = path.charCodeAt(i);
    }
    let code;
    do {
        code = tree.call(op, 0, 0, 0, 0, 0, at >>> 0, Math.floor(at / 2 ** 32),
            path.length, path.length, 0, 0, 0, 0, 0, 0, 0, 0);
        busy += Number(code === k.BUSY);
    }
    while (code === k.BUSY);
    return code;
}

assert.ok(parentPort);
parentPort.postMessage('ready');
parentPort.once('message', ()=>{
    /** @type {number[]} */
    const ids = [];
    let won = 0;
    for (let step = 0; step < 16; step++)
    {
        for (let i = 0; i < count; i++)
        {
            const path = (lane % 2 ? 'shared\\item' : 'Shared\\ITEM') + i;
            const result = apply(k.CREATE_FILE, path);
            assert.ok(result === k.ALREADY_EXISTS || result === 1);
            won += Number(result === 1);
            const id = apply(k.FILE_ID, path);
            assert.ok(id >= 64);
            if (step === 0)
            {
                ids.push(id);
            }
            else
            {
                assert.equal(id, ids[i]);
            }
        }
    }
    run.give(at);
    tree.dispose();
    run.close();
    parentPort?.postMessage({ ids, won, busy });
});
