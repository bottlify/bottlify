/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DxDiag's provider, as dxdiagn serves it in process: CLSID_DxDiagProvider,
 * a tree of named containers, and the properties of the two a program reads
 * -- DxDiag_SystemInfo, to learn which DirectX it runs on, and
 * DxDiag_DisplayDevices, to learn what card and how much video memory -
 * and of the sound device; the rest are there, empty.
 *
 * The DirectX SDK's own way of telling 9.0c from 9.0 goes through here: the
 * major and minor numbers and the release letter. Its fallback, when the
 * provider will not come up, reads file versions, and those only ever say
 * 9.0 -- so an installer that wants 9.0c refuses a machine without the
 * provider however new its files are. The numbers are the ones the registry
 * and every DirectX file carry. A container there is none of is refused, and
 * said through the divergence reporter.
 */

import { DIRECTX_RELEASES } from '../advapi32/registry.js';
import { createComObject } from './objects.js';
import {
    DISPLAY_DEVICE_NAME, SOUND_ADAPTER_NAME, SOUND_DEVICE_GUID, VIDEO_ADAPTER_NAME, videoCard,
    videoHardwareId,
} from '../devices.js';
import { COMPUTER_NAME } from '../kernel32/drives.js';
import { PROCESSOR_NAME } from '../kernel32/processor.js';
import { struct } from '../../../system/layout.js';
import { VARIANT } from '../common/variant.js';

export const CLSID_DXDIAG_PROVIDER = '{A65B8071-3BFE-4213-9A5B-491DA4461CA7}';
export const IID_IDXDIAG_PROVIDER = '{9C6B4CB0-23F8-49CC-A3ED-45A55000A6D2}';
export const IID_IDXDIAG_CONTAINER = '{7D0F462F-4064-4862-BC7F-933E5058C10F}';

/** The dxdiag.h an application was built with; Initialize takes this one. */
export const DXDIAG_DX9_SDK_VERSION = 111;
const INIT_PARAMS = struct([['dwSize', 'u32'], ['dwDxDiagHeaderVersion', 'u32'],
    ['bAllowWHQLChecks', 'u32'], ['pReserved', 'ptr']]);

const S_OK = 0;
const E_POINTER = 0x80004003 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const CO_E_NOTINITIALIZED = 0x800401f0 | 0;
/** HRESULT_FROM_WIN32(ERROR_INSUFFICIENT_BUFFER). */
export const DXDIAG_E_INSUFFICIENT_BUFFER = 0x8007007a | 0;

const VT_UI4 = 19;
const VT_I4 = 3;
const VT_BOOL = 11;
const VT_BSTR = 8;

/** How far a container or property name is read. */
const MAX_NAME = 256;

/**
 * @typedef {{ vt: number, value: number | string }} DxDiagProperty
 * @typedef {{ properties: Map<string, DxDiagProperty>, children: Map<string, DxDiagNode>,
 *     root?: boolean }} DxDiagNode  `root`: the provider's own container
 */

/** @param {number} value @returns {DxDiagProperty} */
const variantU4 = value=>({ vt: VT_UI4, value });
/** @param {number} value @returns {DxDiagProperty} */
const variantI4 = value=>({ vt: VT_I4, value });
/** @param {string} value @returns {DxDiagProperty} */
const text = value=>({ vt: VT_BSTR, value });
/** @param {boolean} value @returns {DxDiagProperty} */
const bool = value=>({ vt: VT_BOOL, value: value ? 0xffff : 0 });

/**
 * DxDiag_DisplayDevices' one child, "0", with the properties dxdiagn gives an adapter: the
 * card, the mode the desktop is in, and acceleration present and enabled -- what a setup or
 * configuration tool reads to decide whether the card is enough.
 *
 * @param {{ width: number, height: number, bitsPerPixel: number }} screen
 * @param {import('../devices.js').VideoCard} card
 * @returns {Record<string, DxDiagProperty>}
 */
