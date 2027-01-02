/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DX 10: the helper library a Direct3D 10 program links as `d3dx10_NN.dll`.
 *
 * Its mathematics is D3DX 9's -- the same functions under the same names --
 * so those come from that table. What is its own is the image loaders, which
 * make a texture on the program's device through the device's own methods,
 * as D3DX itself does (`CreateTexture2D` with the levels as initial data),
 * and the effects and compiles (`effects.js`), handed to the process's
 * d3dcompiler_43 and d3d10 as the library hands them on.
 */

import { createDeviceCalls } from '../d3dx9/device.js';
import { ImageError } from '../d3dx9/image-error.js';
import { NotRead, readDds, readImage10 } from './image10.js';
import { D3DX10_DEFAULT, guestDdsPlan, planTexture } from './load.js';
import { DIMENSION, halveInto } from './dds10.js';
import { createComObject } from '../ole32/objects.js';
import { createDataLoaders, publishBare } from './loaders.js';
import { createEffectFunctions } from './effects.js';
import { createFonts } from '../d3dx9/font.js';
import { createFontPages10 } from './font-pages.js';
import { createSprites10 } from './sprite.js';
import { createTextureLoad } from './load-texture.js';
import { createThreadPumps } from './pump.js';
import { roomDenied } from '../../../system/byte-range.js';
import { struct } from '../../../system/layout.js';
import { wholeAddress } from '../common/pointers.js';
import { guestFields, verifyGuestRange } from '../../../system/port.js';
import { asyncImageWork, imageInput, imageWork } from '../common/image-work.js';
import { NO_ROOM } from '../kernel32/vfs.js';
import { partsOf } from '../../../system/signature.js';

/** @typedef {import('../common/image-work.js').Work} Work */
/** @typedef {import('./loaders.js').FileData} FileData */
/** @typedef {import('./loaders.js').Found} Found */
/** @typedef {import('./loaders.js').Source} Source */
const S_OK = 0;
const E_FAIL = 0x80004005;
const E_INVALIDARG = 0x80070057;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;
const D3DERR_INVALIDCALL = 0x8876086c;
/** D3DX10_ERR_INVALID_DATA. */
const D3DX10_ERR_INVALID_DATA = 0x88760b59;

/** IID_ID3D10Blob, which is IID_ID3DXBuffer's number too. */
const IID_ID3D10BLOB = '{8BA5FB08-5195-40E2-AC58-0D989C3A0102}';

/** D3D10_SDK_VERSION, which D3DX10CheckVersion holds a program's to. */
const D3D10_SDK_VERSION = 29;

/**
 * ID3D10Device's methods used here, by vtable slot (d3d10.h; the device's
 * table is `graphics/d3d10/slots.js`): the creates the loaders call, and the
 * setters D3DX10UnsetAllDeviceObjects calls.
 */
const DEVICE = Object.freeze({ CreateTexture1D: 72, CreateTexture2D: 73, CreateTexture3D: 74,
    CreateShaderResourceView: 75,
    VSSetConstantBuffers: 3, PSSetShaderResources: 4, PSSetShader: 5, PSSetSamplers: 6,
    VSSetShader: 7, PSSetConstantBuffers: 10, IASetInputLayout: 11, IASetVertexBuffers: 12,
    IASetIndexBuffer: 13, GSSetConstantBuffers: 16, GSSetShader: 17, VSSetShaderResources: 19,
    VSSetSamplers: 20, GSSetShaderResources: 22, GSSetSamplers: 23, OMSetRenderTargets: 24,
    OMSetBlendState: 25, OMSetDepthStencilState: 26, SOSetTargets: 27, RSSetState: 29,
    SetPredication: 21, CopySubresourceRegion: 32,
});

/** Each shader stage's constant buffers, resources, samplers and shader. */
const STAGE_SLOTS = [
    [DEVICE.VSSetConstantBuffers, DEVICE.VSSetShaderResources, DEVICE.VSSetSamplers,
        DEVICE.VSSetShader],
    [DEVICE.PSSetConstantBuffers, DEVICE.PSSetShaderResources, DEVICE.PSSetSamplers,
        DEVICE.PSSetShader],
    [DEVICE.GSSetConstantBuffers, DEVICE.GSSetShaderResources, DEVICE.GSSetSamplers,
        DEVICE.GSSetShader],
];

/** D3D10's slot counts: the common shader's, the input assembler's, stream output's, the OM's. */
const CONSTANT_BUFFER_SLOTS = 14;
const RESOURCE_SLOTS = 128;
const SAMPLER_SLOTS = 16;
const VERTEX_BUFFER_SLOTS = 16;
const STREAM_OUTPUT_SLOTS = 4;
const RENDER_TARGET_SLOTS = 8;
const DXGI_FORMAT_R32_UINT = 42;

const UNKNOWN_RELEASE = 2;
/** RT_RCDATA: where D3DX looks for a resource it is named. */
const RT_RCDATA = 10;

/** D3DX10_IMAGE_LOAD_INFO: twelve UINTs, then where the file's information goes. */
const IMAGE_LOAD_INFO = struct([['Width', 'u32'], ['Height', 'u32'], ['Depth', 'u32'],
    ['FirstMipLevel', 'u32'], ['MipLevels', 'u32'], ['Usage', 'u32'], ['BindFlags', 'u32'],
    ['CpuAccessFlags', 'u32'], ['MiscFlags', 'u32'], ['Format', 'u32'], ['Filter', 'u32'],
    ['MipFilter', 'u32'], ['pSrcInfo', 'ptr']]);
/** D3D10_SUBRESOURCE_DATA: a level's bytes and their pitches. */
const SUBRESOURCE_DATA = struct([['pSysMem', 'ptr'], ['SysMemPitch', 'u32'],
    ['SysMemSlicePitch', 'u32']]);
/** The largest texture description, D3D10_TEXTURE2D_DESC's eleven UINTs. */
const DESC_BYTES = 0x2c;

