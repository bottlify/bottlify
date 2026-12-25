/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program is told about the hardware behind a Direct3D or DirectDraw device, from the
 * card the machine is shown with (`win32/devices.js` `VideoCard`).
 */

import { driverVersionWords } from '../../win32/devices.js';

/** @typedef {import('../../win32/devices.js').VideoCard} VideoCard */
/** @typedef {import('../../win32/devices.js').ShaderVersion} ShaderVersion */

/**
 * The identifier's GUID: one per adapter and driver on Windows, and one for
 * this engine here -- a program keeps it to recognise the same hardware next
 * run, and the same engine is the same hardware for that purpose.
 */
export const ADAPTER_GUID = Uint8Array.from([
    0x7a, 0x1b, 0x6c, 0x0d, 0x3e, 0x9f, 0x40, 0x11,
    0x8a, 0x2b, 0x5c, 0x6d, 0x7e, 0x8f, 0x90, 0xa1,
]);

/**
 * The part DDDEVICEIDENTIFIER, D3DADAPTER_IDENTIFIER8 and 9 have in common, from the driver's
 * version on: the version, the vendor, the device, the subsystem, the revision and the GUID.
 *
 * @param {Uint8Array} block  The identifier being written.
 * @param {number} at  Where its driver version is.
 * @param {VideoCard} card
 */
export function writeCard(block, at, card){
    const view = new DataView(block.buffer, block.byteOffset + at);
    const { high, low } = driverVersionWords(card);
    [low, high, card.vendorId, card.deviceId, card.subsystemId, card.revision]
        .forEach((value, index)=>view.setUint32(index * 4, value, true));
    block.set(ADAPTER_GUID, at + 24);
}

/** @param {ShaderVersion} one @param {ShaderVersion} other @returns {ShaderVersion} the older */
const older = (one, other)=>(one.major - other.major || one.minor - other.minor) < 0
    ? one : other;

/**
 * What a card brings to a device: its shader versions, no newer than the interface has, and
 * how its driver behaves where drivers differed. Nothing but the latter for the browser's card,
 * whose shaders are the engine's own.
 *
 * @param {VideoCard} card
 * @param {{ vertex: ShaderVersion, pixel: ShaderVersion }} newest  The interface's.
 * @returns {{ vertexShaderVersion?: ShaderVersion, pixelShaderVersion?: ShaderVersion,
 *     driverFormats?: readonly string[], rectangleBump: boolean }}
 */
export function cardCaps(card, newest){
    return {
        ...card.vertexShader && card.pixelShader ? {
            vertexShaderVersion: older(card.vertexShader, newest.vertex),
            pixelShaderVersion: older(card.pixelShader, newest.pixel),
        } : {},
        ...card.driverFormats ? { driverFormats: card.driverFormats } : {},
        rectangleBump: card.rectangleBump === true,
    };
}