function displayDevice(screen, card){
    const memory = `${(card.memory / 1048576).toFixed(1)} MB`;
    const mode = `${screen.width} x ${screen.height} (${screen.bitsPerPixel} bit) (60Hz)`;
    const [year, month, day] = card.driverDate;
    /** @param {number} value @param {number} digits */
    const hex = (value, digits)=>`0x${value.toString(16).toUpperCase().padStart(digits, '0')}`;
    /** @type {Record<string, DxDiagProperty>} */
    const both = {};
    /** @param {string} name @param {string} value  The Localized and English pair. */
    const pair = (name, value)=>{
        both[`${name}Localized`] = text(value);
        both[`${name}English`] = text(value);
    };
    pair('szDisplayMemory', memory);
    pair('szDisplayMode', mode);
    pair('szDriverLanguage', 'English');
    pair('szDriverDate', `${month}/${day}/${year} 12:00:00`);
    pair('szMiniVddDate', 'n/a');
    pair('szDDIVersion', '9');
    pair('szDDStatus', 'Enabled');
    pair('szD3DStatus', 'Enabled');
    pair('szAGPStatus', 'Enabled');
    pair('szNotes', 'No problems found.');
    pair('szTestResultDD', 'Not run');
    pair('szTestResultD3D7', 'Not run');
    pair('szTestResultD3D8', 'Not run');
    pair('szTestResultD3D9', 'Not run');
    return {
        szDeviceName: text(DISPLAY_DEVICE_NAME),
        szDescription: text(VIDEO_ADAPTER_NAME),
        szKeyDeviceID: text(`Enum\\${videoHardwareId(card)}`),
        szKeyDeviceKey: text('System\\CurrentControlSet\\Control\\Video\\0000'),
        szManufacturer: text('Bottlify'),
        szChipType: text('WebGPU'),
        szDACType: text('Internal'),
        szRevision: text(''),
        dwWidth: variantU4(screen.width),
        dwHeight: variantU4(screen.height),
        dwBpp: variantU4(screen.bitsPerPixel),
        dwRefreshRate: variantU4(60),
        szMonitorName: text('Default Monitor'),
        szMonitorMaxRes: text(`${screen.width},${screen.height}`),
        szDriverName: text('webgpu'),
        // Direct3D's DriverVersion, as DxDiag spells one: 6.14.0010.6693.
        szDriverVersion: text(card.driverVersion.split('.')
            .map((part, index)=>part.padStart([1, 2, 4, 4][index], '0')).join('.')),
        szDriverAttributes: text('Final Retail'),
        lDriverSize: variantI4(0),
        szMiniVdd: text('n/a'),
        lMiniVddSize: variantI4(0),
        szVdd: text('n/a'),
        bCanRenderWindow: bool(true),
        bDriverBeta: bool(false),
        bDriverDebug: bool(false),
        bDriverSigned: bool(true),
        bDriverSignedValid: bool(true),
        szDeviceIdentifier: text('{0D6C1B7A-9F3E-1140-8A2B-5C6D7E8F90A1}'),
        szDriverSignDate: text('n/a'),
        dwDDIVersion: variantU4(9),
        iAdapter: variantU4(0),
        szVendorId: text(hex(card.vendorId, 4)),
        szDeviceId: text(hex(card.deviceId, 4)),
        szSubSysId: text(hex(card.subsystemId, 8)),
        szRevisionId: text(hex(card.revision, 4)),
        dwWHQLLevel: variantU4(1),
        bNoHardware: bool(false),
        bDDAccelerationEnabled: bool(true),
        b3DAccelerationExists: bool(true),
        b3DAccelerationEnabled: bool(true),
        bAGPEnabled: bool(true),
        bAGPExists: bool(true),
        bAGPExistenceValid: bool(true),
        szDXVAModes: text(''),
        szRegHelpText: text(''),
        ...both,
    };
}

