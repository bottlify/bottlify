/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { partsOf } from '../../../system/signature.js';

/**
 * dxva2 - here, the monitor configuration API it carries: the physical
 * monitors behind a display monitor, and their settings over DDC/CI.
 *
 * The one display monitor is one physical monitor, a "Generic PnP Monitor".
 * It has no I2C bus to talk DDC/CI over - the page is no panel a program can
 * dim - so every query of its settings and every change fails as Windows
 * fails it for such a monitor, with ERROR_GRAPHICS_I2C_ERROR_TRANSMITTING_DATA.
 * A system-information tool asks them and reports what it could not read.
 */

const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_GRAPHICS_I2C_ERROR_TRANSMITTING_DATA = 0xc0262582;

/** PHYSICAL_MONITOR: a HANDLE and a description of 128 WCHARs. */
const PHYSICAL_MONITOR = struct([['hPhysicalMonitor', 'ptr'],
    ['szPhysicalMonitorDescription', 'u16', 128]], { pack: 1 });
const DESCRIPTION = 'Generic PnP Monitor';

/**
 * @typedef {Object} Dxva2Host
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(monitor: number) => boolean} isMonitor  An HMONITOR this session handed out.
 */

/**
 * The monitor configuration calls that talk to the monitor: each takes the
 * physical monitor first.
 */
const DDC_CALLS = Object.freeze([
    'BOOL GetMonitorCapabilities(HANDLE hMonitor, LPDWORD pdwMonitorCapabilities, '
        + 'LPDWORD pdwSupportedColorTemperatures)',
    'BOOL GetMonitorBrightness(HANDLE hMonitor, LPDWORD pdwMinimumBrightness, '
        + 'LPDWORD pdwCurrentBrightness, LPDWORD pdwMaximumBrightness)',
    'BOOL GetMonitorContrast(HANDLE hMonitor, LPDWORD pdwMinimumContrast, '
        + 'LPDWORD pdwCurrentContrast, LPDWORD pdwMaximumContrast)',
    'BOOL GetMonitorColorTemperature(HANDLE hMonitor, '
        + 'LPMC_COLOR_TEMPERATURE pctCurrentColorTemperature)',
    'BOOL GetMonitorTechnologyType(HANDLE hMonitor, '
        + 'LPMC_DISPLAY_TECHNOLOGY_TYPE pdtyDisplayTechnologyType)',
    'BOOL GetMonitorRedGreenOrBlueDrive(HANDLE hMonitor, MC_DRIVE_TYPE dtDriveType, '
        + 'LPDWORD pdwMinimumDrive, LPDWORD pdwCurrentDrive, LPDWORD pdwMaximumDrive)',
    'BOOL GetMonitorRedGreenOrBlueGain(HANDLE hMonitor, MC_GAIN_TYPE gtGainType, '
        + 'LPDWORD pdwMinimumGain, LPDWORD pdwCurrentGain, LPDWORD pdwMaximumGain)',
    'BOOL GetMonitorDisplayAreaSize(HANDLE hMonitor, MC_SIZE_TYPE stSizeType, '
        + 'LPDWORD pdwMinimumWidthOrHeight, LPDWORD pdwCurrentWidthOrHeight, '
        + 'LPDWORD pdwMaximumWidthOrHeight)',
    'BOOL GetMonitorDisplayAreaPosition(HANDLE hMonitor, MC_POSITION_TYPE ptPositionType, '
        + 'LPDWORD pdwMinimumPosition, LPDWORD pdwCurrentPosition, LPDWORD pdwMaximumPosition)',
    'BOOL SetMonitorBrightness(HANDLE hMonitor, DWORD dwNewBrightness)',
    'BOOL SetMonitorContrast(HANDLE hMonitor, DWORD dwNewContrast)',
    'BOOL SetMonitorColorTemperature(HANDLE hMonitor, '
        + 'MC_COLOR_TEMPERATURE ctCurrentColorTemperature)',
    'BOOL SetMonitorRedGreenOrBlueDrive(HANDLE hMonitor, MC_DRIVE_TYPE dtDriveType, '
        + 'DWORD dwNewDrive)',
    'BOOL SetMonitorRedGreenOrBlueGain(HANDLE hMonitor, MC_GAIN_TYPE gtGainType, '
        + 'DWORD dwNewGain)',
    'BOOL SetMonitorDisplayAreaSize(HANDLE hMonitor, MC_SIZE_TYPE stSizeType, '
        + 'DWORD dwNewDisplayAreaWidthOrHeight)',
    'BOOL SetMonitorDisplayAreaPosition(HANDLE hMonitor, MC_POSITION_TYPE ptPositionType, '
        + 'DWORD dwNewPosition)',
    'BOOL DegaussMonitor(HANDLE hMonitor)',
    'BOOL RestoreMonitorFactoryDefaults(HANDLE hMonitor)',
    'BOOL RestoreMonitorFactoryColorDefaults(HANDLE hMonitor)',
    'BOOL SaveCurrentMonitorSettings(HANDLE hMonitor)',
    'BOOL GetCapabilitiesStringLength(HANDLE hMonitor, '
        + 'LPDWORD pdwCapabilitiesStringLengthInCharacters)',
    'BOOL CapabilitiesRequestAndCapabilitiesReply(HANDLE hMonitor, '
        + 'LPSTR pszASCIICapabilitiesString, DWORD dwCapabilitiesStringLengthInCharacters)',
    'BOOL GetVCPFeatureAndVCPFeatureReply(HANDLE hMonitor, BYTE bVCPCode, '
        + 'LPMC_VCP_CODE_TYPE pvct, LPDWORD pdwCurrentValue, LPDWORD pdwMaximumValue)',
    'BOOL SetVCPFeature(HANDLE hMonitor, BYTE bVCPCode, DWORD dwNewValue)',
    'BOOL SaveCurrentSettings(HANDLE hMonitor)',
    'BOOL GetTimingReport(HANDLE hMonitor, LPMC_TIMING_REPORT pmtrMonitorTimingReport)',
]);

