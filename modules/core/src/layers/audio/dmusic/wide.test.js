/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectMusic's objects with every address past 4 GiB: no method cuts one or takes it for null,
 * and a segment in memory plays and says so in messages laid out at the process's width.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import {
    guestOf, methodsOf, oleEnv, programOf, slotOf,
} from '../../win32/ole32/wide-ole.fixture.js';
import { createComObject } from '../../win32/ole32/objects.js';
import { soundRun } from '../output/sound.fixture.js';
import * as ids from './ids.js';
import { createDirectMusic } from './objects.js';
import { segmentWithWave } from './test-fixtures.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(word: number) => number} Part  an argument's memory */
/** @typedef {(process: any, pointer: number, part: Part) => unknown} Before */
/** @typedef {(process: any, pointer: number, part: Part) => Promise<void>} Later */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;


/** @type {WeakMap<WideProcess, any>} */
const made = new WeakMap();
/** DirectMusic in `process`. @param {WideProcess} process */
const music = process=>{
    const known = made.get(process);
    if (known)
    {
        return known;
    }
    const { ole } = oleEnv(process);
    const { guest, call } = programOf(process);
    const one = createDirectMusic(/** @type {any} */ ({ guest, registry: ole.registry,
        now: ()=>1000, publishInterface: ole.vtables.publish, allocate: ole.heap.allocate,
        free: ole.heap.free, objectAt: process.vtables.objectAt, callGuest: call,
        callerThread: ()=>0, run: soundRun,
        output: ()=>({ open: ()=>({ gain: 1, write: ()=>{}, close: ()=>{} }) }),
        withFile: async(
            /** @type {string} */ path, /** @type {(bytes: Uint8Array) => any} */ use)=>
            (path.endsWith('a.wav') ? use(segmentWithWave().wave) : null) }));
    made.set(process, one);
    return one;
};
/** An object of DirectMusic's, by one of its interfaces. */
const object = (/** @type {string} */ kind, /** @type {string} */ iid)=>
    (/** @type {WideProcess} */ process)=>oleEnv(process).ole.publish(
        createComObject(ids.CLSID_DIRECTMUSIC, music(process)[kind]()), iid);
/** @param {any} process @param {number} on @param {string} name @param {number[]} args */
const call = async(process, on, name, ...args)=>
    (await process.call(on, slotOf(process, on, name), args)) | 0;
const LOADER = object('loader', ids.IID_DIRECTMUSIC_LOADER8);
const PERFORMANCE = object('performance', ids.IID_DIRECTMUSIC_PERFORMANCE8);
/**
 * A DMUS_OBJECTDESC of a segment that lies in memory.
 *
 * @param {any} process @param {number} at
 */
const inMemory = (process, at)=>{
    const guest = guestOf(process);
    const D = ids.DMUS_OBJECTDESC.at(guest.pointerSize);
    const { segment } = segmentWithWave();
    const data = process.allocateFar(segment.length);
    guest.setBytes(data, segment);
    guest.fill(at, 0, D.SIZE);
    guest.set32s(at, [D.SIZE, ids.DMUS_OBJ.CLASS | ids.DMUS_OBJ.MEMORY]);
    guest.set32(at + D.llMemLength, segment.length);
    guest.setPtr(at + D.pbMemData, data);
    return at;
};
const segment = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await call(process, LOADER(process), 'GetObject',
        inMemory(process, process.allocateFar(0x358)), 0, out), 0);
    return guestOf(process).ptr(out);
};
/** A segment, by another of its interfaces. @param {string} iid */
const from = iid=>async(/** @type {WideProcess} */ process)=>oleEnv(process).ole.publish(
    process.vtables.objectAt(await segment(process)), iid);
/** What a method answers through its last argument. */
const answer = (/** @type {(process: any) => any} */ make, /** @type {string} */ name,
    /** @type {number[]} */ ...args)=>async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await call(process, await make(process), name, ...args, out), 0, name);
    return guestOf(process).ptr(out);
};
/**
 * The methods that read what they are given. The rest refuse, or take what an object made here
 * has no use for: a port, a graph, a track, a cache, or a segment told by its whole pointer.
 */
const READ = new Set(['GetObject', 'SetSearchDirectory', 'LoadObjectFromFile', 'GetPrepareTime',
    'GetBumperLength', 'MusicToReferenceTime', 'ReferenceToMusicTime', 'GetTime', 'AllocPMsg',
    'GetNotificationPMsg', 'GetLatencyTime', 'GetQueueTime', 'GetResolvedTime', 'InitAudio',
    'CreateAudioPath', 'CreateStandardAudioPath', 'GetDefaultAudioPath', 'GetLength', 'GetRepeats',
    'GetDefaultResolution', 'InitPlay', 'Clone', 'GetStartPoint', 'GetLoopPoints', 'GetDescriptor',
    'SetDescriptor', 'GetClassID', 'Load', 'GetObjectInPath', 'ConvertPChannel', 'EnumPort',
    'CreatePort', 'GetDefaultPort', 'GetCaps', 'GetNumChannelGroups', 'GetChannelPriority']);