/** The containers a program finds under the root, in dxdiagn's order. */
const ROOT_CHILDREN = Object.freeze(['DxDiag_SystemInfo', 'DxDiag_DisplayDevices',
    'DxDiag_DirectSound', 'DxDiag_DirectMusic', 'DxDiag_DirectInput', 'DxDiag_DirectPlay',
    'DxDiag_SystemDevices', 'DxDiag_DirectXFiles', 'DxDiag_DirectShowFilters',
    'DxDiag_LogicalDisks']);
/** Those with nothing in them here: a program that lists one finds it empty, and that is said. */
const UNTOLD = new Set(ROOT_CHILDREN.slice(3));

/**
 * The one sound device, as dxdiagn lists an output.
 *
 * @returns {Record<string, DxDiagProperty>}
 */
const soundDevice = ()=>({
    szDescription: text(SOUND_ADAPTER_NAME),
    szGuidDeviceID: text(SOUND_DEVICE_GUID),
    szHardwareID: text('ROOT\\MEDIA\\0000'),
    szDriverName: text('bottlify.sys'),
    szDriverPath: text('C:\\WINDOWS\\system32\\drivers\\bottlify.sys'),
    szDriverVersion: text('1.0.0.0'),
    bDefaultSoundPlayback: bool(true),
    bDefaultVoicePlayback: bool(true),
    bDriverBeta: bool(false),
    bDriverDebug: bool(false),
    bDriverSigned: bool(true),
    szNotesEnglish: text('No problems found.'),
    szNotesLocalized: text('No problems found.'),
});

/**
 * The tree the provider answers from, as Initialize gathers it: the display
 * mode is the one the desktop is in then. DxDiag's long form of the version
 * pads the release to four digits: 4.09.0000.0904.
 *
 * @param {import('../kernel32/versions.js').WindowsVersion} windows
 * @param {{ width: number, height: number, bitsPerPixel: number }} screen
 * @param {import('../advapi32/registry.js').DirectXRelease} [directx]  Absent, 9.0c.
 * @param {number} [physicalMemory]  The bytes GlobalMemoryStatusEx calls physical.
 * @param {import('../devices.js').VideoCard} [card]
 * @param {string} [processorName] @param {number} [time]  The machine's clock, as a Date's.
 * @returns {DxDiagNode}
 */