/** D3D10_RESOURCE_MISC_TEXTURECUBE. */
const MISC_TEXTURECUBE = 0x4;
/** "DDS ", and the bytes of its headers with the DX10 one. */
const DDS_MAGIC = 0x20534444;
const DDS_HEADERS = 148;
/**
 * @typedef {import('./load.js').Plan<Uint8Array | number | import('./load.js').Halve>} DevicePlan
 * @typedef {{at: number, plan: DevicePlan, users: number}} HeldPlan
 *
 * @typedef {Object} D3dx10Host
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ publish: (object: any, interfaceId: string) => number,
 *     unpublish?: (object: any, interfaceId: string) => boolean }} [vtables]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 * @property {(path: string) => Promise<{ at: number, size: number } | typeof NO_ROOM | null>}
 *     [readIntoHeap]  a file read into a heap block the caller frees (`vfs.js` readIntoHeap)
 * @property {(library: string, name: string, thread: any) => Promise<number>} [routine]
 *     Where a library of this process has a function, loaded on the thread named; 0 for none.
 * @property {(name: string) => { run: (job: (thread: any) => Promise<void>) => void }}
 *     [serviceThread]  a thread of the program's a thread pump's stage runs on
 * @property {import('../common/image-work.js').ResourceReader} [resource]  a module's resource, by name or number, and type
 */

/**
 * Which Direct3D a copy of the library works with: its functions' prefix, the
 * device's creates by vtable slot, and the SDK version it checks a program's
 * against. D3DX 10 and D3DX 11 are one library over two devices whose
 * texture descriptions, image information and load information are laid out
 * alike.
 *
 * @typedef {{ prefix: string, sdk: number, fileNotFound: number, device: {
 *     CreateTexture1D: number,
 *     CreateTexture2D: number, CreateTexture3D: number, CreateShaderResourceView: number },
 *     resource: import('./load-texture.js').ResourceCalls }}
 *     D3dxProfile
 */

/** D3DX 10, over ID3D10Device. @type {D3dxProfile} */
const D3DX10_PROFILE = Object.freeze({ prefix: 'D3DX10', sdk: D3D10_SDK_VERSION,
    // D3D10_ERROR_FILE_NOT_FOUND.
    fileNotFound: 0x88790002 | 0,
    device: { CreateTexture1D: DEVICE.CreateTexture1D, CreateTexture2D: DEVICE.CreateTexture2D,
        CreateTexture3D: DEVICE.CreateTexture3D,
        CreateShaderResourceView: DEVICE.CreateShaderResourceView },
    resource: { getDesc: 12, copy: device=>[device, DEVICE.CopySubresourceRegion],
        map: (_, texture, index)=>[texture, 10, [index]],
        unmap: (_, texture, index)=>[texture, 11, [index]] } });

/**
 * The library's own functions, with D3DX 9's mathematics laid under them by
 * the caller.
 *
 * @param {D3dx10Host} host
 * @param {number} version  the SDK version this copy of the library answers to
 * @param {D3dxProfile} [profile]  the Direct3D it works with: D3DX 10's by default
 */