/** @param {Dxva2Host} host */
export function createDxva2Functions(host){
    /** The physical monitor handles handed out and not destroyed. */
    const open = new Set();
    let next = 0;

    /** @param {number} code */
    const fail = code=>{
        host.setLastError(code);
        return 0;
    };
    const { guest } = host;
    const MONITOR = PHYSICAL_MONITOR.at(guest.pointerSize);

    /** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => number }>} */
    const table = {
        /** One. */
        GetNumberOfPhysicalMonitorsFromHMONITOR: {
            sig: 'BOOL GetNumberOfPhysicalMonitorsFromHMONITOR(HMONITOR, LPDWORD)',
            handler: ([monitor, out])=>{
                if (!host.isMonitor(monitor >>> 0))
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                if (!out)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                guest.set32(out, 1);
                return 1;
            },
        },

        /**
         * The array must hold exactly the count asked before; each entry is a
         * new handle the caller destroys.
         */
        GetPhysicalMonitorsFromHMONITOR: {
            sig: 'BOOL GetPhysicalMonitorsFromHMONITOR(HMONITOR, '
                + 'DWORD dwPhysicalMonitorArraySize, LPPHYSICAL_MONITOR pPhysicalMonitorArray)',
            handler: ([monitor, count, array])=>{
                if (!host.isMonitor(monitor >>> 0))
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                if ((count >>> 0) !== 1 || !array)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                next += 1;
                open.add(next);
                guest.fill(array, 0, MONITOR.SIZE);
                guest.setPtr(array + MONITOR.hPhysicalMonitor, next);
                guest.writeWide(array + MONITOR.szPhysicalMonitorDescription, DESCRIPTION);
                return 1;
            },
        },

        DestroyPhysicalMonitor: {
            sig: 'BOOL DestroyPhysicalMonitor(HANDLE hMonitor)',
            handler: ([handle])=>(open.delete(handle) ? 1 : fail(ERROR_INVALID_HANDLE)),
        },

        DestroyPhysicalMonitors: {
            sig: 'BOOL DestroyPhysicalMonitors(DWORD dwPhysicalMonitorArraySize, '
                + 'LPPHYSICAL_MONITOR)',
            handler: ([count, array])=>{
                if ((count >>> 0) !== 0 && !array)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                let all = true;
                for (let index = 0; index < (count >>> 0); index++)
                {
                    all = open.delete(guest.ptr(array + index * MONITOR.SIZE
                        + MONITOR.hPhysicalMonitor)) && all;
                }
                return all ? 1 : fail(ERROR_INVALID_HANDLE);
            },
        },
    };

    for (const sig of DDC_CALLS)
    {
        table[partsOf(sig).name] = {
            sig,
            handler: ([handle])=>fail(open.has(handle)
                ? ERROR_GRAPHICS_I2C_ERROR_TRANSMITTING_DATA : ERROR_INVALID_HANDLE),
        };
    }
    return table;
}
