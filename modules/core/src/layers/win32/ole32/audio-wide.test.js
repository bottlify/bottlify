/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The audio endpoint, its clients and their services with every address past 4 GiB: no method
 * cuts one or takes it for null, and a property and a mix format are read where they are.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { VARIANT } from '../common/variant.js';
import { CLSID_MMDEVICE_ENUMERATOR, IID_IMMDEVICE_ENUMERATOR, registerMmDevApiClasses }
    from './mmdevapi.js';
import { guestOf, methodsOf, oleEnv, slotOf } from './wide-ole.fixture.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(word: number) => number} Part  an argument's memory */

const P = null;
const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const IID = {
    CLIENT: '{1CB9AD4C-DBFA-4C32-B178-C2F568A703B2}',
    MANAGER: '{BFA971F1-4D5E-40BB-935E-967039BFBEE4}',
    MANAGER_2: '{77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F}',
    ENDPOINT_VOLUME: '{5CDF2C82-841E-4546-9722-0CF74078229A}',
    RENDER: '{F294ACFC-3146-4483-A7BF-ADDCA7C260E2}',
    CLOCK: '{CD63314F-3FBA-4A1B-812C-EF96358728E7}',
    VOLUME: '{87CE5498-68D6-44E5-9215-6DA47EF883D8}',
    STREAM_VOLUME: '{93014887-242D-4068-8A15-CF5E93B90FE3}',
    CHANNELS: '{1C158861-B533-4B30-B1CF-E853E51C59B8}',
    CONTROL: '{F4B1A599-7266-4319-A8CA-E70ACB11E8CD}',
};

/**
 * What a method writes through its last argument.
 *
 * @param {WideProcess} process @param {number} pointer @param {string} name
 * @param {number[]} args
 */
const ask = async(process, pointer, name, ...args)=>{
    const guest = guestOf(process);
    const out = process.allocateFar(8);
    const hr = (await process.call(pointer, slotOf(process, pointer, name), [...args, out])) | 0;
    assert.equal(hr, 0, name);
    return guest.ptr(out);
};
/** @param {WideProcess} process @param {string} text */
const guid = (process, text)=>{
    const at = process.allocateFar(16);
    guestOf(process).setGuid(at, text);
    return at;
};
const enumerator = (/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    if (!ole.registry.isRegistered(CLSID_MMDEVICE_ENUMERATOR))
    {
        registerMmDevApiClasses({ ...ole, now: ()=>1000 });
    }
    return ole.publish(ole.registry.create(CLSID_MMDEVICE_ENUMERATOR), IID_IMMDEVICE_ENUMERATOR);
};
const device = async(/** @type {WideProcess} */ process)=>
    ask(process, await enumerator(process), 'GetDefaultAudioEndpoint', 0, 0);
const activated = (/** @type {string} */ iid)=>async(/** @type {WideProcess} */ process)=>
    ask(process, await device(process), 'Activate', guid(process, iid), 1, 0);
const client = activated(IID.CLIENT);
/** A client playing the format the engine mixes in. */
const playing = async(/** @type {WideProcess} */ process)=>{
    const made = await client(process);
    const format = await ask(process, made, 'GetMixFormat');
    assert.equal((await process.call(made, slotOf(process, made, 'Initialize'),
        [0, 0, 5000000, 0, 0, 0, format, 0])) | 0, 0);
    return made;
};
/** The format the engine mixes in, in the argument's memory. @param {number} word */
const mixFormatAt = word=>async(/** @type {WideProcess} */ process,
    /** @type {number} */ made, /** @type {Part} */ part)=>
    guestOf(process).copy(part(word), await ask(process, made, 'GetMixFormat'), 40);
const service = (/** @type {string} */ iid)=>async(/** @type {WideProcess} */ process)=>
    ask(process, await playing(process), 'GetService', guid(process, iid));

