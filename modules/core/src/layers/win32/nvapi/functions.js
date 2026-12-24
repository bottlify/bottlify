/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * nvapi.dll and nvapi64.dll, NVIDIA's driver interface: the library a program links for it finds
 * each function by its id through nvapi_QueryInterface. Here are the ones a program asks first -
 * the GPUs, a GPU's name, the driver's version, whether several draw in turn - answered from the
 * machine's one card (`devices.js`). An id it does not have is absent, as in a driver older than
 * the program, and said once.
 */

import { struct } from '../../../system/layout.js';
import { VIDEO_ADAPTER_NAME, driverVersionWords } from '../devices.js';

const NVAPI_OK = 0;
const NVAPI_INVALID_ARGUMENT = -5;
const NVAPI_INCOMPATIBLE_STRUCT_VERSION = -9;
const NVAPI_EXPECTED_PHYSICAL_GPU_HANDLE = -101;

/** NvAPI_ShortString's length, its terminator included. */
const SHORT_STRING = 64;
/** The one GPU, as a handle a program only hands back. */
const GPU = 0x100;

/** Nothing of a driver's branch is told: the version names the driver. */
const BRANCH = '';

const DISPLAY_DRIVER_VERSION = struct([['version', 'u32'], ['drvVersion', 'u32'],
    ['bldChangeListNum', 'u32'], ['szBuildBranchString', 'u8', SHORT_STRING],
    ['szAdapterString', 'u8', SHORT_STRING]]).at(4);
const SLI_STATE_1 = struct([['version', 'u32'], ['maxNumAFRGroups', 'u32'],
    ['numAFRGroups', 'u32'], ['currentAFRIndex', 'u32'], ['nextFrameAFRIndex', 'u32'],
    ['previousFrameAFRIndex', 'u32'], ['bIsCurAFRGroupNew', 'u32']]).at(4);
/** The second version adds how many GPUs share a headset's eyes: none. */
const SLI_STATE_2_SIZE = SLI_STATE_1.SIZE + 4;

/** MAKE_NVAPI_VERSION. @param {number} size @param {number} version */
const structVersion = (size, version)=>size | version << 16;

/**
 * The version as NVIDIA counts its drivers, a hundredfold: the file version's last five digits,
 * 6.14.10.8443 being 84.43 and 8.17.12.7061 being 270.61.
 *
 * @param {import('../devices.js').VideoCard} card
 */
const releaseOf = card=>{
    const { low } = driverVersionWords(card);
    return (low >>> 16) % 10 * 10000 + (low & 0xffff) % 10000;
};

/**
 * @param {Object} host
 * @param {import('../common/guest.js').Guest} host.guest
 * @param {import('../devices.js').VideoCard} host.card  An NVIDIA one.
 * @param {(name: string) => number} host.addressOf  Where one of these functions is.
 * @param {(api: string, detail: string) => void} [host.divergence]
 * @returns {Record<string, { sig: string, convention: 'cdecl',
 *     handler: (args: number[]) => number }>}
 */
