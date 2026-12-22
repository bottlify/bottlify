/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectSound's objects with every address past 4 GiB: no method cuts one or takes it for null.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import {
    guestOf, methodsOf, oleEnv, programOf, slotOf,
} from '../../win32/ole32/wide-ole.fixture.js';
import { mediaTypes } from '../../win32/common/media-type.js';
import { registerStandardEffects, STANDARD_EFFECTS } from './effects.js';
import { createDirectSound } from './seam.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(word: number) => number} Part  an argument's memory */

const P = null;
const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const IID = {
    NOTIFY: '{B0210783-89CD-11D0-AF08-00A0C925CD16}',
    PROPERTIES: '{31EFAC30-515C-11D0-A9AA-00AA0061BE93}',
    LISTENER: '{279AFA84-4981-11CE-A521-0020AF0BE560}',
    PLACED: '{279AFA86-4981-11CE-A521-0020AF0BE560}',
    MEDIA_OBJECT: '{D8AD0F58-5494-4102-97C5-EC798E59BCF4}',
    IN_PLACE: '{651B9AD0-0FC7-4AA9-9538-D89931010741}',
};
const DSBCAPS = { PRIMARY: 1, CONTROL_3D: 0x10, CONTROL_NOTIFY: 0x100 };
/** Volume, pan, frequency and effects, each control a buffer answers only when made with. */
const CONTROLLED = 0x80 | 0x40 | 0x20 | 0x200;
const CLASS_FACTORY = '{00000001-0000-0000-C000-000000000046}';
const PRIVATE_CLASS = '{11AB3EC0-25EC-11D1-A4D8-00C04FC28ACA}';
/** DSPROPSETID_DirectSoundDevice and its DSPROPERTY_DIRECTSOUNDDEVICE_DESCRIPTION_1. */
const DEVICE_PROPERTIES = '{84624F82-25EC-11D1-A4D8-00C04FC28ACA}';
const DESCRIPTION_1 = 2;

/** @type {WeakMap<WideProcess, any>} */
const made = new WeakMap();
/** DirectSound in `process`. @param {WideProcess} process */
const dsound = process=>{
    const known = made.get(process);
    if (known)
    {
        return known;
    }
    const { ole } = oleEnv(process);
    const { guest, call } = programOf(process);
    const library = createDirectSound(/** @type {any} */ ({ guest, allocate: ole.heap.allocate,
        free: ole.heap.free, now: ()=>1000, publishInterface: ole.vtables.publish,
        signal: ()=>{}, mtaUsage: { enter: ()=>{}, leave: ()=>{} },
        pointerSize: guest.pointerSize, callGuest: call,
        createInstance: (/** @type {number[]} */ ...[, , , , out])=>{
            guestOf(process).setPtr(out, effect(IID.MEDIA_OBJECT)(process));
            return 0;
        } })).libraries['DSOUND.dll'];
    made.set(process, library);
    return library;
};
const sound = async(/** @type {WideProcess} */ process)=>{
    const out = process.allocateFar(8);
    assert.equal(await dsound(process).DirectSoundCreate8.handler([0, out, 0]) | 0, 0);
    return guestOf(process).ptr(out);
};
/**
 * A DSBUFFERDESC of 16-bit sound, stereo unless it is one channel's.
 *
 * @param {WideProcess} process @param {number} at @param {number} flags @param {number} [channels]
 */