const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('./wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);

const INTERFACES = [
    interfaceOf('IMMDeviceEnumerator', enumerator),
    interfaceOf('IMMDevice', device),
    interfaceOf('IAudioEndpointVolume', activated(IID.ENDPOINT_VOLUME)),
    interfaceOf('IAudioSessionManager', activated(IID.MANAGER)),
    interfaceOf('IAudioSessionManager2', activated(IID.MANAGER_2)),
    interfaceOf('IAudioSessionEnumerator', async process=>
        ask(process, await activated(IID.MANAGER_2)(process), 'GetSessionEnumerator')),
    interfaceOf('IPropertyStore', async process=>
        ask(process, await device(process), 'OpenPropertyStore', 0)),
    interfaceOf('IMMDeviceCollection', async process=>
        ask(process, await enumerator(process), 'EnumAudioEndpoints', 0, 1)),
    interfaceOf('IAudioClient', client, { before: { Initialize: mixFormatAt(4) },
        only: ['Initialize', 'IsFormatSupported', 'GetMixFormat', 'GetDevicePeriod'] }),
    interfaceOf('IAudioClient that plays', playing, { only: ['GetBufferSize', 'GetStreamLatency',
        'GetCurrentPadding', 'GetService'] }),
    interfaceOf('IAudioRenderClient', service(IID.RENDER)),
    interfaceOf('IAudioClock', service(IID.CLOCK)),
    interfaceOf('ISimpleAudioVolume', service(IID.VOLUME)),
    interfaceOf('IAudioStreamVolume', service(IID.STREAM_VOLUME), { given: {
        SetAllVolumes: [[2, P]], GetAllVolumes: [[2, P]],
    } }),
    interfaceOf('IChannelAudioVolume', service(IID.CHANNELS), { given: {
        SetAllVolumes: [[2, P, P]], GetAllVolumes: [[2, P]],
    } }),
    interfaceOf('IAudioSessionControl', service(IID.CONTROL)),
];
const of = (/** @type {string} */ one, /** @type {string[]} */ ...names)=>
    names.map(argument=>`${one}.${argument}`);
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries(/** @type {[string, string[]][]} */ ([
    ['no change is told to a listener, so no context goes with one', [
        ...of('IAudioEndpointVolume', 'SetMasterVolumeLevel pguidEventContext',
            'SetMasterVolumeLevelScalar pguidEventContext', 'SetChannelVolumeLevel LPCGUID',
            'SetChannelVolumeLevelScalar LPCGUID', 'SetMute LPCGUID',
            'VolumeStepUp pguidEventContext', 'VolumeStepDown pguidEventContext'),
        ...of('ISimpleAudioVolume', 'SetMasterVolume EventContext', 'SetMute EventContext'),
        ...of('IChannelAudioVolume', 'SetChannelVolume EventContext',
            'SetAllVolumes EventContext'),
        ...of('IAudioSessionControl', 'SetDisplayName EventContext', 'SetIconPath EventContext',
            'SetGroupingParam EventContext')]],
    ['a listener is known by its whole address and not called', [
        ...of('IMMDeviceEnumerator', 'RegisterEndpointNotificationCallback pClient',
            'UnregisterEndpointNotificationCallback pClient'),
        ...of('IAudioEndpointVolume', 'RegisterControlChangeNotify pNotify',
            'UnregisterControlChangeNotify pNotify'),
        ...of('IAudioSessionControl', 'RegisterAudioSessionNotification NewNotifications',
            'UnregisterAudioSessionNotification NewNotifications'),
        ...of('IAudioSessionManager2', 'RegisterSessionNotification SessionNotification',
            'UnregisterSessionNotification SessionNotification',
            'RegisterDuckNotification sessionID',
            'RegisterDuckNotification duckNotification',
            'UnregisterDuckNotification duckNotification')]],
    ['the endpoint takes no activation parameters', ['IMMDevice.Activate pActivationParams']],
    ['the store is read-only', of('IPropertyStore', 'SetValue key', 'SetValue propvar')],
]).flatMap(([why, which])=>which.map(argument=>[argument, why])));

test('no audio method cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s audio pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    test(`an endpoint's name and format are read where the property says, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const PV = VARIANT.at(width);
            const store = await ask(process, await device(process), 'OpenPropertyStore', 0);
            const [key, value] = [process.allocateFar(20), process.allocateFar(PV.SIZE)];
            const read = async(/** @type {string} */ format, /** @type {number} */ id)=>{
                guest.setGuid(key, format);
                guest.set32(key + 16, id);
                guest.fill(value, 0xee, PV.SIZE);
                assert.equal((await process.call(store, slotOf(process, store, 'GetValue'),
                    [key, value])) | 0, 0);
                return guest.u16(value);
            };
            const [VT_LPWSTR, VT_BLOB] = [31, 65];
            assert.equal(await read('{A45C254E-DF1C-4EFD-8020-67D146A850E0}', 14), VT_LPWSTR);
            assert.match(guest.wstr(guest.ptr(value + PV.pvRecord), 256), /^Speakers \(/);
            assert.equal(await read('{F19F064D-082C-4E27-BC73-6882A1BB8E4C}', 0), VT_BLOB);
            assert.equal(guest.u32(value + PV.cElems), 40);
            assert.equal(guest.u16(guest.ptr(value + PV.pElems)), 0xfffe);
            process.end();
        });

    test(`an endpoint is another library's object at its whole address, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const { ole } = oleEnv(process);
            const object = process.allocateFar(16);
            /** @type {number[]} */
            const called = [];
            registerMmDevApiClasses({ ...ole,
                createInstance: (_, _iid, out)=>{
                    guest.setPtr(out, object);
                    return 0;
                },
                callMethod: pointer=>{
                    called.push(pointer);
                    return 0;
                } });
            const DIRECT_SOUND_8 = '{C50A7E93-F395-4834-9EF6-7FA99DE50966}';
            assert.equal(await activated(DIRECT_SOUND_8)(process), object);
            assert.deepEqual(called, [object], 'its Initialize');
            process.end();
        });
}