export function dxDiagTree(windows, screen, directx = DIRECTX_RELEASES[9], physicalMemory = 0,
    card = videoCard(), processorName = PROCESSOR_NAME, time = 0)
{
    const [major, minor, release, build] = directx.version.split('.');
    const longVersion = `${major}.${minor}.${release.padStart(4, '0')}.${build}`;
    const megabytes = Math.floor(physicalMemory / 0x100000);
    const build32 = `(${windows.major}.${windows.minor}, Build ${windows.build})`;
    const pack = windows.csdVersion === '' ? '' : ` ${windows.csdVersion}`;
    /** A text in its Localized and English form, one language here. */
    const both = (/** @type {string} */ name, /** @type {string} */ value)=>({
        [`${name}Localized`]: text(value), [`${name}English`]: text(value) });
    /** @type {Record<string, DxDiagProperty>} */
    const systemInfo = {
        dwOSMajorVersion: variantU4(windows.major),
        dwOSMinorVersion: variantU4(windows.minor),
        dwOSBuildNumber: variantU4(windows.build),
        dwOSPlatformID: variantU4(windows.platformId),
        dwDirectXVersionMajor: variantU4(directx.major),
        dwDirectXVersionMinor: variantU4(directx.minor),
        szDirectXVersionLetter: text(directx.letter),
        szDirectXVersionEnglish: text(longVersion),
        szDirectXVersionLongEnglish: text(`DirectX ${directx.major}.${directx.minor}${
            directx.letter} (${longVersion})`),
        bDebug: bool(false),
        bNECPC98: bool(false),
        bNetMeetingRunning: bool(false),
        szCSDVersion: text(windows.csdVersion),
        ...both('szMachineName', COMPUTER_NAME),
        ...both('szLanguages', 'English (Regional Setting: English)'),
        ...both('szTime', new Date(time).toUTCString()),
        ...both('szPageFile', `0MB used, ${megabytes}MB available`),
        ...both('szOS', windows.productName),
        ...both('szOSEx', `${windows.productName} ${build32}${pack}`),
        ...both('szOSExLong', `${windows.productName} ${build32}${pack} (${windows.build})`),
        szProcessorEnglish: text(processorName),
        szWindowsDir: text('C:\\WINDOWS'),
        // The memory as GlobalMemoryStatusEx reports it, its 64-bit counts
        // written in decimal as BSTRs, which is how DxDiag gives them: a
        // program that checks the RAM here and finds no property reads none.
        // Nothing is paged out, so the page file is the memory, all free.
        ullPhysicalMemory: text(String(physicalMemory)),
        ullUsedPageFile: text('0'),
        ullAvailPageFile: text(String(physicalMemory)),
        szPhysicalMemoryEnglish: text(`${megabytes}MB RAM`),
        // The retail runtimes, none of the SDK's debug ones, at no debug level.
        ...Object.fromEntries(['bIsD3D8DebugRuntimeAvailable', 'bIsD3DDebugRuntime',
            'bIsDInput8DebugRuntimeAvailable', 'bIsDInput8DebugRuntime',
            'bIsDMusicDebugRuntimeAvailable', 'bIsDMusicDebugRuntime', 'bIsDDrawDebugRuntime',
            'bIsDPlayDebugRuntime', 'bIsDSoundDebugRuntime'].map(name=>[name, bool(false)])),
        ...Object.fromEntries(['nD3DDebugLevel', 'nDDrawDebugLevel', 'nDIDebugLevel',
            'nDMusicDebugLevel', 'nDPlayDebugLevel', 'nDSoundDebugLevel', 'nDShowDebugLevel']
            .map(name=>[name, variantI4(0)])),
    };
    /** @type {(properties: Record<string, DxDiagProperty>) => DxDiagNode} */
    const node = properties=>({ properties: new Map(Object.entries(properties)),
        children: new Map() });
    const root = { ...node({}), root: true };
    for (const name of ROOT_CHILDREN)
    {
        root.children.set(name, node(name === 'DxDiag_SystemInfo' ? systemInfo : {}));
    }
    const under = (/** @type {string} */ name)=>
        /** @type {DxDiagNode} */ (root.children.get(name)).children;
    under('DxDiag_DisplayDevices').set('0', node(displayDevice(screen, card)));
    const sounds = node({});
    sounds.children.set('0', node(soundDevice()));
    under('DxDiag_DirectSound').set('DxDiag_SoundDevices', sounds);
    under('DxDiag_DirectSound').set('DxDiag_SoundCaptureDevices', node({}));
    return root;
}

/**
 * @typedef {Object} DxDiagHost
 * @property {import('./objects.js').ComRegistry} registry
 * @property {{ publish: (object: import('./objects.js').ComObject,
 *              interfaceId: string) => number }} vtables
 * @property {{ allocate: (bytes: number) => number }} heap
 *           The heap SysFreeString and VariantClear free a BSTR to.
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {import('../kernel32/versions.js').WindowsVersion} windows
 * @property {import('../advapi32/registry.js').DirectXRelease} [directx]
 *           The DirectX the bottle reports; absent, 9.0c.
 * @property {{ width: number, height: number, bitsPerPixel: number }} [screen]
 *           The desktop, as GDI and the drawing layer see it; read when a
 *           provider is initialised.
 * @property {number} [physicalMemory]  The bytes GlobalMemoryStatusEx calls physical.
 * @property {import('../devices.js').VideoCard} [card]  The machine's; absent, one not known.
 * @property {() => number} [wallClock]  The machine's time, in milliseconds from 1970.
 * @property {string} [processorName]  As the registry names it; absent, the default one.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * Puts the provider where CoCreateInstance finds it.
 *
 * @param {DxDiagHost} host
 */