export function createD3dx10Functions(host, version, profile = D3DX10_PROFILE){
    const { prefix } = profile;
    const { method } = createDeviceCalls(host);
    const { guest } = host;
    const blob = {
        id: IID_ID3D10BLOB,
        methods: [
            { sig: 'LPVOID GetBufferPointer()',
                name: 'GetBufferPointer', invoke: (/** @type {any} */ object)=>object.state.data },
            { sig: 'SIZE_T GetBufferSize()',
                name: 'GetBufferSize', invoke: (/** @type {any} */ object)=>object.state.size },
        ],
    };

    /**
     * An ID3D10Blob holding these bytes, its pointer written to `out`.
     *
     * @param {number} out @param {Uint8Array} bytes
     */
    const giveBlob = (out, bytes)=>{
        if (!host.heap || !host.vtables)
        {
            return E_OUTOFMEMORY;
        }
        const heap = host.heap;
        const data = heap.allocate(Math.max(bytes.length, 1));
        if (data === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.setBytes(data, bytes);
        const object = createComObject(IID_ID3D10BLOB, { interfaces: [blob],
            state: { data, size: bytes.length }, destroy: ()=>heap.free(data) });
        const pointer = host.vtables.publish(object, IID_ID3D10BLOB);
        if (pointer === 0)
        {
            object.release();
            return E_OUTOFMEMORY;
        }
        guest.setPtr(out, pointer);
        return S_OK;
    };

    /** @param {number} at @param {number} hr */
    const answer = (at, hr)=>{
        if (at !== 0)
        {
            guest.set32(at, hr);
        }
        return hr;
    };

    /**
     * D3DX10_IMAGE_LOAD_INFO's fields, every one D3DX10_DEFAULT when the
     * program passes none, and pSrcInfo, where the file's information goes.
     *
     * @param {number} at
     * @returns {{ info: import('./load.js').LoadInfo, srcInfo: number }}
     */
    const loadInfoAt = at=>{
        if (at === 0)
        {
            return { info: { width: D3DX10_DEFAULT, height: D3DX10_DEFAULT,
                depth: D3DX10_DEFAULT, firstMip: D3DX10_DEFAULT, mips: D3DX10_DEFAULT,
                usage: D3DX10_DEFAULT, bind: D3DX10_DEFAULT, cpu: D3DX10_DEFAULT,
                misc: D3DX10_DEFAULT, format: D3DX10_DEFAULT, filter: D3DX10_DEFAULT,
                mipFilter: D3DX10_DEFAULT }, srcInfo: 0 };
        }
        const L = IMAGE_LOAD_INFO.at(guest.pointerSize);
        /** @param {number} field */
        const at32 = field=>guest.u32(at + field);
        return { info: { width: at32(L.Width), height: at32(L.Height), depth: at32(L.Depth),
            firstMip: at32(L.FirstMipLevel), mips: at32(L.MipLevels), usage: at32(L.Usage),
            bind: at32(L.BindFlags), cpu: at32(L.CpuAccessFlags), misc: at32(L.MiscFlags),
            format: at32(L.Format), filter: at32(L.Filter), mipFilter: at32(L.MipFilter) },
        srcInfo: guest.ptr(at + L.pSrcInfo) };
    };

    /**
     * The file's image as D3DX 10 reads it, or the HRESULT a program gets for
     * one it cannot read: E_FAIL, said where Windows would have read it.
     *
     * @param {string} api @param {FileData} file @param {boolean} headerOnly
     * @param {Work} target
     * @returns {import('./dds10.js').DxgiImage | number}
     */
    const imageOf = (api, file, headerOnly, target)=>{
        try
        {
            const options = { bc6and7: profile.prefix === 'D3DX11', headerOnly, target };
            if ('bytes' in file)
            {
                return readImage10(file.bytes, options);
            }
            if (headerOnly && file.size >= 4 && guest.u32(file.at) === DDS_MAGIC)
            {
                return readDds(guestFields(guest, file.at, Math.min(file.size, DDS_HEADERS)),
                    options);
            }
            const input = imageInput(guest, file.at, file.size, target);
            return input ? readImage10(input.bytes, options) : E_OUTOFMEMORY;
        }
        catch (e){
            if (roomDenied(e))
            {
                return E_OUTOFMEMORY;
            }
            if (e instanceof NotRead)
            {
                host.divergence?.(api, `answered E_FAIL: ${e.message}`);
            }
            if (e instanceof ImageError)
            {
                return E_FAIL;
            }
            throw e;
        }
    };

    /**
     * A queued plan must keep every level. An immediate call needs room
     * only for the levels that are not already in the caller's memory.
     * @param {DevicePlan} plan @param {boolean} queued
     */
    const levelBytes = (plan, queued)=>{
        let total = 0;
        for (const part of plan.subresources)
        {
            if (queued || typeof part.data !== 'number')
            {
                total += part.length;
            }
        }
        return total;
    };

    /** @param {DevicePlan['subresources'][number]} part
     * @param {number} at @param {number} previous */
    const placeLevel = (part, at, previous)=>{
        if (typeof part.data === 'number')
        {
            guest.copy(at, part.data, part.length);
        }
        else if (part.data instanceof Uint8Array)
        {
            guest.setBytes(at, part.data);
        }
        else
        {
            const { width, height, bytes } = part.data;
            const source = guestFields(guest, previous, width * height * bytes);
            guest.writeInto(at, part.length, (piece, offset)=>
                halveInto(source, width, height, bytes, true, piece, offset));
        }
        return at + part.length;
    };

    /**
     * A planned texture made on the device: its description and its levels'
     * bytes as initial data, given to the device's own create.
     *
     * @param {number} device @param {DevicePlan} plan
     * @param {number} out  where the resource's pointer goes
     * @param {any} thread @param {Work} [work]
     * @returns {Promise<number>}
     */
    const create = async(device, plan, out, thread, work)=>{
        const heap = /** @type {NonNullable<D3dx10Host['heap']>} */ (host.heap);
        const { subresources } = plan;
        const total = levelBytes(plan, false);
        const D = SUBRESOURCE_DATA.at(guest.pointerSize);
        // The records after the description, at a pointer's alignment.
        const descBytes = Math.ceil(DESC_BYTES / guest.pointerSize) * guest.pointerSize;
        const block = heap.allocate(descBytes + subresources.length * D.SIZE + total);
        if (block === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            const { width, height, depth, mips, arraySize, format, usage, bind, cpu, misc } = plan;
            guest.set32s(block, plan.dimension === DIMENSION.TEXTURE3D
                ? [width, height, depth, mips, format, usage, bind, cpu, misc]
                : plan.dimension === DIMENSION.TEXTURE1D
                    ? [width, mips, arraySize, format, usage, bind, cpu, misc]
                    : [width, height, mips, arraySize, format, 1, 0, usage, bind, cpu, misc]);
            let record = block + descBytes;
            let at = record + subresources.length * D.SIZE;
            let previous = 0;
            for (const part of subresources)
            {
                const { data, pitch, slice } = part;
                const start = typeof data === 'number' ? data : at;
                guest.setPtr(record + D.pSysMem, start);
                if (typeof data !== 'number')
                {
                    at = placeLevel(part, at, previous);
                }
                previous = start;
                guest.set32(record + D.SysMemPitch, pitch);
                guest.set32(record + D.SysMemSlicePitch, slice);
                record += D.SIZE;
            }
            // The device sees only guest addresses from here on.
            work?.rewind(-1);
            return await method(thread, device,
                plan.dimension === DIMENSION.TEXTURE3D ? profile.device.CreateTexture3D
                    : plan.dimension === DIMENSION.TEXTURE1D ? profile.device.CreateTexture1D
                        : profile.device.CreateTexture2D,
                [block, subresources.length === 0 ? 0 : block + descBytes, out]);
        }
        finally
        {
            heap.free(block);
        }
    };

    /**
     * D3DX10_IMAGE_INFO, as a file says it: Width, Height, Depth, ArraySize,
     * MipLevels, MiscFlags (only the cube flag), Format, ResourceDimension,
     * ImageFileFormat.
     *
     * @param {number} at @param {import('./dds10.js').DxgiImage} image
     */
    const writeInfo = (at, image)=>{
        guest.set32s(at, [image.width, image.height, image.depth ?? 1, image.arraySize,
            image.mipLevels, image.cube ? MISC_TEXTURECUBE : 0, image.dxgi, image.dimension,
            image.fileFormat]);
    };

    /**
     * Where a call's file comes from, as D3DX's loaders take it: an argument
     * the loader cannot be made of is answered at once (`early`, pHResult
     * left as it is), a file the loader then fails to read is answered as
     * the load's result (`hr`, pHResult written too): `Found`.
     */

    /** @param {number} data @param {number} size @returns {Found} */
    const fromMemory = (data, size)=>data === 0 ? { early: E_FAIL }
        : { at: data, size, borrowed: true };

    /** @param {number} at @param {boolean} wide @returns {Promise<Found>} */
    const fromFile = async(at, wide)=>{
        if (at === 0)
        {
            return { early: E_FAIL };
        }
        // Read into the process, as D3DX reads the file, and freed once the load is done.
        const block = await host.readIntoHeap?.(guest.text(at, wide, wide ? 260 * 2 : 260))
            ?? null;
        if (block === NO_ROOM)
        {
            return { early: E_OUTOFMEMORY };
        }
        return block ?? { hr: profile.fileNotFound };
    };
    /**
     * A module's resource, as D3DX finds one: RT_RCDATA by name or number.
     *
     * @param {number} module @param {number} at @param {boolean} wide
     * @returns {Found | Promise<Found>}
     */
    const fromResource = (module, at, wide)=>{
        const name = at === 0 ? null : at < 0x10000 ? at : guest.text(at, wide,
            wide ? 256 * 2 : 256);
        const data = name === null ? null : host.resource?.(module, name, RT_RCDATA) ?? null;
        if (data && 'address' in data)
        {
            return fromMemory(data.address, data.size);
        }
        /** @param {Uint8Array | null} bytes @returns {Found} */
        const file = bytes=>bytes ? { bytes } : { early: D3DX10_ERR_INVALID_DATA };
        return data && 'then' in data ? data.then(file) : file(data);
    };

    /** @type {Record<string, any>} */
    const loaders = createDataLoaders(host, { prefix, fileNotFound: profile.fileNotFound,
        string: (at, wide, max)=>guest.text(at, wide, wide ? max * 2 : max) });

    /** @param {FileData} file */
    const releaseFile = file=>{
        if ('at' in file && !file.borrowed)
        {
            host.heap?.free(file.at);
        }
    };
    /** @param {Source} source @returns {Found | Promise<Found>} */
    const found = source=>source.kind === 'Memory'
        ? fromMemory(source.args[0], source.args[1])
        : source.kind === 'File' ? fromFile(source.args[0], source.wide)
            : fromResource(source.args[0], source.args[1], source.wide);

    /**
     * The work handed to a thread pump, as D3DX hands it: a loader of the
     * source and a processor, given to the pump's AddWorkItem with where the
     * result and the object go; the pump's answer is the call's.
     *
     * @param {any} thread @param {number} pump @param {Source} source
     * @param {(out: number) => number} makeProcessor
     * @param {number} hr @param {number} out
     */
    const pumped = async(thread, pump, source, makeProcessor, hr, out)=>{
        const heap = /** @type {NonNullable<D3dx10Host['heap']>} */ (host.heap);
        const pair = heap.allocate(2 * guest.pointerSize);
        if (pair === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            const name = `${prefix}CreateAsync${source.kind}Loader`
                + `${source.kind === 'Memory' ? '' : source.wide ? 'W' : 'A'}`;
            const made = await loaders[name].handler([...source.args, pair]) | 0;
            if (made !== S_OK)
            {
                return made;
            }
            const processor = makeProcessor(pair + guest.pointerSize) | 0;
            if (processor !== S_OK)
            {
                return processor;
            }
            // ID3DX10ThreadPump::AddWorkItem(loader, processor, pHResult, ppDeviceObject).
            return await method(thread, pump, 3, [guest.ptr(pair),
                guest.ptr(pair + guest.pointerSize), hr, out]);
        }
        finally
        {
            heap.free(pair);
        }
    };

    const PROCESSOR_ID = 'ID3DXDataProcessor';

    /**
     * A data processor published (ID3DX10DataProcessor, not COM): Process
     * reads the file's bytes, CreateDeviceObject makes its object of them.
     *
     * @param {(file: FileData, work: Work) => DevicePlan | number} process
     * @param {((plan: DevicePlan, object: number, thread: any) =>
     *     Promise<number>) | null} makeObject
     * @param {number} out
     */
    const publishProcessor = (process, makeObject, out)=>{
        /** @type {HeldPlan | null} */
        let kept = null;
        /** @param {HeldPlan} file */
        const drop = file=>{
            if (--file.users === 0)
            {
                host.heap?.free(file.at);
            }
        };
        const letGo = ()=>{
            if (kept)
            {
                const before = kept;
                kept = null;
                drop(before);
            }
        };
        const pointer = publishBare(host, PROCESSOR_ID, [
            { sig: 'HRESULT Process(void *pData, SIZE_T cBytes)',
                name: 'Process', invoke: (_self, [data, size])=>imageWork(guest.run, work=>{
                    letGo();
                    if (data === 0 || size === 0)
                    {
                        return E_FAIL;
                    }
                    const address = wholeAddress(data);
                    const plan = process({ at: address, size: size >>> 0, borrowed: true }, work);
                    if (typeof plan === 'number')
                    {
                        return plan;
                    }
                    // Process ends the loan of the loader's bytes. Keep just
                    // the final levels in one guest block until the last use.
                    const total = levelBytes(plan, true);
                    const at = host.heap?.allocate(total) ?? 0;
                    if (!at)
                    {
                        return E_OUTOFMEMORY;
                    }
                    try
                    {
                        let next = at;
                        let previous = 0;
                        for (const part of plan.subresources)
                        {
                            const start = next;
                            next = placeLevel(part, start, previous);
                            previous = start;
                            part.data = start;
                        }
                    }
                    catch (e){
                        host.heap?.free(at);
                        throw e;
                    }
                    kept = { at, plan, users: 1 };
                    return S_OK;
                }) },
            { sig: 'HRESULT CreateDeviceObject(void **ppDataObject)',
                name: 'CreateDeviceObject', invoke: async(_self, [object])=>{
                    if (!makeObject)
                    {
                        return S_OK;
                    }
                    const file = kept;
                    if (!file || !object)
                    {
                        return E_FAIL;
                    }
                    file.users++;
                    try
                    {
                        return await makeObject(file.plan, wholeAddress(object),
                            host.currentThread?.());
                    }
                    finally
                    {
                        drop(file);
                    }
                } },
        ], letGo);
        if (pointer === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.setPtr(out, pointer);
        return S_OK;
    };

    /**
     * Match only levels which still borrow the exact input range. Converted
     * and generated levels have their own storage and need a device block.
     * @param {string} api @param {FileData} file
     * @param {{ info: import('./load.js').LoadInfo, srcInfo: number }} load
     * @param {Work} work
     * @returns {DevicePlan | number}
     */
    const prepare = (api, file, load, work)=>{
        let bytes;
        let at = 0;
        if ('at' in file)
        {
            at = file.at;
            let size = file.size;
            if (size >= 4 && guest.u32(at) === DDS_MAGIC)
            {
                const header = imageOf(api, file, true, work);
                if (typeof header === 'number')
                {
                    return header;
                }
                // The caller can overstate the file's length. Read only
                // the declared levels, and never an absent last level.
                if (header.extent === undefined || header.extent > size)
                {
                    return E_FAIL;
                }
                size = header.extent;
                verifyGuestRange(guest, at, size);
                const direct = guestDdsPlan(header, load.info, at,
                    detail=>host.divergence?.(api, detail));
                if (direct)
                {
                    if (load.srcInfo !== 0)
                    {
                        writeInfo(load.srcInfo, header);
                    }
                    return direct;
                }
            }
            const input = imageInput(guest, at, size, work);
            if (!input)
            {
                return E_OUTOFMEMORY;
            }
            bytes = input.bytes;
        }
        else
        {
            bytes = file.bytes;
        }
        const image = imageOf(api, { bytes }, false, work);
        if (typeof image === 'number')
        {
            return image;
        }
        if (load.srcInfo !== 0)
        {
            writeInfo(load.srcInfo, image);
        }
        const plan = planTexture(image, load.info,
            detail=>host.divergence?.(api, detail), guest.run);
        if ('hr' in plan)
        {
            return plan.hr;
        }
        /** @type {DevicePlan} */
        const ready = plan;
        if (at)
        {
            for (const part of ready.subresources)
            {
                const data = part.data;
                if (data instanceof Uint8Array && data.buffer === bytes.buffer)
                {
                    const offset = data.byteOffset - bytes.byteOffset;
                    if (offset >= 0 && offset + data.length <= bytes.length)
                    {
                        part.data = at + offset;
                    }
                }
            }
        }
        return ready;
    };

    /**
     * The texture (or with `view`, a shader-resource view of it) made of a
     * plan, its pointer written to `out`.
     *
     * @param {number} device @param {boolean} view @param {DevicePlan} plan
     * @param {number} out @param {any} thread @param {Work} [work]
     */
    const planned = async(device, view, plan, out, thread, work)=>{
        const heap = /** @type {NonNullable<D3dx10Host['heap']>} */ (host.heap);
        const held = view ? heap.allocate(guest.pointerSize) : out;
        if (held === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            let result = await create(device, plan, held, thread, work);
            if (view && result === S_OK)
            {
                const texture = guest.ptr(held);
                try
                {
                    result = await method(thread, device, profile.device.CreateShaderResourceView,
                        [texture, 0, out]);
                }
                finally
                {
                    await method(thread, texture, UNKNOWN_RELEASE, []);
                }
            }
            return result;
        }
        finally
        {
            if (view)
            {
                heap.free(held);
            }
        }
    };

    /**
     * A processor making a texture (or view) of the bytes it is given, with
     * the load information it was made with.
     *
     * @param {string} api @param {number} device @param {boolean} view
     * @param {{ info: import('./load.js').LoadInfo, srcInfo: number }} load
     * @param {number} out
     */
    const textureProcessor = (api, device, view, load, out)=>publishProcessor(
        (file, work)=>prepare(api, file, load, work),
        (plan, object, thread)=>planned(device, view, plan, object, thread), out);

    /**
     * A texture-creating call: the device and out-pointer checked, the source
     * found, the image read and the texture (or view) made; or all of it
     * handed to the thread pump the program passes.
     *
     * @param {string} api @param {boolean} view
     * @param {(args: number[]) => { device: number, source: Source, info: number, pump: number,
     *     out: number, hr: number }} parse
     */
    const loader = (api, view, parse)=>async(/** @type {number[]} */ args)=>{
        const { device, source, info, pump, out, hr } = parse(args.map(wholeAddress));
        if (device === 0 || out === 0 || !host.callGuest || !host.heap)
        {
            return E_INVALIDARG;
        }
        const thread = host.currentThread?.();
        const load = loadInfoAt(info);
        if (pump !== 0)
        {
            return pumped(thread, pump, source,
                at=>textureProcessor(api, device, view, load, at), hr, out);
        }
        const input = found(source);
        const file = 'then' in input ? await input : input;
        if ('early' in file)
        {
            return file.early;
        }
        if ('hr' in file)
        {
            return answer(hr, file.hr);
        }
        try
        {
            const result = await asyncImageWork(guest.run, async work=>{
                const plan = prepare(api, file, load, work);
                return typeof plan === 'number' ? plan
                    : planned(device, view, plan, out, thread, work);
            });
            return answer(hr, result);
        }
        finally
        {
            releaseFile(file);
        }
    };

    /**
     * An image's information, read from the header alone where the file is a
     * DDS; or the work handed to the thread pump the program passes.
     *
     * @param {string} api @param {Source} source @param {number} pump
     * @param {number} infoAt @param {number} hr
     */
    const imageInfo = async(api, source, pump, infoAt, hr)=>{
        if (pump !== 0 && host.callGuest && host.heap)
        {
            return pumped(host.currentThread?.(), pump, source, at=>infoProcessor(api, infoAt, at),
                hr, 0);
        }
        const input = found(source);
        const file = 'then' in input ? await input : input;
        if ('early' in file)
        {
            return file.early;
        }
        if ('hr' in file)
        {
            return answer(hr, file.hr);
        }
        try
        {
            return answer(hr, imageWork(guest.run, work=>
                describe(api, file, infoAt, work)));
        }
        finally
        {
            releaseFile(file);
        }
    };

    /** @param {string} api @param {FileData} file @param {number} infoAt @param {Work} work */
    const describe = (api, file, infoAt, work)=>{
        const image = imageOf(api, file, true, work);
        if (typeof image === 'number')
        {
            return image;
        }
        if (infoAt !== 0)
        {
            writeInfo(infoAt, image);
        }
        return S_OK;
    };

    /**
     * A processor writing the information of the bytes it is given; it makes
     * no device object.
     *
     * @param {string} api @param {number} infoAt @param {number} out
     */
    const infoProcessor = (api, infoAt, out)=>publishProcessor(
        (file, work)=>describe(api, file, infoAt, work), null, out);

    /**
     * The include a compile from a file is given when the program gives none:
     * every #include read from the directory of the file compiled, whichever
     * file names it, as D3DX resolves them. An ID3DInclude published for the
     * compile and given back after it.
     *
     * @param {string} source  the compiled file's path
     * @returns {{ pointer: number, end: () => void } | null}
     */
    const fileInclude = source=>{
        if (!host.vtables || !host.heap)
        {
            return null;
        }
        const heap = host.heap;
        const cut = source.lastIndexOf('\\');
        const directory = cut < 0 ? '' : source.slice(0, cut + 1);
        /** @type {Set<number>} */
        const held = new Set();
        /**
         * @param {any} _self
         * @param {number[]} args
         */
        const open = async(_self, [, nameAt, , dataOut, bytesOut])=>{
            const file = guest.cstr(wholeAddress(nameAt), 260);
            const path = /^([A-Za-z]:)?\\/.test(file) ? file : `${directory}${file}`;
            const block = await host.readIntoHeap?.(path) ?? null;
            if (block === NO_ROOM)
            {
                return E_OUTOFMEMORY;
            }
            if (!block)
            {
                return E_FAIL;
            }
            held.add(block.at);
            guest.setPtr(dataOut, block.at);
            guest.set32(bytesOut, block.size);
            return S_OK;
        };
        /**
         * @param {any} _self
         * @param {number[]} args
         */
        const close = (_self, [data])=>{
            if (held.delete(wholeAddress(data)))
            {
                heap.free(wholeAddress(data));
            }
            return S_OK;
        };
        /** @type {any} */
        const object = { interfaceFor: (/** @type {string} */ id)=>(id === 'ID3DInclude'
            ? record : null) };
        const record = Object.freeze({ object, id: 'ID3DInclude', methods: [
            {
                sig: 'HRESULT Open(D3D_INCLUDE_TYPE, LPCSTR pFileName, LPCVOID pParentData, '
                    + 'LPCVOID *ppData, UINT *pBytes)',
                name: 'Open', invoke: open,
            },
            { sig: 'HRESULT Close(LPCVOID pData)', name: 'Close', invoke: close },
        ] });
        const pointer = host.vtables.publish(object, 'ID3DInclude');
        return pointer === 0 ? null : { pointer, end: ()=>{
            held.forEach(at=>heap.free(at));
            held.clear();
            host.vtables?.unpublish?.(object, 'ID3DInclude');
        } };
    };

    /**
     * Refused, saying why: what this build has no counterpart of.
     *
     * @param {string} sig @param {string} why
     */
    const refused = (sig, why)=>({
        sig,
        handler: ()=>{
            host.divergence?.(partsOf(sig).name, why);
            return E_NOTIMPL;
        },
    });

    /**
     * D3DCompile's work, as the library hands it to d3dcompiler_43: the source,
     * its name, defines, include handler, entry point, profile and flags, the
     * code and the messages. Asked of the D3DCompile this process finds, so the
     * compiler is whichever the process has; with none, the error blob says so. A thread pump is
     * not used: the compile is done by the time the call returns, its answer in pHResult as well.
     *
     * @param {number[]} args @param {any} [thread]  Whose call it answers, given past an await.
     */
    const compile = async(args, thread = host.currentThread?.())=>{
        const [data, size, file, defines, include, entryAt, profileAt, flags1, flags2, ,
            shaderOut, errorsOut, hrAt] = args.map(wholeAddress);
        const compiler = host.callGuest
            ? await host.routine?.('d3dcompiler_43.dll', 'D3DCompile', thread) ?? 0 : 0;
        if (compiler !== 0 && host.callGuest)
        {
            const hr = await host.callGuest({ entry: compiler,
                args: [data, size, file, defines, include, entryAt, profileAt, flags1, flags2,
                    shaderOut, errorsOut], ...(thread === undefined ? {} : { thread }) });
            return answer(hrAt, hr | 0);
        }
        const entry = entryAt === 0 ? '' : guest.cstr(entryAt, 256);
        const target = profileAt === 0 ? '' : guest.cstr(profileAt, 32);
        const reason = 'error X0000: this build has no HLSL compiler for'
            + ` ${target || 'this profile'} (${entry || 'no entry point'})`;
        host.divergence?.(`${prefix}CompileFromMemory`, `refused ${profile} ${entry}: no shader`
            + ' model 4 compiler');
        if (shaderOut !== 0)
        {
            guest.setPtr(shaderOut, 0);
        }
        if (errorsOut !== 0)
        {
            guest.setPtr(errorsOut, 0);
            giveBlob(errorsOut, Uint8Array.from([...reason, '\0'], c=>c.charCodeAt(0) & 0xff));
        }
        return answer(hrAt, E_FAIL);
    };

    const loadTexture = createTextureLoad(host, { method, calls: profile.resource,
        create: (device, plan, out, thread)=>create(device, plan, out, thread) });

    const sprites = createSprites10(host, version);
    const fonts = createFonts(host, createFontPages10(host, sprites));

    return {
        ...loaders,
        ...fonts.functions(prefix, 'ID3D10Device *', 'ID3DX10Font *'),
        [`${prefix}CreateSprite`]: {
            sig: 'HRESULT D3DX10CreateSprite(ID3D10Device *pDevice, UINT cDeviceBufferSize, '
                + 'ID3DX10Sprite **ppSprite)',
            handler: sprites.create,
        },
        ...createThreadPumps(host, prefix),
        ...createEffectFunctions(host, { prefix, version, method, found, releaseFile, pumped,
            answer, giveBlob, fileInclude }),
        [`${prefix}CheckVersion`]: {
            sig: 'BOOL D3DX10CheckVersion(UINT D3DSdkVersion, UINT D3DX10SdkVersion)',
            /** @param {number[]} args */
            handler: ([d3d, d3dx])=>((d3d >>> 0) === profile.sdk && (d3dx >>> 0) === version
                ? 1 : 0),
        },
        /** A texture from an image in memory, a file or a resource, or a view of one. */
        ...Object.fromEntries([false, true].map(view=>{
            const api = `${prefix}Create${view ? 'ShaderResourceView' : 'Texture'}FromMemory`;
            return [api, {
                sig: 'HRESULT D3DX10CreateTextureFromMemory(ID3D10Device*, LPCVOID pSrcData, '
                    + 'SIZE_T SrcDataSize, D3DX10_IMAGE_LOAD_INFO*, ID3DX10ThreadPump*, '
                    + 'ID3D10Resource **ppTexture, HRESULT *pHResult)',
                handler: loader(api, view,
                    ([device, data, size, info, pump, out, hr])=>({ device,
                        source: { kind: 'Memory', wide: false, args: [data, size] },
                        info, pump, out, hr })) }];
        })),
        ...Object.fromEntries([false, true].flatMap(wide=>[false, true].map(view=>{
            const api = `${prefix}Create${view ? 'ShaderResourceView' : 'Texture'}FromFile`
                + `${wide ? 'W' : 'A'}`;
            return [api, {
                sig: 'HRESULT D3DX10CreateTextureFromFile(ID3D10Device *pDevice, '
                    + 'LPCTSTR pSrcFile, D3DX10_IMAGE_LOAD_INFO *pLoadInfo, '
                    + 'ID3DX10ThreadPump *pPump, ID3D10Resource **ppTexture, HRESULT *pHResult)',
                handler: loader(api, view,
                    ([device, file, info, pump, out, hr])=>({ device,
                        source: { kind: 'File', wide, args: [file] }, info, pump, out, hr })) }];
        }))),
        ...Object.fromEntries([false, true].flatMap(wide=>[false, true].map(view=>{
            const api = `${prefix}Create${view ? 'ShaderResourceView' : 'Texture'}FromResource`
            + `${wide ? 'W' : 'A'}`;
            return [api, {
                sig: 'HRESULT D3DX10CreateTextureFromResource(ID3D10Device*, HMODULE, '
                    + 'LPCTSTR, D3DX10_IMAGE_LOAD_INFO*, ID3DX10ThreadPump*, '
                    + 'ID3D10Resource**, HRESULT*)',
                handler: loader(api, view,
                    ([device, module, name, info, pump, out, hr])=>({ device,
                        source: { kind: 'Resource', wide, args: [module, name] }, info, pump, out,
                        hr })) }];
        }))),
        [`${prefix}GetImageInfoFromMemory`]: {
            sig: 'HRESULT D3DX10GetImageInfoFromMemory(LPCVOID pSrcData, SIZE_T SrcDataSize, '
                + 'ID3DX10ThreadPump*, D3DX10_IMAGE_INFO*, HRESULT *pHResult)',
            /** @param {number[]} args */
            handler: ([data, size, pump, infoAt, hr])=>imageInfo(
                `${prefix}GetImageInfoFromMemory`,
                { kind: 'Memory', wide: false, args: [wholeAddress(data), size >>> 0] },
                wholeAddress(pump),
                wholeAddress(infoAt), wholeAddress(hr)),
        },
        ...Object.fromEntries([false, true].map(wide=>{
            const api = `${prefix}GetImageInfoFromFile${wide ? 'W' : 'A'}`;
            return [api, {
                sig: 'HRESULT D3DX10GetImageInfoFromFile(LPCTSTR pSrcFile, ID3DX10ThreadPump*, '
                    + 'D3DX10_IMAGE_INFO *pSrcInfo, HRESULT *pHResult)',
                handler: (/** @type {number[]} */ [file, pump,
                    infoAt, hr])=>imageInfo(api, { kind: 'File', wide, args: [wholeAddress(file)] },
                    wholeAddress(pump), wholeAddress(infoAt), wholeAddress(hr)) }];
        })),
        ...Object.fromEntries([false, true].map(wide=>{
            const api = `${prefix}GetImageInfoFromResource${wide ? 'W' : 'A'}`;
            return [api, {
                sig: 'HRESULT D3DX10GetImageInfoFromResource(HMODULE, LPCTSTR pSrcResource, '
                    + 'ID3DX10ThreadPump*, D3DX10_IMAGE_INFO*, HRESULT*)',
                handler: (/** @type {number[]} */ args)=>{
                    const [module, name, pump, infoAt, hr] = args.map(wholeAddress);
                    return imageInfo(api, { kind: 'Resource', wide, args: [module, name] }, pump,
                        infoAt, hr);
                } }];
        })),
        [`${prefix}CreateAsyncTextureInfoProcessor`]: {
            sig: 'HRESULT D3DX10CreateAsyncTextureInfoProcessor(D3DX10_IMAGE_INFO*, '
                + 'ID3DX10DataProcessor **ppDataProcessor)',
            /** @param {number[]} args */
            handler: ([infoAt, out])=>(out === 0 ? E_INVALIDARG
                : infoProcessor(`${prefix}CreateAsyncTextureInfoProcessor`, wholeAddress(infoAt),
                    wholeAddress(out))),
        },
        ...Object.fromEntries([false, true].map(view=>{
            const api = `${prefix}CreateAsync${view ? 'ShaderResourceView' : 'Texture'}`
                + 'Processor';
            return [api, {
                sig: 'HRESULT D3DX10CreateAsyncTextureProcessor(ID3D10Device*, '
                    + 'D3DX10_IMAGE_LOAD_INFO*, ID3DX10DataProcessor**)',
                handler: (/** @type {number[]} */ [device, info,
                    out])=>
                    (device === 0 || out === 0 || !host.heap ? E_INVALIDARG
                        : textureProcessor(api, wholeAddress(device), view,
                            loadInfoAt(wholeAddress(info)), wholeAddress(out))) }];
        })),
        [`${prefix}CompileFromMemory`]: {
            sig: 'HRESULT D3DX10CompileFromMemory(LPCSTR pSrcData, SIZE_T SrcDataLen, '
                + 'LPCSTR pFileName, const D3D10_SHADER_MACRO*, LPD3D10INCLUDE, '
                + 'LPCSTR pFunctionName, LPCSTR pProfile, UINT Flags1, UINT Flags2, '
                + 'ID3DX10ThreadPump*, ID3D10Blob **ppShader, ID3D10Blob **ppErrorMsgs, '
                + 'HRESULT *pHResult)',
            handler: (/** @type {number[]} */ args)=>compile(args),
        },
        /**
         * The file read and compiled as CompileFromMemory compiles its bytes, the
         * file's own name the source's; a file that is not there is
         * D3D10_ERROR_FILE_NOT_FOUND.
         */
        ...Object.fromEntries([false, true].map(wide=>{
            const api = `${prefix}CompileFromFile${wide ? 'W' : 'A'}`;
            return [api, {
                sig: 'HRESULT D3DX10CompileFromFile(LPCTSTR pSrcFile, const D3D10_SHADER_MACRO*, '
                    + 'LPD3D10INCLUDE, LPCSTR pFunctionName, LPCSTR pProfile, UINT Flags1, '
                    + 'UINT Flags2, ID3DX10ThreadPump*, ID3D10Blob **ppShader, '
                    + 'ID3D10Blob **ppErrorMsgs, HRESULT *pHResult)',
                handler: async(/** @type {number[]} */ args)=>{
                    const [file, defines, include, entry, target, flags1, flags2, pump, shaderOut,
                        errorsOut, hrAt] = args.map(wholeAddress);
                    const thread = host.currentThread?.();
                    if (shaderOut !== 0)
                    {
                        guest.setPtr(shaderOut, 0);
                    }
                    if (errorsOut !== 0)
                    {
                        guest.setPtr(errorsOut, 0);
                    }
                    const path = file === 0 ? '' : guest.text(file, wide, wide ? 260 * 2 : 260);
                    const heap = host.heap;
                    const source = file === 0 || !heap ? null
                        : await host.readIntoHeap?.(path) ?? null;
                    if (!heap || !source)
                    {
                        return answer(hrAt, profile.fileNotFound);
                    }
                    const name = source === NO_ROOM ? 0 : heap.allocate(path.length * 2 + 1);
                    if (source === NO_ROOM || name === 0)
                    {
                        if (source !== NO_ROOM)
                        {
                            heap.free(source.at);
                        }
                        return answer(hrAt, E_OUTOFMEMORY);
                    }
                    const files = include === 0 ? fileInclude(path) : null;
                    try
                    {
                        guest.writeAnsi(name, path, path.length * 2 + 1);
                        return await compile([source.at, source.size, name, defines,
                            files ? files.pointer : include, entry, target, flags1, flags2, pump,
                            shaderOut, errorsOut, hrAt], thread);
                    }
                    finally
                    {
                        heap.free(source.at);
                        heap.free(name);
                        files?.end();
                    }
                } }];
        })),
        /**
         * Every object bound to the device unbound, through the device's own
         * methods (ID3D10Device's slots): each stage's constant buffers,
         * resources, samplers and shader, the input assembler's buffers and
         * layout, the stream-output targets, the render targets, the output
         * and rasterizer states and the predicate; each left as Windows leaves
         * it (Wine's d3dx10 test): an index format of R32_UINT, a sample mask
         * of 0, stream-output offsets of -1.
         */
        [`${prefix}UnsetAllDeviceObjects`]: {
            sig: 'HRESULT D3DX10UnsetAllDeviceObjects(ID3D10Device *pDevice)',
            /** @param {number[]} args */
            handler: async([device])=>{
                if (device === 0 || !host.callGuest || !host.heap)
                {
                    return E_INVALIDARG;
                }
                const thread = host.currentThread?.();
                // Null pointers enough for the longest list, and stream output's
                // offsets after them: -1, append, as a target unbound reads.
                const nullBytes = RESOURCE_SLOTS * guest.pointerSize;
                const nulls = host.heap.allocate(nullBytes + STREAM_OUTPUT_SLOTS * 4);
                if (nulls === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.fill(nulls, 0, nullBytes);
                const appended = nulls + nullBytes;
                guest.fill(appended, 0xff, STREAM_OUTPUT_SLOTS * 4);
                /** @param {number} slot @param {number[]} rest */
                const call = (slot, ...rest)=>method(thread, device, slot, rest);
                try
                {
                    for (const [buffers, views, samplers, shader] of STAGE_SLOTS)
                    {
                        await call(buffers, 0, CONSTANT_BUFFER_SLOTS, nulls);
                        await call(views, 0, RESOURCE_SLOTS, nulls);
                        await call(samplers, 0, SAMPLER_SLOTS, nulls);
                        await call(shader, 0);
                    }
                    await call(DEVICE.IASetVertexBuffers, 0, VERTEX_BUFFER_SLOTS, nulls, nulls,
                        nulls);
                    await call(DEVICE.IASetIndexBuffer, 0, DXGI_FORMAT_R32_UINT, 0);
                    await call(DEVICE.IASetInputLayout, 0);
                    await call(DEVICE.SOSetTargets, STREAM_OUTPUT_SLOTS, nulls, appended);
                    await call(DEVICE.OMSetRenderTargets, RENDER_TARGET_SLOTS, nulls, 0);
                    // A blend factor of zeros, and a sample mask of none.
                    await call(DEVICE.OMSetBlendState, 0, nulls, 0);
                    await call(DEVICE.OMSetDepthStencilState, 0, 0);
                    await call(DEVICE.RSSetState, 0);
                    await call(DEVICE.SetPredication, 0, 0);
                    return S_OK;
                }
                finally
                {
                    host.heap.free(nulls);
                }
            },
        },
        /**
         * The levels below SrcLevel remade from it. The texture's levels are as
         * the loader made them - a loaded file comes with its chain - so they
         * are left as they are, and said.
         */
        [`${prefix}FilterTexture`]: {
            sig: 'HRESULT D3DX10FilterTexture(ID3D10Resource *pTexture, UINT SrcLevel, '
                + 'UINT MipFilter)',
            /** @param {number[]} args */
            handler: ([texture])=>{
                if (texture === 0)
                {
                    return E_INVALIDARG;
                }
                host.divergence?.(`${prefix}FilterTexture`,
                    'the texture\'s levels are kept as loaded, not filtered again');
                return S_OK;
            },
        },
        [`${prefix}LoadTextureFromTexture`]: prefix === 'D3DX11' ? {
            sig: 'HRESULT D3DX11LoadTextureFromTexture(ID3D11DeviceContext *pContext, '
                + 'ID3D11Resource *pSrcTexture, D3DX11_TEXTURE_LOAD_INFO *pLoadInfo, '
                + 'ID3D11Resource *pDstTexture)',
            handler: (/** @type {number[]} */ [context, source, info, target])=>(context === 0
                ? D3DERR_INVALIDCALL
                : loadTexture('D3DX11LoadTextureFromTexture', context, source, info, target)),
        } : {
            sig: 'HRESULT D3DX10LoadTextureFromTexture(ID3D10Resource *pSrcTexture, '
                + 'D3DX10_TEXTURE_LOAD_INFO *pLoadInfo, ID3D10Resource *pDstTexture)',
            handler: (/** @type {number[]} */ [source, info, target])=>
                loadTexture('D3DX10LoadTextureFromTexture', 0, source, info, target),
        },
        /**
         * Refused; the texture's bytes are the GPU's and no read-back is made for it.
         */
        ...Object.fromEntries(['A', 'W'].map(letter=>[`${prefix}SaveTextureToFile${letter}`,
            refused(
                'HRESULT D3DX10SaveTextureToFile(ID3D10Resource *pSrcTexture, '
                    + 'D3DX10_IMAGE_FILE_FORMAT DestFormat, LPCTSTR pDestFile)',
                'refused: saving a Direct3D 10 texture to a file is not implemented')])),
    };
}