const describeBuffer = (process, at, flags, channels = 2)=>{
    const guest = guestOf(process);
    const P8 = guest.pointerSize === 8;
    const format = process.allocateFar(18);
    guest.set16(format, 1);
    guest.set16(format + 2, channels);
    guest.set32s(format + 4, [44100, 44100 * 2 * channels, 2 * channels | 16 << 16, 0]);
    guest.set32s(at, [P8 ? 40 : 36, flags, (flags & DSBCAPS.PRIMARY) !== 0 ? 0 : 4096, 0]);
    guest.setPtr(at + 16, (flags & DSBCAPS.PRIMARY) !== 0 ? 0 : format);
};
/** A buffer, by one of its interfaces. @param {number} flags @param {string} [iid] */
const buffer = (flags, iid, channels = 2)=>async(/** @type {WideProcess} */ process)=>{
    const root = await sound(process);
    const [description, out] = [process.allocateFar(40), process.allocateFar(8)];
    describeBuffer(process, description, flags, channels);
    assert.equal(await process.call(root, slotOf(process, root, 'CreateSoundBuffer'),
        [description, out, 0]) | 0, 0);
    const pointer = guestOf(process).ptr(out);
    return iid === undefined ? pointer
        : oleEnv(process).ole.publish(process.vtables.objectAt(pointer), iid);
};
/** The library's private object, whose property set describes the device. */
const describer = async(/** @type {WideProcess} */ process)=>{
    const guest = guestOf(process);
    const [clsid, iid, factory, out] = [16, 16, 8, 8].map(process.allocateFar);
    guest.setGuid(clsid, PRIVATE_CLASS);
    guest.setGuid(iid, CLASS_FACTORY);
    assert.equal(await dsound(process).DllGetClassObject.handler([clsid, iid, factory]) | 0, 0);
    guest.setGuid(iid, IID.PROPERTIES);
    const made_ = guest.ptr(factory);
    assert.equal(await process.call(made_, slotOf(process, made_, 'CreateInstance'),
        [0, iid, out]) | 0, 0);
    return guest.ptr(out);
};
/** The device's property set named by the first argument. */
const deviceSet = (/** @type {any} */ process, /** @type {number} */ _, /** @type {any} */ part)=>
    guestOf(process).setGuid(part(0), DEVICE_PROPERTIES);
/** An effect given 16-bit stereo to take, and to give where it is to. @param {string[]} names */
const typed = (...names)=>async(/** @type {WideProcess} */ process, /** @type {number} */ on)=>{
    const guest = guestOf(process);
    const type = process.allocateFar(96);
    const format = new Uint8Array(18);
    [1, 2, 44100, 0, 44100 * 4 & 0xffff, 44100 * 4 >>> 16, 4, 16].forEach((value, index)=>
        new DataView(format.buffer).setUint16(index * 2, value, true));
    mediaTypes(guest, oleEnv(process).ole.heap).write(type, {
        major: '{73647561-0000-0010-8000-00AA00389B71}',
        sub: '{00000001-0000-0010-8000-00AA00389B71}', fixed: true, temporal: false,
        sampleSize: 4, formatType: '{05589F81-C356-11CE-BF01-00AA0055595A}', format });
    for (const name of names)
    {
        assert.equal(await process.call(on, slotOf(process, on, name), [0, type, 0]) | 0, 0, name);
    }
};
const effect = (/** @type {string} */ iid)=>(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    const [{ clsid }] = STANDARD_EFFECTS;
    if (!ole.registry.isRegistered(clsid))
    {
        registerStandardEffects(ole.registry, { guest: guestOf(process) });
    }
    return ole.publish(ole.registry.create(clsid), iid);
};
/** A DSEFFECTDESC of the first effect, in the second argument's memory. */
const chain = (/** @type {any} */ process, /** @type {number} */ _, /** @type {any} */ part)=>{
    const guest = guestOf(process);
    guest.set32s(part(1), [guest.pointerSize === 8 ? 40 : 32, 0]);
    guest.setGuid(part(1) + 8, STANDARD_EFFECTS[0].clsid);
};
const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../../win32/ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);

