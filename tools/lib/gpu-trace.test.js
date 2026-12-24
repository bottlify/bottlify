/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gpuTraceLines } from './gpu-trace.mjs';

/** @param {number} tid @param {string} name @param {number} ts @param {number} dur  in ms */
const event = (tid, name, ts, dur, pid = 1)=>({ ph: 'X', pid, tid, name, ts: ts * 1000,
    dur: dur * 1000 });
const NAMES = [{ ph: 'M', pid: 1, name: 'process_name', args: { name: 'GPU Process' } },
    { ph: 'M', pid: 2, name: 'process_name', args: { name: 'Renderer' } },
    { ph: 'M', pid: 1, tid: 1, name: 'thread_name', args: { name: 'CrGpuMain' } },
    { ph: 'M', pid: 1, tid: 2, name: 'thread_name', args: { name: 'ThreadPoolForegroundWorker' } },
    { ph: 'M', pid: 2, tid: 1, name: 'thread_name', args: { name: 'CrGpuMain' } }];
const RUN = 'ThreadControllerImpl::RunTask';

test('the main thread is told by its work, its longest tasks by what lay in them', ()=>{
    assert.deepEqual(gpuTraceLines([...NAMES,
        event(1, RUN, 0, 60), event(1, 'DawnCommands', 0, 60),
        event(1, 'DeviceBase::APICreateShaderModule', 1, 30),
        event(1, 'DeviceBase::APICreateShaderModule', 31, 20),
        event(1, 'Queue::Submit', 52, 5),
        event(1, RUN, 70, 10),
        event(2, 'CreatePipelineAsyncEvent::InitializeImpl', 20, 80),
        event(1, 'DeviceBase::APICreateShaderModule', 0, 500, 2)]), [
        '100 ms traced; its main thread in tasks 70 %',
        'main thread: DeviceBase::APICreateShaderModule 2 (50 ms), Queue::Submit 1 (5 ms)',
        'other threads: CreatePipelineAsyncEvent::InitializeImpl 1 (80 ms)',
        '  a task of 60 ms at 0 ms: DeviceBase::APICreateShaderModule 2 (50 ms),'
            + ' Queue::Submit 1 (5 ms)',
        '  a task of 10 ms at 70 ms: no work named']);
});

test('a trace with nothing of that thread is not measured, and not zero', ()=>{
    assert.match(gpuTraceLines(NAMES).join(), /^not measured/);
});
