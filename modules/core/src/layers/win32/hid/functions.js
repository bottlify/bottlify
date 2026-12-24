/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * hid.dll: the HID class driver's user-mode side, on a machine with no HID device but the
 * keyboard and mouse the system owns. Enumeration finds none, so a call on an open device has
 * a handle that is none's: each fails as on Windows, FALSE with ERROR_INVALID_HANDLE. The
 * parser's (HidP_*) take what a device's description was parsed into, and refuse anything
 * else before they look at the rest.
 */

import { signed } from '../../../system/signature.js';

/** GUID_DEVINTERFACE_HID, {4D1E55B2-F16F-11CF-88CB-001111000030}. */
const HID_GUID = Uint8Array.from([
    0xb2, 0x55, 0x1e, 0x4d, 0x6f, 0xf1, 0xcf, 0x11, 0x88, 0xcb, 0x00, 0x11, 0x11, 0x00, 0x00, 0x30,
]);
const ERROR_INVALID_HANDLE = 6;
const HIDP_STATUS_INVALID_PREPARSED_DATA = 0xc0110001;

/** What the parser's calls end with, name a value by, and name a page's buttons by. */
const REPORT = 'PVOID PreparsedData, PVOID Report, ULONG ReportLength';
const USAGE = 'DWORD ReportType, USHORT UsagePage, USHORT LinkCollection, USHORT Usage';
const USAGES = 'DWORD ReportType, USHORT UsagePage, USHORT LinkCollection, PVOID UsageList, '
    + 'PULONG UsageLength';

/**
 * @param {{ guest: import('../common/guest.js').Guest,
 *           setLastError: (code: number) => void }} host
 */
