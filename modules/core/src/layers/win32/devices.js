/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the machine calls its devices, wherever a program asks: DirectDraw's
 * and Direct3D's adapter identifier, DXGI, OpenGL's renderer, the display
 * devices, DxDiag and WMI for the video adapter; DirectSound's enumeration,
 * the wave device's capabilities and WMI for the sound adapter. One name each,
 * so a program that asks two of them is told of one card.
 */

export const VIDEO_ADAPTER_NAME = 'Bottlify WebGPU Video Adapter';
export const SOUND_ADAPTER_NAME = 'Bottlify Sound Adapter';

/** @typedef {{ major: number, minor: number }} ShaderVersion */

/**
 * The card the video adapter is shown as, whoever asks, by the one name. The ids are PCI's, 0 for
 * one not known, `driverDate` a year, a month and a day, `memory` in bytes; `driverFormats` (Aras
 * Pranckevicius' D3D9 GPU Hacks) and the shader versions are the engine's where absent.
 *
 * @typedef {{ vendorId: number, deviceId: number, subsystemId: number, revision: number,
 *     driverVersion: string, driverDate: readonly [number, number, number], memory: number,
 *     driverFormats?: readonly string[], vertexShader?: ShaderVersion,
 *     pixelShader?: ShaderVersion } & CardBehaviour} VideoCard
 */

/**
 * Where a card's driver differed from the others. `rectangleBump`: it takes a texture that is not
 * a power of two as a rectangle, whose coordinates are texels, and texbem adds its offset to them
 * unscaled, so a program written for it sets its bump matrix in texels for such a texture.
 *
 * @typedef {{ rectangleBump?: boolean }} CardBehaviour
 */

const MB = 1024 * 1024;

/** @param {number} major @param {number} minor @returns {ShaderVersion} */
const version = (major, minor)=>Object.freeze({ major, minor });

/**
 * A card without its memory, which is the machine's to say (`ShownCard`).
 * @typedef {Omit<VideoCard, 'memory'>} KnownCard
 */

/** @param {KnownCard} card @returns {KnownCard} */
const known = card=>Object.freeze(card);

/**
 * The cards the adapter may be shown as, by shader model. A program that picks its render path
 * from a card database knows the cards of its years, takes its weakest path on one it does not,
 * and asks the one it knows for that card's shaders. The ids are pci.ids'; the subsystem,
 * revision and driver are those of one machine's DxDiag report each (`roadmap/decisions.md`).
 *
 * @type {Readonly<Record<string, KnownCard>>}
 */
export const VIDEO_CARDS = Object.freeze({
    // GeForce4 Ti 4600.
    sm1: known({ driverFormats: [],
        vendorId: 0x10de, deviceId: 0x0250, subsystemId: 0x2890107d,
        revision: 0xa3, driverVersion: '6.14.10.6693', driverDate: [2004, 10, 29],
        vertexShader: version(1, 1), pixelShader: version(1, 3),
        rectangleBump: true }),
    // Radeon 9800 Pro.
    sm2: known({ driverFormats: [],
        vendorId: 0x1002, deviceId: 0x4e48, subsystemId: 0x00021002,
        revision: 0x00, driverVersion: '6.14.10.6546', driverDate: [2005, 5, 3],
        vertexShader: version(2, 0), pixelShader: version(2, 0) }),
    // GeForce 7800 GTX.
    sm3: known({ driverFormats: ['NULL'],
        vendorId: 0x10de, deviceId: 0x0091, subsystemId: 0x02c210de,
        revision: 0xa1, driverVersion: '6.14.10.8443', driverDate: [2006, 4, 5],
        vertexShader: version(3, 0), pixelShader: version(3, 0) }),
    // GeForce 8800 GTX: model 4 under Direct3D 10, 3.0 under Direct3D 9.
    sm4: known({ driverFormats: ['INTZ', 'NULL'],
        vendorId: 0x10de, deviceId: 0x0191, subsystemId: 0x039c10de,
        revision: 0xa2, driverVersion: '7.15.11.65', driverDate: [2007, 2, 10],
        vertexShader: version(3, 0), pixelShader: version(3, 0) }),
    // GeForce GTX 480: model 5 under Direct3D 11.
    sm5: known({ driverFormats: ['INTZ', 'NULL'],
        vendorId: 0x10de, deviceId: 0x06c0, subsystemId: 0x83491043,
        revision: 0xa3, driverVersion: '8.17.12.7061', driverDate: [2011, 4, 8],
        vertexShader: version(3, 0), pixelShader: version(3, 0) }),
});

