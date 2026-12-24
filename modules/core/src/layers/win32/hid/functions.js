/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * hid.dll: the HID class driver's user-mode side, on a machine with no HID
 * device but the keyboard and mouse the system owns.
 *
 * A program finds HID devices through SetupAPI with the class GUID this hands
 * out, and the device-interface enumeration finds none, so the calls that act
 * on an open device are reached only with a handle that is no device's: each
 * answers as Windows does for one, FALSE with ERROR_INVALID_HANDLE, and
 * HidP_GetCaps, which takes no handle, rejects data no device parsed.
 */

import { partsOf } from '../../../system/signature.js';


/** GUID_DEVINTERFACE_HID, {4D1E55B2-F16F-11CF-88CB-001111000030}. */
const HID_GUID = Uint8Array.from([
    0xb2, 0x55, 0x1e, 0x4d, 0x6f, 0xf1, 0xcf, 0x11, 0x88, 0xcb, 0x00, 0x11, 0x11, 0x00, 0x00, 0x30,
]);
const ERROR_INVALID_HANDLE = 6;
const HIDP_STATUS_INVALID_PREPARSED_DATA = 0xc0110001;

/**
 * The calls on a device's handle, which no device here has: all that hid.dll exports, as a HID
 * library binds them all at once. SDL's HIDAPI takes hid.dll as missing when one of its names
 * does not resolve, and tries again at every look for a controller - a LoadLibrary, eight
 * GetProcAddress and a FreeLibrary each frame of a game's loading screen.
 */
const ON_DEVICE = Object.freeze([
    'BOOLEAN HidD_GetAttributes(HANDLE, PHIDD_ATTRIBUTES)',
    'BOOLEAN HidD_GetPreparsedData(HANDLE, PHIDP_PREPARSED_DATA *)',
    'BOOLEAN HidD_GetProductString(HANDLE, PVOID, ULONG)',
    'BOOLEAN HidD_GetManufacturerString(HANDLE, PVOID, ULONG)',
    'BOOLEAN HidD_GetSerialNumberString(HANDLE, PVOID, ULONG)',
    'BOOLEAN HidD_GetFeature(HANDLE, PVOID, ULONG)',
    'BOOLEAN HidD_SetFeature(HANDLE, PVOID, ULONG)',
    'BOOLEAN HidD_GetIndexedString(HANDLE, ULONG StringIndex, PVOID, ULONG)',
    'BOOLEAN HidD_GetPhysicalDescriptor(HANDLE, PVOID, ULONG)',
    'BOOLEAN HidD_GetInputReport(HANDLE, PVOID, ULONG)',
    'BOOLEAN HidD_SetOutputReport(HANDLE, PVOID, ULONG)',
    'BOOLEAN HidD_GetNumInputBuffers(HANDLE, PULONG)',
    'BOOLEAN HidD_SetNumInputBuffers(HANDLE, ULONG)',
    'BOOLEAN HidD_FlushQueue(HANDLE)',
]);

/**
 * @param {{ guest: import('../common/guest.js').Guest,
 *           setLastError: (code: number) => void }} host
 * @returns {Record<string, { sig: string, handler: (...args: any[]) => any }>}
 */
export function createHidFunctions(host){
    const noDevice = ()=>{
        host.setLastError(ERROR_INVALID_HANDLE);
        return 0;
    };

    return {
        HidD_GetHidGuid: {
            sig: 'void HidD_GetHidGuid(LPGUID HidGuid)',
            /** @param {number[]} args */
            handler: ([guid])=>{
                if (guid !== 0)
                {
                    host.guest.setBytes(guid, HID_GUID);
                }
                return 0;
            },
        },

        /** None was ever handed out */
        HidD_FreePreparsedData: {
            sig: 'BOOLEAN HidD_FreePreparsedData(PHIDP_PREPARSED_DATA)',
            handler: ()=>0,
        },

        ...Object.fromEntries(ON_DEVICE.map(sig=>[partsOf(sig).name, { sig, handler: noDevice }])),

        HidP_GetCaps: {
            sig: 'NTSTATUS HidP_GetCaps(PHIDP_PREPARSED_DATA, PHIDP_CAPS)',
            handler: ()=>HIDP_STATUS_INVALID_PREPARSED_DATA,
        },
    };
}
