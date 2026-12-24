/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createNetbiosFunctions, createSensFunctions, createSessionNotificationFunctions,
    createTelephonyFunctions }
    from './functions.js';
import { argBytesOf } from '../../../system/signature.js';

const NCB = 0x100;
const LANA = 0x200;
const OUT = 0x300;
const COUNT = 0x304;

/** @param {4 | 8} [pointerSize] */
function setup(pointerSize = 4){
    const bytes = new Uint8Array(0x400);
    /** @type {number[]} */
    const errors = [];
    const host = {
        guest: guestOver(bytes, pointerSize),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
    };
    const view = new DataView(bytes.buffer);
    return { bytes, view, errors, host };
}

test('NetBIOS enumerates no adapters and refuses a command on one', ()=>{
    const { bytes, view, host } = setup();
    const { Netbios } = createNetbiosFunctions(host);
    bytes[NCB] = 0x37;
    view.setUint32(NCB + 4, LANA, true);
    view.setUint16(NCB + 8, 255, true);
    bytes[LANA] = 7;
    assert.equal(Netbios.handler([NCB]), 0);
    assert.equal(bytes[LANA], 0, 'LANA_ENUM.length');
    view.setUint16(NCB + 8, 0, true);
    assert.equal(Netbios.handler([NCB]), 0x01, 'no room for the list');
    bytes[NCB] = 0x32 | 0x80;
    assert.equal(Netbios.handler([NCB]), 0x23);
    assert.equal(bytes[NCB + 1], 0x23, 'ncb_retcode');
    assert.equal(bytes[NCB + 49], 0x23, 'ncb_cmd_cplt');
    assert.equal(argBytesOf(Netbios), 4);
});

test('TAPI initialises with no line devices and refuses every device and line', ()=>{
    const { view, host } = setup();
    const tapi = createTelephonyFunctions(host);
    view.setUint32(COUNT, 9, true);
    assert.equal(tapi.lineInitialize.handler([OUT, 0, 0, 0, COUNT]), 0);
    const app = view.getUint32(OUT, true);
    assert.notEqual(app, 0);
    assert.equal(view.getUint32(COUNT, true), 0);
    assert.equal(tapi.lineNegotiateAPIVersion.handler([app, 0, 0x10003, 0x20000, OUT, 0]),
        0x80000002);
    assert.equal(tapi.lineOpen.handler([app, 0]), 0x80000002);
    assert.equal(tapi.lineGetDevCaps.handler([app + 1, 0]), 0x80000015);
    assert.equal(tapi.lineClose.handler(), 0x8000002b);
    assert.equal(tapi.lineAnswer.handler(), 0x80000018);
    assert.equal(tapi.lineShutdown.handler([app]), 0);
    assert.equal(tapi.lineShutdown.handler([app]), 0x80000015, 'shut down already');
    assert.equal(tapi.lineInitialize.handler([0, 0, 0, 0, COUNT]), 0x80000035);
    assert.deepEqual(Object.fromEntries(Object.entries(tapi).map(([k, v])=>[k, argBytesOf(v)])), {
        lineInitialize: 20, lineShutdown: 4, lineNegotiateAPIVersion: 24, lineGetDevCaps: 20,
        lineOpen: 36, lineClose: 4, lineMakeCall: 20, lineGetID: 24, lineAnswer: 12 });
});

test('the network is not alive, and that is not an error', ()=>{
    const { errors, host } = setup();
    const { IsNetworkAlive } = createSensFunctions(host);
    assert.equal(IsNetworkAlive.handler(), 0);
    assert.deepEqual(errors, [0]);
});

test('no destination is reachable, and one not named is a wrong argument', ()=>{
    const { host, errors } = setup();
    const sens = createSensFunctions(host);
    for (const name of /** @type {const} */ (['IsDestinationReachableA', 'IsDestinationReachableW']))
    {
        assert.equal(sens[name].handler([OUT, 0]), 0);
        assert.equal(errors.at(-1), 0);
        assert.equal(sens[name].handler([0, 0]), 0);
        assert.equal(errors.at(-1), 87);
    }
});

test('a window registered for session changes is kept, and none ever comes', ()=>{
    const fns = createSessionNotificationFunctions();
    assert.equal(argBytesOf(fns.WTSRegisterSessionNotification), 8);
    assert.equal(fns.WTSRegisterSessionNotification.handler(), 1);
    assert.equal(fns.WTSUnRegisterSessionNotification.handler(), 1);
});

test('in a 64-bit process the NCB is read at its width: ncb_buffer at 8, ncb_cmd_cplt at 65', ()=>{
    const { bytes, view, host } = setup(8);
    const { Netbios } = createNetbiosFunctions(host);
    bytes[NCB] = 0x37;
    view.setBigUint64(NCB + 8, BigInt(LANA), true);
    view.setUint16(NCB + 16, 255, true);
    bytes[LANA] = 7;
    assert.equal(Netbios.handler([NCB]), 0);
    assert.equal(bytes[LANA], 0, 'LANA_ENUM.length, through ncb_buffer');
    bytes[NCB] = 0x32;
    assert.equal(Netbios.handler([NCB]), 0x23);
    assert.equal(bytes[NCB + 65], 0x23, 'ncb_cmd_cplt');
});