export function createNvapiFunctions({ guest, card, addressOf, divergence }){
    /** @param {number} address @param {string} text */
    const shortString = (address, text)=>guest.writeAnsi(address, text.slice(0, SHORT_STRING - 1));

    /** By the id nvapi_QueryInterface is asked with. @type {Record<number, [string, (args: number[]) => number]>} */
    const interfaces = {
        0x0150e828: ['NvAPI_Status NvAPI_Initialize(void)', ()=>NVAPI_OK],
        0xd22bdd7e: ['NvAPI_Status NvAPI_Unload(void)', ()=>NVAPI_OK],
        0xe5ac921f: ['NvAPI_Status NvAPI_EnumPhysicalGPUs(NvPhysicalGpuHandle *, NvU32 *)',
            ([gpus, count])=>{
                if (gpus === 0 || count === 0)
                {
                    return NVAPI_INVALID_ARGUMENT;
                }
                guest.setPtr(gpus, GPU);
                guest.set32(count, 1);
                return NVAPI_OK;
            }],
        0xceee8e9f: ['NvAPI_Status NvAPI_GPU_GetFullName(NvPhysicalGpuHandle, char *)',
            ([gpu, name])=>{
                if (gpu !== GPU)
                {
                    return NVAPI_EXPECTED_PHYSICAL_GPU_HANDLE;
                }
                if (name === 0)
                {
                    return NVAPI_INVALID_ARGUMENT;
                }
                shortString(name, VIDEO_ADAPTER_NAME);
                return NVAPI_OK;
            }],
        0x2926aaad: ['NvAPI_Status NvAPI_SYS_GetDriverAndBranchVersion(NvU32 *, char *)',
            ([version, branch])=>{
                if (version === 0 || branch === 0)
                {
                    return NVAPI_INVALID_ARGUMENT;
                }
                guest.set32(version, releaseOf(card));
                shortString(branch, BRANCH);
                return NVAPI_OK;
            }],
        // The display may be none in particular (NVAPI_DEFAULT_HANDLE): there is one driver.
        0xf951a4d1: ['NvAPI_Status NvAPI_GetDisplayDriverVersion(NvDisplayHandle, void *)',
            ([, out])=>{
                if (out === 0)
                {
                    return NVAPI_INVALID_ARGUMENT;
                }
                const { SIZE } = DISPLAY_DRIVER_VERSION;
                if (guest.u32(out) !== structVersion(SIZE, 1))
                {
                    return NVAPI_INCOMPATIBLE_STRUCT_VERSION;
                }
                guest.fill(out + 4, 0, SIZE - 4);
                guest.set32(out + DISPLAY_DRIVER_VERSION.drvVersion, releaseOf(card));
                shortString(out + DISPLAY_DRIVER_VERSION.szBuildBranchString, BRANCH);
                shortString(out + DISPLAY_DRIVER_VERSION.szAdapterString, VIDEO_ADAPTER_NAME);
                return NVAPI_OK;
            }],
        // One GPU draws every frame: one group of one, the same frame after frame.
        0x4b708b54: ['NvAPI_Status NvAPI_D3D_GetCurrentSLIState(IUnknown *, void *)',
            ([device, out])=>{
                if (device === 0 || out === 0)
                {
                    return NVAPI_INVALID_ARGUMENT;
                }
                const version = guest.u32(out);
                const size = version === structVersion(SLI_STATE_1.SIZE, 1) ? SLI_STATE_1.SIZE
                    : version === structVersion(SLI_STATE_2_SIZE, 2) ? SLI_STATE_2_SIZE : 0;
                if (size === 0)
                {
                    return NVAPI_INCOMPATIBLE_STRUCT_VERSION;
                }
                guest.fill(out + 4, 0, size - 4);
                guest.set32(out + SLI_STATE_1.maxNumAFRGroups, 1);
                guest.set32(out + SLI_STATE_1.numAFRGroups, 1);
                return NVAPI_OK;
            }],
    };
    const nameOf = (/** @type {string} */ sig)=>/** @type {RegExpExecArray} */ (
        / (\w+)\(/.exec(sig))[1];
    /** Every id asked for and not here, each said once. @type {Set<number>} */
    const missing = new Set();
    return {
        ...Object.fromEntries(Object.values(interfaces).map(([sig, handler])=>[nameOf(sig),
            { sig, convention: /** @type {const} */ ('cdecl'), handler }])),
        nvapi_QueryInterface: {
            sig: 'void *nvapi_QueryInterface(unsigned int id)',
            convention: 'cdecl',
            handler: ([asked])=>{
                const id = asked >>> 0;
                const found = interfaces[id];
                if (!found && !missing.has(id))
                {
                    missing.add(id);
                    divergence?.('nvapi_QueryInterface',
                        `no interface 0x${id.toString(16).padStart(8, '0')}`);
                }
                return found ? addressOf(nameOf(found[0])) : 0;
            },
        },
    };
}
