/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createProcessors } from './kernel32/processor.js';

/**
 * What win32 asks of the kernel layer past its handles, clock and current
 * thread, for a test that builds win32 over a kernel of its own: answering as
 * a kernel on one processor, with no threads listed, no processes beside this
 * one and every thread settled at once does.
 */
export const kernelLayerAnswers = Object.freeze({
    answerCrossingsBy: ()=>{},
    processors: ()=>1,
    processorOf: ()=>0,
    threads: ()=>[],
    threadCount: ()=>0,
    processCpuMs: ()=>0,
    threadCpuMs: (/** @type {any} */ thread)=>thread?.cpuMs ?? 0,
    flushProcessWrites: ()=>true,
    onTimeout: ()=>{},
    onThreadEnd: ()=>{},
    settleThread: ()=>true,
    processes: Object.freeze({
        STILL_ACTIVE: 259,
        all: ()=>[],
        count: ()=>0,
        run: ()=>[],
        find: ()=>null,
        finished: ()=>false,
        finish: ()=>{},
    }),
});

/**
 * The process's processors as win32 makes them from the kernel, over
 * `kernelLayerAnswers` (one processor) or the kernel answers given: a fresh
 * set each call, its own affinity mask.
 *
 * @param {Record<string, any>} [kernel] @param {() => any} [park]
 */
export const testProcessors = (kernel = {}, park)=>
    createProcessors({ currentThread: ()=>null, block(){}, clock: { virtualTime: ()=>0 },
        ...kernelLayerAnswers, ...kernel }, park);
