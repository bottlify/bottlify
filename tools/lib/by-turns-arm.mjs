/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One arm of `by-turns.mjs`: a program as an app in this process, on the guest's own clock,
 * that stands still at the event loop until the parent gives it a stretch. The app goes to the
 * loop every so many of the guest's instructions there, so a stretch is a count of those trips
 * and is the same work in every tree.
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const { root, exe, args, file, cork, app: options } = JSON.parse(process.argv[2]);
const { createApp } = await import(`${root}/modules/core/src/app.js`);

/** Trips left of the stretch, and when it began. */
let left = 0;
let began = 0;
let go = ()=>{};
let given = new Promise(resolve=>{
    go = ()=>resolve(undefined);
});

/** @type {Awaited<ReturnType<typeof createApp>>} */
let app;
const instructions = ()=>Number(app.diagnostics().find((/** @type {{ name: string }} */ layer)=>
    layer.name === 'cpu').metrics.instructions);
const send = (/** @type {object} */ message)=>process.send?.(message);

process.on('message', (/** @type {{ trips?: number }} */ { trips })=>{
    if (trips === undefined)
    {
        send({ instructions: instructions() });
        return;
    }
    left = trips;
    began = performance.now();
    go();
});

const turn = async()=>{
    await new Promise(resolve=>setImmediate(resolve));
    if (--left <= 0)
    {
        const ms = performance.now() - began;
        given = new Promise(resolve=>{
            go = ()=>resolve(undefined);
        });
        send({ ms });
        await given;
    }
};

app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false,
    ...options, commandLine: `${basename(exe)} ${args}`, onRunMemory: ()=>({ turn }),
    ...file === undefined ? {} : { storage: ()=>[{ path: basename(file),
        bytes: new Uint8Array(readFileSync(file)) }] },
    cork: { config: { clock: 'virtual', ...cork } } });
send({ ready: true });
await given;
await app.run({ timeoutMs: 36_000_000, maxTurns: Number.MAX_SAFE_INTEGER });
send({ ended: true });