export function createHidFunctions(host){
    /** @param {number} argBytes */
    const noDevice = argBytes=>({
        argBytes,
        handler: ()=>{
            host.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        },
    });

    /** A call of the parser, over data no device parsed. @param {string} sig */
    const unparsed = sig=>({ sig, handler: ()=>HIDP_STATUS_INVALID_PREPARSED_DATA });
    /** A count of the parser's, a ULONG and no status: none. @param {string} sig */
    const none = sig=>({ sig, handler: ()=>0 });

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

        HidD_GetAttributes: signed(
            'BOOLEAN HidD_GetAttributes(HANDLE, PHIDD_ATTRIBUTES)',
            noDevice(8)),
        HidD_GetPreparsedData: signed(
            'BOOLEAN HidD_GetPreparsedData(HANDLE, '
                + 'PHIDP_PREPARSED_DATA *)',
            noDevice(8)),
        /** None was ever handed out */
        HidD_FreePreparsedData: {
            sig: 'BOOLEAN HidD_FreePreparsedData(PHIDP_PREPARSED_DATA)',
            handler: ()=>0,
        },
        HidD_GetProductString: signed(
            'BOOLEAN HidD_GetProductString(HANDLE, PVOID, ULONG)',
            noDevice(12)),
        HidD_GetManufacturerString: signed(
            'BOOLEAN HidD_GetManufacturerString(HANDLE, '
                + 'PVOID, ULONG)',
            noDevice(12)),
        HidD_GetSerialNumberString: signed(
            'BOOLEAN HidD_GetSerialNumberString(HANDLE, '
                + 'PVOID, ULONG)',
            noDevice(12)),
        HidD_GetFeature: signed('BOOLEAN HidD_GetFeature(HANDLE, PVOID, ULONG)', noDevice(12)),
        HidD_SetFeature: signed('BOOLEAN HidD_SetFeature(HANDLE, PVOID, ULONG)', noDevice(12)),
        // The rest of what hid.dll exports and a HID library binds all at once: SDL's
        // HIDAPI takes hid.dll as missing when one of its names does not resolve, and
        // tries again at every look for a controller - a LoadLibrary, eight
        // GetProcAddress and a FreeLibrary each frame of a game's loading screen.
        HidD_GetIndexedString: signed(
            'BOOLEAN HidD_GetIndexedString(HANDLE, '
                + 'ULONG StringIndex, PVOID, ULONG)',
            noDevice(16)),
        HidD_GetPhysicalDescriptor: signed(
            'BOOLEAN HidD_GetPhysicalDescriptor(HANDLE, '
                + 'PVOID, ULONG)',
            noDevice(12)),
        HidD_GetInputReport: signed(
            'BOOLEAN HidD_GetInputReport(HANDLE, PVOID, ULONG)',
            noDevice(12)),
        HidD_SetOutputReport: signed(
            'BOOLEAN HidD_SetOutputReport(HANDLE, PVOID, ULONG)',
            noDevice(12)),
        HidD_GetNumInputBuffers: signed(
            'BOOLEAN HidD_GetNumInputBuffers(HANDLE, PULONG)',
            noDevice(8)),
        HidD_SetNumInputBuffers: signed(
            'BOOLEAN HidD_SetNumInputBuffers(HANDLE, ULONG)',
            noDevice(8)),
        HidD_FlushQueue: signed('BOOLEAN HidD_FlushQueue(HANDLE)', noDevice(4)),

        HidD_GetConfiguration: signed(
            'BOOLEAN HidD_GetConfiguration(HANDLE, PVOID, ULONG)', noDevice(12)),
        HidD_SetConfiguration: signed(
            'BOOLEAN HidD_SetConfiguration(HANDLE, PVOID, ULONG)', noDevice(12)),
        HidD_GetMsGenreDescriptor: signed(
            'BOOLEAN HidD_GetMsGenreDescriptor(HANDLE, PVOID, ULONG)', noDevice(12)),

        HidP_GetCaps: unparsed('NTSTATUS HidP_GetCaps(PVOID PreparsedData, PVOID Capabilities)'),
        HidP_GetLinkCollectionNodes: unparsed('NTSTATUS HidP_GetLinkCollectionNodes('
            + 'PVOID Nodes, PULONG Length, PVOID PreparsedData)'),
        HidP_GetButtonCaps: unparsed('NTSTATUS HidP_GetButtonCaps(DWORD ReportType, '
            + 'PVOID ButtonCaps, PUSHORT Length, PVOID PreparsedData)'),
        HidP_GetSpecificButtonCaps: unparsed('NTSTATUS HidP_GetSpecificButtonCaps('
            + `${USAGE}, PVOID ButtonCaps, PUSHORT Length, PVOID PreparsedData)`),
        HidP_GetValueCaps: unparsed('NTSTATUS HidP_GetValueCaps(DWORD ReportType, '
            + 'PVOID ValueCaps, PUSHORT Length, PVOID PreparsedData)'),
        HidP_GetSpecificValueCaps: unparsed('NTSTATUS HidP_GetSpecificValueCaps('
            + `${USAGE}, PVOID ValueCaps, PUSHORT Length, PVOID PreparsedData)`),
        HidP_GetExtendedAttributes: unparsed('NTSTATUS HidP_GetExtendedAttributes('
            + 'DWORD ReportType, USHORT DataIndex, PVOID PreparsedData, PVOID Attributes, '
            + 'PULONG LengthAttributes)'),
        HidP_InitializeReportForID: unparsed('NTSTATUS HidP_InitializeReportForID('
            + `DWORD ReportType, UCHAR ReportID, ${REPORT})`),
        HidP_GetData: unparsed('NTSTATUS HidP_GetData(DWORD ReportType, PVOID DataList, '
            + `PULONG DataLength, ${REPORT})`),
        HidP_SetData: unparsed('NTSTATUS HidP_SetData(DWORD ReportType, PVOID DataList, '
            + `PULONG DataLength, ${REPORT})`),
        HidP_GetUsages: unparsed(`NTSTATUS HidP_GetUsages(${USAGES}, ${REPORT})`),
        HidP_SetUsages: unparsed(`NTSTATUS HidP_SetUsages(${USAGES}, ${REPORT})`),
        HidP_UnsetUsages: unparsed(`NTSTATUS HidP_UnsetUsages(${USAGES}, ${REPORT})`),
        HidP_GetUsagesEx: unparsed('NTSTATUS HidP_GetUsagesEx(DWORD ReportType, '
            + `USHORT LinkCollection, PVOID ButtonList, PULONG UsageLength, ${REPORT})`),
        HidP_GetUsageValue: unparsed(
            `NTSTATUS HidP_GetUsageValue(${USAGE}, PULONG UsageValue, ${REPORT})`),
        HidP_SetUsageValue: unparsed(
            `NTSTATUS HidP_SetUsageValue(${USAGE}, ULONG UsageValue, ${REPORT})`),
        HidP_GetScaledUsageValue: unparsed(
            `NTSTATUS HidP_GetScaledUsageValue(${USAGE}, PLONG UsageValue, ${REPORT})`),
        HidP_SetScaledUsageValue: unparsed(
            `NTSTATUS HidP_SetScaledUsageValue(${USAGE}, LONG UsageValue, ${REPORT})`),
        HidP_GetUsageValueArray: unparsed(`NTSTATUS HidP_GetUsageValueArray(${USAGE}, `
            + `PVOID UsageValue, USHORT UsageValueByteLength, ${REPORT})`),
        HidP_SetUsageValueArray: unparsed(`NTSTATUS HidP_SetUsageValueArray(${USAGE}, `
            + `PVOID UsageValue, USHORT UsageValueByteLength, ${REPORT})`),
        HidP_MaxDataListLength: none(
            'ULONG HidP_MaxDataListLength(DWORD ReportType, PVOID PreparsedData)'),
        HidP_MaxUsageListLength: none('ULONG HidP_MaxUsageListLength(DWORD ReportType, '
            + 'USHORT UsagePage, PVOID PreparsedData)'),
    };
}