/**
 * WebGPU's word for a vendor against the PCI id a program's card database is
 * keyed by. Only vendors with a WebGPU spelling appear; anything else is
 * reported as zero, an unknown card.
 * @type {Readonly<Record<string, number>>}
 */
export const PCI_VENDOR_IDS = Object.freeze({
    nvidia: 0x10de,
    amd: 0x1002,
    intel: 0x8086,
    apple: 0x106b,
    qualcomm: 0x5143,
    arm: 0x13b5,
    microsoft: 0x1414,
});

/**
 * Which card a machine shows: one of `VIDEO_CARDS` by name, else the browser's, by WebGPU's word
 * for its vendor; `memory`, in megabytes, what the machine gives it (`graphics/choice.js`
 * `shownCard`).
 *
 * @typedef {{ profile?: string, vendor?: string, memory?: number }} ShownCard
 */

/**
 * That card's record. Of the browser's only the vendor is known. Where no machine says the memory,
 * it is that of a bottle of 1 GiB.
 *
 * @param {ShownCard} [how]
 * @returns {VideoCard}
 */
export function videoCard({ profile, vendor, memory = 256 } = {}){
    const card = VIDEO_CARDS[profile ?? ''] ?? known({
        vendorId: PCI_VENDOR_IDS[(vendor ?? '').toLowerCase()] ?? 0, deviceId: 0,
        subsystemId: 0, revision: 0, driverVersion: '1.0.0.0', driverDate: [2026, 1, 1],
    });
    return Object.freeze({ ...card, memory: memory * MB });
}

/** @param {number} value @param {number} digits */
const hex = (value, digits)=>value.toString(16).toUpperCase().padStart(digits, '0');

/**
 * The card as Plug and Play names its hardware, which a program parses for the vendor and
 * device: EnumDisplayDevices' and DxDiag's device ID.
 *
 * @param {VideoCard} card
 */
export const videoHardwareId = card=>`PCI\\VEN_${hex(card.vendorId, 4)}`
    + `&DEV_${hex(card.deviceId, 4)}&SUBSYS_${hex(card.subsystemId, 8)}`
    + `&REV_${hex(card.revision, 2)}`;

/** And its instance: SetupAPI's device and WMI's PNPDeviceID. @param {VideoCard} card */
export const videoDeviceId = card=>`${videoHardwareId(card)}\\0000`;

/**
 * The driver's version as a LARGE_INTEGER's halves, the way Direct3D and a file's version
 * resource give one.
 *
 * @param {VideoCard} card
 */
export const driverVersionWords = card=>{
    const [major, minor, build, revision] = card.driverVersion.split('.').map(Number);
    return { high: (major << 16 | minor) >>> 0, low: (build << 16 | revision) >>> 0 };
};
/**
 * The sound adapter's DirectSound device GUID: DirectSoundEnumerate,
 * GetDeviceID, devenum's DSGuid, the endpoint's GUID. A random one, as a real
 * device's is, every byte of it in play: a program that compared the second
 * half of the GUID it was given with the zeroes it started from took
 * {00000001-0000-0000-0000-000000000000} for no change of device, never
 * tested a format and kept its sound off.
 */
export const SOUND_DEVICE_GUID = '{BD6DD71B-3DEB-4BF1-B3A6-2F5C9A8E7D41}';
/**
 * The sound device's interface name: winmm's DRV_QUERYDEVICEINTERFACE and
 * DirectSound's private device description. A program keys its saved settings
 * on it, and it names nothing it could open.
 */
export const SOUND_DEVICE_INTERFACE = '\\\\?\\bottlify#wave#out';
/**
 * The version as NVIDIA counts its drivers, a hundredfold: the file version's last five digits,
 * 6.14.10.8443 being 84.43 and 8.17.12.7061 being 270.61. 0 for a card whose driver is not known.
 *
 * @param {VideoCard} card
 */
export const nvidiaRelease = card=>{
    const { low } = driverVersionWords(card);
    return (low >>> 16) % 10 * 10000 + (low & 0xffff) % 10000;
};

/** The first driver that brings its own interface, nvapi.dll: 81.20 (NVAPI's system requirements). */
const FIRST_RELEASE = 8120;

/**
 * Whether a machine with this card has nvapi.dll.
 *
 * @param {VideoCard} card
 */
export const hasNvapi = card=>card.vendorId === PCI_VENDOR_IDS.nvidia
    && (nvidiaRelease(card) === 0 || nvidiaRelease(card) >= FIRST_RELEASE);

/** The one display's device name: EnumDisplayDevices, CreateDC, DxDiag. */
export const DISPLAY_DEVICE_NAME = '\\\\.\\DISPLAY1';