const interfaceOf = async(/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../../win32/ole32/wide-ole.fixture.js').Calls} */ more = {})=>
{
    const one = await methodsOf(processAt(8, PAST_4_GIB), called, make, more);
    return { ...one, only: one.only.filter(name=>READ.has(name)) };
};
const DIRECT_MUSIC = object('directMusic', ids.IID_DIRECTMUSIC8);
/** @type {Before} */
const described = (process, _, part)=>inMemory(process, part(0));
/** A DMUS_PORTCAPS whose size is filled in. @param {number} word @returns {Before} */
const caps = word=>(process, _, part)=>
    guestOf(process).set32(part(word), ids.DMUS_PORTCAPS.SIZE);
const INTERFACES = [
    interfaceOf('IDirectMusicLoader8', LOADER, { before: { GetObject: described } }),
    interfaceOf('IDirectMusicPerformance8', PERFORMANCE),
    interfaceOf('IDirectMusicSegment8', segment),
    interfaceOf('IDirectMusicObject', from(ids.IID_DIRECTMUSIC_OBJECT), {
        before: { SetDescriptor: described } }),
    interfaceOf('IPersistStream', from(ids.IID_IPERSIST_STREAM)),
    interfaceOf('IDirectMusicAudioPath', answer(PERFORMANCE, 'CreateStandardAudioPath', 1, 64, 1)),
    interfaceOf('IDirectMusic8', DIRECT_MUSIC, { given: { EnumPort: [[0, null]],
        CreatePort: [[null, null, null, 0]] }, before: { EnumPort: caps(1) } }),
    interfaceOf('IDirectMusicPort', async process=>{
        const guest = guestOf(process);
        const [clsid, out] = [process.allocateFar(16), process.allocateFar(8)];
        guest.setGuid(clsid, ids.CLSID_DIRECTMUSIC_SYNTH);
        assert.equal(await call(process, DIRECT_MUSIC(process), 'CreatePort', clsid, 0, out, 0), 0);
        return guest.ptr(out);
    }, { before: { GetCaps: caps(0) } }),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries([
    ['IDirectMusicLoader8.SetSearchDirectory rguidClass', 'one directory serves every class'],
    ['IDirectMusicLoader8.LoadObjectFromFile rguidClassID', 'the file says what it is'],
    ['IDirectMusicLoader8.LoadObjectFromFile iidInterfaceID', 'the file is not there'],
    ['IDirectMusicPerformance8.InitAudio pParams', 'the mixer has one form of output'],
    ['IDirectMusicPerformance8.CreateAudioPath pSourceConfig', 'every path is the standard one'],
    ['IDirectMusicSegment8.InitPlay pPerformance', 'a state plays when a performance is asked'],
    ['IDirectMusicAudioPath.GetObjectInPath guidObject', 'the stage names what is asked for'],
    ['IDirectMusic8.CreatePort pPortParams', 'a port has the capabilities it reports'],
    ['IDirectMusic8.CreatePort pUnkOuter', 'a port is made for no aggregate'],
]);

test('no method of DirectMusic cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    test(`a segment in memory plays, and its message names its state whole, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const N = ids.DMUS_NOTIFICATION_PMSG.at(width);
            assert.deepEqual([N.dwType, N.punkUser, N.guidNotificationType, N.SIZE],
                width === 8 ? [0x30, 0x40, 0x48, 0x68] : [0x28, 0x34, 0x38, 0x58]);
            const performance = PERFORMANCE(process);
            const [type, state, message] = [16, 8, 8].map(process.allocateFar);
            guest.setGuid(type, ids.GUID_NOTIFICATION_SEGMENT);
            assert.equal(await call(process, performance, 'SetNotificationHandle', 0x44, 0, 0), 0);
            assert.equal(await call(process, performance, 'AddNotificationType', type), 0);
            assert.equal(await call(process, performance, 'PlaySegment', await segment(process),
                0, 0, 0, state), 0);
            assert.ok(guest.ptr(state) >= base);
            assert.equal(await call(process, performance, 'GetNotificationPMsg', message), 0);
            const at = guest.ptr(message);
            assert.equal(guest.u32(at), N.SIZE);
            assert.equal(guest.guid(at + N.guidNotificationType), ids.GUID_NOTIFICATION_SEGMENT);
            assert.equal(guest.ptr(at + N.punkUser), guest.ptr(state));
            assert.equal(await call(process, performance, 'FreePMsg', at), 0);
            process.end();
        });

    test(`a performance makes DirectMusic where it is given none, ${width * 8}-bit`, async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const [own, sound] = [process.allocateFar(8), process.allocateFar(8)];
        const slots = process.allocateFar(16);
        for (const [name, rest] of /** @type {[string, number[]][]} */ ([
            ['Init', [sound, 0]], ['InitAudio', [slots + 8, 0, 1, 64, 0, 0]]]))
        {
            guest.fill(slots, 0, 8);
            guest.setPtr(slots + 8, sound);
            assert.equal(await call(process, PERFORMANCE(process), name, slots, ...rest), 0);
            assert.ok(guest.ptr(slots) >= base, `${name} made one`);
            guest.setPtr(slots, own);
            assert.equal(await call(process, PERFORMANCE(process), name, slots, ...rest), 0);
            assert.deepEqual([guest.ptr(slots), guest.ptr(slots + 8)], [own, sound],
                `${name} keeps the program's own`);
        }
        process.end();
    });
}

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});
