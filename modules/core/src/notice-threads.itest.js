/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The threads the engine makes to call a program's routines from, in a program of each width:
 * a wave device's, multimedia timers', Media Foundation's, a filter graph's and a D3DX thread
 * pump's. A 64-bit one runs a second time with its routines and its objects past 4 GiB,
 * without the last two: a COM method takes a program's object by its low dword.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { callProgram, le } from '../../../tools/fixtures/call-program.mjs';
import { fixedPastFourGiB } from './fixed-base.fixture.js';

const WAVE_MAPPER = 0xffffffff;
const CALLBACK_FUNCTION = 0x30000;
const WOM_OPEN = 0x3bb;
const WOM_DONE = 0x3bd;
const CLSCTX_INPROC_SERVER = 1;
const MF_VERSION = 0x20070;
const MFASYNC_CALLBACK_QUEUE_STANDARD = 1;
/** Slots of the engine's objects: IGraphBuilder's and ID3DX10ThreadPump's first is AddRef's. */
const RELEASE = 2;
const ADD_FILTER = 3;
const ADD_WORK_ITEM = 3;

/** @param {string} text  a GUID's sixteen bytes */
const guid = text=>{
    const [a, b, c, d, e] = text.split('-');
    return [...le(parseInt(a, 16), 4), ...le(parseInt(b, 16), 2), ...le(parseInt(c, 16), 2),
        ...Buffer.from(d + e, 'hex')];
};

/** @param {32 | 64} bits @param {number} [imageBase]  past 4 GiB, for the program with no
 *     graph and no pump */
const noticeProgram = (bits, imageBase)=>callProgram({
    bits,
    imageBase,
    imports: {
        'KERNEL32.dll': ['Sleep'],
        'WINMM.dll': ['waveOutOpen', 'waveOutPrepareHeader', 'waveOutWrite', 'timeSetEvent'],
        'MFPLAT.dll': ['MFStartup', 'MFPutWorkItem'],
        'ole32.dll': ['CoInitialize', 'CoCreateInstance'],
        'd3dx10_43.dll': ['D3DX10CreateThreadPump'],
    },
    cells: ['message', 'instance', 'user', 'invoked', 'joined', 'loaded', 'processed'],
    variables: ['wave', 'graph', 'pump'],
    data: {
        // PCM, mono, 22050 Hz, 16 bits.
        format: [1, 0, 1, 0, ...le(22050, 4), ...le(44100, 4), 2, 0, 16, 0, 0, 0, 0, 0],
        samples: new Array(64).fill(0),
        header: new Array(64).fill(0),
        filterGraph: guid('e436ebb3-524f-11ce-9f53-0020af0ba770'),
        graphBuilder: guid('56a868a9-0ad4-11ce-b03a-0020af0ba770'),
        name: [0x66, 0, 0, 0],
    },
    routines: {
        wave: { count: 5, adds: { message: 1, instance: 2 } },
        timer: { count: 5, adds: { user: 2 } },
        invoke: { count: 2, tag: 'invoked' },
        joinGraph: { count: 3, tag: 'joined' },
        load: { count: 1, tag: 'loaded' },
        process: { count: 3, tag: 'processed' },
        quiet1: { count: 1 },
        quiet2: { count: 2 },
        quiet3: { count: 3 },
    },
    objects: {
        callback: { tag: 0x10000, methods: ['quiet3', 'quiet1', 'quiet1', 'quiet3', 'invoke'] },
        // IBaseFilter: IUnknown, GetClassID, Stop, Pause, Run, GetState, two clocks', EnumPins,
        // FindPin, QueryFilterInfo, JoinFilterGraph, QueryVendorInfo.
        filter: { tag: 0x20000, methods: ['quiet3', 'quiet1', 'quiet1', 'quiet2', 'quiet1',
            'quiet1', 'quiet3', 'quiet3', 'quiet2', 'quiet2', 'quiet2', 'quiet3', 'quiet2',
            'joinGraph', 'quiet2'] },
        // ID3DX10DataLoader: Load, Decompress, Destroy.
        loader: { tag: 0x100000, methods: ['load', 'quiet3', 'quiet1'] },
        // ID3DX10DataProcessor: Process, CreateDeviceObject, Destroy.
        processor: { tag: 0x200000, methods: ['process', 'quiet2', 'quiet1'] },
    },
    main: p=>{
        const width = bits / 8;
        p.call('waveOutOpen', p.at('wave'), WAVE_MAPPER, p.at('format'), p.routine('wave'),
            p.parameter(0x1000), CALLBACK_FUNCTION);
        p.store(p.at('header'), p.at('samples'));
        p.store(p.at('header') + width, 64, 4);
        const size = p.long ? 48 : 32;
        p.call('waveOutPrepareHeader', { of: 'wave' }, p.at('header'), size);
        p.call('waveOutWrite', { of: 'wave' }, p.at('header'), size);
        p.call('timeSetEvent', 10, 0, p.routine('timer'), p.parameter(0x4000), 0);
        p.call('MFStartup', MF_VERSION, 0);
        p.call('MFPutWorkItem', MFASYNC_CALLBACK_QUEUE_STANDARD, p.at('callback'), 0);
        if (imageBase !== undefined)
        {
            p.call('Sleep', 500);
            return;
        }
        // JoinFilterGraph as the filter is added, on this thread, and as the graph goes, on
        // the graph's own.
        p.call('CoInitialize', 0);
        p.call('CoCreateInstance', p.at('filterGraph'), 0, CLSCTX_INPROC_SERVER,
            p.at('graphBuilder'), p.at('graph'));
        p.method('graph', ADD_FILTER, p.at('filter'), p.at('name'));
        p.method('graph', RELEASE);
        p.call('D3DX10CreateThreadPump', 1, 1, p.at('pump'));
        p.method('pump', ADD_WORK_ITEM, p.at('loader'), p.at('processor'), 0, 0);
        p.call('Sleep', 500);
    },
});

/** What each routine is due: the wave's twice, as the device opens and as its buffer is done. */
const EXPORTS = WOM_OPEN + WOM_DONE + 2 * 0x1000 + 0x4000 + 0x10000;
const METHODS = 2 * 0x20000 + 0x100000 + 0x200000;
/** One parameter with a high half, as the exit code counts it. */
const HIGH = 2 ** 24;

for (const [name, executable, expected] of /** @type {const} */ ([
    ['32-bit', noticeProgram(32), EXPORTS + METHODS],
    ['64-bit', noticeProgram(64), EXPORTS + 4 * HIGH + METHODS + 4 * HIGH],
    ['64-bit past 4 GiB', fixedPastFourGiB(noticeProgram(64, 0x140000000)), EXPORTS + 4 * HIGH],
]))
{
    test(`every notice thread calls the program's routines, ${name}`, { timeout: 120_000 },
        async()=>{
            const app = await createApp({ executable });
            try
            {
                const code = await app.run({ timeoutMs: 60_000 });
                assert.equal((code >>> 0).toString(16), expected.toString(16));
            }
            finally
            {
                await app.dispose();
            }
        });
}
