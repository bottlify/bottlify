/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { linkMemoryAt } from '@bottlify/cellar';
import { sayLeaving, whenLeaving } from '../system/leaving.js';
import { connectSound } from '../layers/audio/output/directory.js';
import { framesByClock, watchStalls } from './stall-watch.js';
import { openFrameClock, tickFrameClock } from './frame-clock.js';

/**
 * Private to the log worker. The engine can send its memory here without
 * cloning a handle or even a view of that memory into the window.
 * @param {MessagePort} port
 * @param {(end: import('@bottlify/cellar').LinkEnd, ram: WebAssembly.Memory) => void} join
 * @param {(line: string) => void} stall
 */
export function keepRun(port, join, stall){
    /** @type {(() => void) | undefined} */
    let unwatch;
    /** @type {(() => void) | undefined} */
    let unlisten;
    /** @type {ReturnType<typeof openFrameClock> | undefined} */
    let clock;
    /** @type {ReturnType<typeof tickFrameClock> | undefined} */
    let mirror;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let timer;
    let seen = 0;
    /** @type {number[]} */
    const times = [];
    // Only while the page has asked for the meter. Keep the original timestamps.
    const copyFrames = ()=>{
        if (clock && mirror)
        {
            seen = clock.read(seen, times);
            for (let i = 0; i < times.length; i++)
            {
                mirror.tick(times[i]);
            }
        }
    };
    /** @type {Parameters<typeof connectSound>[0] | undefined} */
    let output;
    /** @type {MessagePort | undefined} */
    let audio;
    let speakerId = 0;
    /** @type {ReturnType<typeof connectSound> | undefined} */
    let device;
    const stopSound = ()=>{
        device?.stopped();
        device = undefined;
        audio?.close();
        audio = undefined;
    };
    const startSound = ()=>{
        if (audio && output && !device)
        {
            device = connectSound(output);
            audio.postMessage(device.output);
        }
    };
    port.onmessage = ({ data })=>{
        if (data.type === 'run')
        {
            const { ram, controls, keeperAt, leaving, leavingAt, sleepsAt } = data;
            unwatch?.();
            unlisten?.();
            // cold: once a run.
            unlisten = whenLeaving(controls, leaving, ()=>sayLeaving(ram, leavingAt));
            unwatch = sleepsAt ? watchStalls({ memory: ram, at: sleepsAt,
                shown: framesByClock(ram, sleepsAt), say: stall }) : undefined;
            join(linkMemoryAt(controls, keeperAt).b, ram);
        }
        else if (data.type === 'clock')
        {
            clock = openFrameClock(data.clock);
            seen = 0;
            copyFrames();
        }
        else if (data.type === 'sound')
        {
            output = data.output;
            startSound();
        }
    };
    // cold: once a run.
    return {
        /** @param {any} data */
        receive(data){
            if (data.type === 'meter')
            {
                const view = data.clock;
                mirror = tickFrameClock(view.buffer, view.byteOffset, view.byteLength);
                copyFrames();
                timer ??= setInterval(copyFrames, 32);
            }
            else if (data.type === 'speaker')
            {
                stopSound();
                speakerId = data.id;
                audio = data.port;
                startSound();
            }
            else if (data.id === speakerId && data.type === 'close')
            {
                device?.close();
            }
            else if (data.id === speakerId && data.type === 'stopped')
            {
                stopSound();
            }
        },
        close(){
            clearInterval(timer);
            unwatch?.();
            unlisten?.();
            stopSound();
            port.close();
        },
    };
}