export function registerDxDiagClasses(host){
    const { guest } = host;
    const PV = VARIANT.at(guest.pointerSize);
    const PARAMS = INIT_PARAMS.at(guest.pointerSize);

    /** @param {string} value @returns {number} a BSTR from the heap, or 0 */
    const allocateBstr = value=>{
        const block = host.heap.allocate(4 + value.length * 2 + 2);
        if (block === 0)
        {
            return 0;
        }
        const bytes = new Uint8Array(4 + value.length * 2 + 2);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, value.length * 2, true);
        for (let at = 0; at < value.length; at++)
        {
            view.setUint16(4 + at * 2, value.charCodeAt(at), true);
        }
        guest.setBytes(block, bytes);
        return block + 4;
    };

    /**
     * A name at an index, into a buffer of `size` characters: truncated to fit
     * and refused as too small when it did not. An index past the end empties
     * the buffer (`empties`) or leaves it, as dxdiagn's two enumerations differ.
     *
     * @param {string[]} names @param {number} index @param {number} out @param {number} size
     * @param {boolean} empties
     */
    const enumerate = (names, index, out, size, empties)=>{
        if (out === 0 || (size >>> 0) === 0)
        {
            return E_INVALIDARG;
        }
        const name = names[index >>> 0];
        if (name === undefined)
        {
            if (empties)
            {
                guest.writeWide(out, '');
            }
            return E_INVALIDARG;
        }
        guest.writeWide(out, name.slice(0, (size >>> 0) - 1));
        return name.length < (size >>> 0) ? S_OK : DXDIAG_E_INSUFFICIENT_BUFFER;
    };

    /** @param {number} address @returns {string} */
    const readName = address=>guest.wstr(address, MAX_NAME * 2);

    /** @param {number} out @param {number} value */
    const count = (out, value)=>{
        if (out === 0)
        {
            return E_INVALIDARG;
        }
        guest.set32(out, value);
        return S_OK;
    };

    /**
     * One IDxDiagContainer over a node of the tree, its pointer written to
     * `out`.
     *
     * @param {DxDiagNode} node @param {number} out
     */
    const publishContainer = (node, out)=>{
        const object = createComObject(CLSID_DXDIAG_PROVIDER,
            { interfaces: [container], state: node });
        const pointer = host.vtables.publish(object, IID_IDXDIAG_CONTAINER);
        if (pointer === 0)
        {
            object.release();
            return E_OUTOFMEMORY;
        }
        guest.setPtr(out, pointer);
        return S_OK;
    };

    /** @param {any} object @returns {DxDiagNode} */
    const nodeOf = object=>object.state;

    /** @type {import('./objects.js').ComInterfaceDescriptor} */
    const container = {
        id: IID_IDXDIAG_CONTAINER,
        methods: [
            { sig: 'HRESULT GetNumberOfChildContainers(DWORD *pdwCount)',
                name: 'GetNumberOfChildContainers', invoke: (object, [out])=>count(out,
                    nodeOf(object).children.size) },
            { sig: 'HRESULT EnumChildContainerNames(DWORD, LPWSTR, DWORD)',
                name: 'EnumChildContainerNames', invoke: (object, [index, out, size])=>
                    enumerate([...nodeOf(object).children.keys()], index, out, size, true) },
            /**
             * A name may be a path, its parts joined by dots, each one a
             * level further down; an empty last one is the container before it, where that
             * is not the root.
             */
            { sig: 'HRESULT GetChildContainer(LPCWSTR pwszContainer, IDxDiagContainer **)',
                name: 'GetChildContainer', invoke: (object, [name, out])=>{
                    if (name === 0 || out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    const path = readName(name);
                    /** @type {DxDiagNode | undefined} */
                    let node = nodeOf(object);
                    const parts = path.split('.');
                    if (parts.at(-1) === '' && (parts.length > 1 || !node.root))
                    {
                        parts.pop();
                    }
                    for (const part of parts)
                    {
                        node = node?.children.get(part);
                    }
                    if (!node)
                    {
                        host.divergence?.('IDxDiagContainer::GetChildContainer',
                            `no container ${path}`);
                        guest.setPtr(out, 0);
                        return E_INVALIDARG;
                    }
                    if (UNTOLD.has(path))
                    {
                        host.divergence?.('IDxDiagContainer::GetChildContainer',
                            `${path} has nothing in it here`);
                    }
                    return publishContainer(node, out);
                } },
            { sig: 'HRESULT GetNumberOfProps(DWORD *pdwCount)',
                name: 'GetNumberOfProps', invoke: (object, [out])=>count(out,
                    nodeOf(object).properties.size) },
            { sig: 'HRESULT EnumPropNames(DWORD, LPWSTR, DWORD)',
                name: 'EnumPropNames', invoke: (object, [index, out, size])=>
                    enumerate([...nodeOf(object).properties.keys()], index, out, size, false) },
            /**
             * A copy the caller owns: a string is a BSTR it frees with
             * VariantClear. The VARIANT is written over, as one a caller has
             * just initialised is.
             */
            { sig: 'HRESULT GetProp(LPCWSTR pwszPropName, VARIANT *pvarProp)',
                name: 'GetProp', invoke: (object, [name, out])=>{
                    if (name === 0 || out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    const key = readName(name);
                    const property = nodeOf(object).properties.get(key);
                    if (!property)
                    {
                        host.divergence?.('IDxDiagContainer::GetProp', `no property ${key}`);
                        return E_INVALIDARG;
                    }
                    if (typeof property.value === 'string')
                    {
                        const bstr = allocateBstr(property.value);
                        if (bstr === 0)
                        {
                            return E_OUTOFMEMORY;
                        }
                        guest.fill(out, 0, PV.SIZE);
                        guest.setPtr(out + PV.value, bstr);
                    }
                    else
                    {
                        guest.fill(out, 0, PV.SIZE);
                        guest.set32(out + PV.value, property.value);
                    }
                    guest.set16(out + PV.vt, property.vt);
                    return S_OK;
                } },
        ],
    };

    host.registry.registerClass(CLSID_DXDIAG_PROVIDER, ()=>{
        /** @type {DxDiagNode | null} */
        let tree = null;
        return {
            interfaces: [{
                id: IID_IDXDIAG_PROVIDER,
                methods: [
                    /**
                     * The block has to be the size and the header version
                     * this provider knows; a second call is as good as the
                     * first.
                     */
                    { sig: 'HRESULT Initialize(DXDIAG_INIT_PARAMS *pParams)',
                        name: 'Initialize', invoke: (_, [params])=>{
                            if (params === 0)
                            {
                                return E_POINTER;
                            }
                            if (guest.u32(params) !== PARAMS.SIZE
                                || guest.u32(params + 4) !== DXDIAG_DX9_SDK_VERSION)
                            {
                                return E_INVALIDARG;
                            }
                            tree = dxDiagTree(host.windows,
                                host.screen ?? { width: 640, height: 480, bitsPerPixel: 32 },
                                host.directx, host.physicalMemory ?? 0, host.card,
                                host.processorName, host.wallClock?.());
                            return S_OK;
                        } },
                    { sig: 'HRESULT GetRootContainer(IDxDiagContainer **ppInstance)',
                        name: 'GetRootContainer', invoke: (_, [out])=>{
                            if (!tree)
                            {
                                return CO_E_NOTINITIALIZED;
                            }
                            if (out === 0)
                            {
                                return E_INVALIDARG;
                            }
                            return publishContainer(tree, out);
                        } },
                ],
            }],
        };
    });
}