const INTERFACES = [
    interfaceOf('IDirectSound8', sound, { before: {
        CreateSoundBuffer: (process, _, part)=>describeBuffer(process, part(0), 0) } }),
    interfaceOf('IDirectSoundBuffer8', buffer(CONTROLLED), {
        given: { GetFormat: [[P, 18, P]] }, before: {
            SetFX: chain, GetObjectInPath: async(process, on, part)=>{
                const [description, results] = [40, 4].map(process.allocateFar);
                chain(process, on, ()=>description);
                assert.equal(await process.call(on, slotOf(process, on, 'SetFX'),
                    [1, description, results]) | 0, 0);
                guestOf(process).setGuid(part(0), STANDARD_EFFECTS[0].clsid);
            } } }),
    interfaceOf('IDirectSoundBuffer of the device', buffer(DSBCAPS.PRIMARY), {
        before: { SetFormat: (process, _, part)=>{
            const guest = guestOf(process);
            guest.set16(part(0), 1);
            guest.set16(part(0) + 2, 2);
        } }, only: ['SetFormat'] }),
    interfaceOf('IDirectSoundNotify', buffer(DSBCAPS.CONTROL_NOTIFY, IID.NOTIFY)),
    interfaceOf('IKsPropertySet', describer, { given: {
        Get: [[P, DESCRIPTION_1, P, 0, P, 4096, P]],
        QuerySupport: [[P, DESCRIPTION_1, P]],
    }, before: { Get: deviceSet, QuerySupport: deviceSet } }),
    interfaceOf('IDirectSound3DListener',
        buffer(DSBCAPS.PRIMARY | DSBCAPS.CONTROL_3D, IID.LISTENER)),
    interfaceOf('IDirectSound3DBuffer', buffer(DSBCAPS.CONTROL_3D, IID.PLACED, 1)),
    interfaceOf('IMediaObject', effect(IID.MEDIA_OBJECT), { before: {
        GetInputSizeInfo: typed('SetInputType'),
        GetOutputSizeInfo: typed('SetInputType', 'SetOutputType'),
    } }),
    interfaceOf('IMediaObjectInPlace', effect(IID.IN_PLACE)),
    interfaceOf('IDirectSoundFX', effect(STANDARD_EFFECTS[0].iid)),
];
const of = (/** @type {string} */ one, /** @type {string[]} */ ...names)=>
    names.map(argument=>`${one}.${argument}`);
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries(/** @type {[string, string[]][]} */ ([
    ['a buffer is not part of an aggregate, and a device is initialized once',
        of('IDirectSound8', 'CreateSoundBuffer pUnkOuter', 'Initialize pcGuidDevice')],
    ['known by its whole address: a buffer made here, a block it lent', [
        ...of('IDirectSound8', 'DuplicateSoundBuffer pDSBufferOriginal',
            'DuplicateSoundBuffer ppDSBufferDuplicate'),
        ...of('IDirectSoundBuffer8', 'Unlock pvAudioPtr1', 'Unlock pvAudioPtr2')]],
    ['mixed in software, a buffer has no resources to report on',
        ['IDirectSoundBuffer8.AcquireResources pdwResultCodes']],
    ['a secondary buffer keeps the format it was made with',
        ['IDirectSoundBuffer8.SetFormat pcfxFormat']],
    ['no property of the device is written, and none takes an instance', of('IKsPropertySet',
        'Get pInstanceData', 'Set rguidPropSet', 'Set pInstanceData', 'Set pPropertyData')],
    ['an effect runs only in place and copies no type out, which is said', of('IMediaObject',
        'GetInputType pmt', 'GetOutputType pmt', 'GetInputCurrentType pmt',
        'GetOutputCurrentType pmt', 'GetInputMaxLatency prtMaxLatency', 'ProcessInput pBuffer',
        'ProcessOutput pOutputBuffers', 'ProcessOutput pdwStatus')],
    ['the sound passes through unchanged, which is said', of('IMediaObjectInPlace',
        'Process pData', 'Clone ppMediaObject')],
]).flatMap(([why, which])=>which.map(argument=>[argument, why])));

test('no method of DirectSound cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});
