/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testRun } from '../../../system/byte-run.fixture.js';
import { createTableMemory, openTable } from '@bottlify/cellar';
import { SCHEDULER_COUNTERS, SCHEDULER_COUNTING, createScheduler } from './threads.js';
import { stackByEsp } from '../../cpu/stack-pointer.fixture.js';

/**
 * What the scheduler asks of the cpu layer past running a slice, for a test
 * that builds it over a processor of its own: answering as a 32-bit cpu
 * with one executor, no worker beside it, nothing watched and no frame coming does.
 */
export const oneExecutorCpu = Object.freeze({
    // No long copy in a fake's slice.
    sliceWork: ()=>0,
    standsStill: ()=>false,
    stillRan: ()=>0,
    ...stackByEsp,
    readReg32: ()=>0,
    layout: { memorySize: 16 << 20 },
    bits: ()=>32,
    eip: ()=>0,
    stop: ()=>{},
    processors: ()=>1,
    executors: ()=>[],
    executorBell: ()=>null,
    ranOnExecutors: ()=>{},
    wantExecutor: ()=>false,
    canOpen: ()=>false,
    codeOn: ()=>true,
    releaseExecutor: ()=>false,
    executorsByNeed: ()=>false,
    awaitedBy: ()=>{},
    posts: ()=>null,
    takePosts: ()=>0,
    beforeTrap: ()=>{},
    interruptible: ()=>false,
    playProcessor: ()=>{},
    noteUnbroken: ()=>{},
    noteStack: ()=>{},
    nameStack: ()=>{},
    testStacks: ()=>{},
    backed: ()=>true,
    raiseFault: ()=>{},
    remoteFault: ()=>{},
    useGuestClock: ()=>{},
    virtualNow: ()=>null,
    prepareContext: ()=>{},
    cancelContext: ()=>{},
    releaseContext: ()=>{},
    setContextLong: ()=>{},
    frameComing: ()=>null,
});

/**
 * The tables a scheduler is handed by its process (the log layer's in a run), made for a
 * test: pages of a 16 MiB machine, as `oneExecutorCpu` has, and its counters.
 */
export const schedulerTables = ()=>({
    pages: openTable(createTableMemory({ rows: (16 << 20) / 0x10000 + 1,
        columns: ['instructions'], counting: ['instructions'] })),
    counters: openTable(createTableMemory({ rows: 1, columns: SCHEDULER_COUNTERS,
        counting: SCHEDULER_COUNTING })),
});

/**
 * A scheduler over `schedulerTables`, the rest of its options the test's.
 *
 * @param {Omit<Parameters<typeof createScheduler>[0], 'run' | 'pages' | 'counters'>
 *     & Partial<Parameters<typeof createScheduler>[0]>} options
 */
export const scheduled = options=>
    createScheduler({ run: testRun, ...schedulerTables(), ...options });
