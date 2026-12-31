/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { makeOne } from
    '../../modules/core/src/layers/graphics/opengl/allocation-control.fixture.js';
import { playGL } from './gl-core-play.mjs';

// Timers in a browser may be clamped to milliseconds between frames.
const channel = new MessageChannel();
const settle = async(turns = 2)=>{
    for (let i = 0; i < turns; i++)
    {
        await new Promise(resolve=>{
            channel.port1.onmessage = resolve;
            channel.port2.postMessage(0);
        });
    }
};

// Only a heap run pauses for the controller. No CDP traffic in the timed window.
/** @param {string} phase */
const pause = phase=>new Promise((resolve, reject)=>{
    self.onmessage = ({ data })=>data === 'resume' ? resolve(undefined)
        : reject(new Error('expected resume'));
    self.postMessage({ phase });
});

const profile = {
    begin: async()=>{
        await pause('begin');
    },
    end: async()=>{
        // A positive control in a separate source file, excluded from the measurement.
        const holder = { made: null };
        for (let i = 0; i < 2048; i++)
        {
            makeOne(holder, i);
        }
        await pause('end');
    },
};

self.onmessage = async({ data })=>{
    try
    {
        const response = await fetch('capture');
        if (!response.ok || !response.body)
        {
            throw new Error('cannot fetch capture');
        }
        const reader = response.body.getReader();
        async function* chunks(){
            for (;;)
            {
                const { done, value } = await reader.read();
                if (done)
                {
                    return;
                }
                yield value;
            }
        }
        const result = await playGL(chunks(), { mode: data, settle,
            ...data === 'heap' ? profile : {} });
        self.postMessage({ result });
    }
    catch (e){
        self.postMessage({ error: String(e) + ' ' + /** @type {Error} */ (e).stack });
    }
};
