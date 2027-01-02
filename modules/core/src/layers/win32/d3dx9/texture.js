/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { imageInput } from '../common/image-work.js';
import { wholeAddress } from '../common/pointers.js';
import {
    DEVICE, LOCKED_RECT_BYTES, POINTER_BYTES, RTYPE, TEXTURE, UNKNOWN_RELEASE, createDeviceCalls,
} from './device.js';
import { FMT, layoutOf } from './formats.js';
import { createImageCache, decodedFrom, inFile, plainDecoded, INFO_WORDS } from './image-cache.js';
import { D3DX_DEFAULT, planLevels } from './image-levels.js';
import { createImageSources } from './image-source.js';
import { createLevelLoaders } from './load-level.js';
import { keyFor, loadFilter } from './resample.js';
import { textureWork } from './texture-work.js';

/**
 * D3DX's texture loaders: an image file made into a texture, a cube texture
 * or a volume texture on the program's own device, through the device's own
 * methods -- CreateTexture, CreateCubeTexture or CreateVolumeTexture, the
 * levels locked and written, and for
 * a texture the device keeps where it cannot be locked (the default pool, not
 * dynamic), a system-memory copy handed over with UpdateTexture, as D3DX
 * itself does.
 *
 * Every loader is one mechanism with three ways to the file's bytes: the
 * program's memory (FromFileInMemory), a file it names (FromFile, read
 * through the host), and a resource of one of its modules (FromResource:
 * RT_RCDATA, else RT_BITMAP, the two types the documentation names).
 *
 * The sizes, level count and format follow the documented meaning of
 * D3DX_DEFAULT, D3DX_DEFAULT_NONPOW2 and D3DX_FROM_FILE (`image-levels.js`). A
 * cube texture is made only from a cube map; a flat one from any image, a
 * volume's first slices or a cube's first face, and a volume from any but a cube.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DXERR_INVALIDDATA = 0x88760b59;
const E_FAIL = 0x80004005;
const E_OUTOFMEMORY = 0x8007000e;

/** @typedef {import('./surface-access.js').GuestMethod} GuestMethod */


const D3DPOOL_DEFAULT = 0;
const D3DPOOL_MANAGED = 1;
const D3DPOOL_SYSTEMMEM = 2;
const D3DUSAGE_DYNAMIC = 0x200;

/**
 * @typedef {Object} TextureHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 * @property {(path: string, use: (bytes: Uint8Array) => Promise<number>) =>
 *     Promise<number | typeof import('../kernel32/vfs.js').NO_ROOM | null>} [withHeldFile]
 *     `use` on a file read into the program's heap for the FromFile loaders, held
 *     until `use` is done (`vfs.js` withHeldFile); null when there is no such file.
 * @property {import('../common/image-work.js').ResourceReader} [resource]
 *     A module's resource, for the FromResource loaders.
 * @property {import('../../cache/module.js').CacheSpace} images
 *     Where the loaders keep the images they decoded: the run's cache, for every
 *     process of it (`image-cache.js`).
 */


/**
 * Where a loader's image is: `use` handed its bytes, or null for none, for
 * as long as what `use` answers takes - a file read into the program's heap
 * is let go of after.
 *
 * @typedef {import('../common/image-work.js').Work} Work
 * @typedef {Uint8Array | import('../common/image-work.js').ResourceRange} FileBytes
 * @typedef {FileBytes | { dib: FileBytes } | null} Source
 * @typedef {(use: (bytes: Source) => Promise<number>) => Promise<number>} Found
 */

/**
 * What a loader is asked to make, as the Ex forms' arguments say it.
 *
 * @typedef {Object} TextureAsk
 * @property {number} width
 * @property {number} height
 * @property {number} [depth]
 * @property {number} mips
 * @property {number} usage
 * @property {number} format
 * @property {number} pool
 * @property {number} filter @property {number} mipFilter
 * @property {number} colorKey
 * @property {number} info  Where D3DXIMAGE_INFO goes, or 0.
 * @property {number} out
 */

/**
 * The Ex forms' arguments after the image's source, from Width (a cube's
 * Size given twice) to the out-pointer.
 *
 * @param {number[]} rest
 * @returns {TextureAsk}
 */
const askOf = ([width, height, mips, usage, format, pool, filter, mipFilter, colorKey, info, ,
    out])=>({ width, height, mips, usage, format, pool, filter, mipFilter, colorKey, info, out });

/**
 * The same for a volume: Width, Height, Depth, then as a texture's.
 *
 * @param {number[]} rest
 * @returns {TextureAsk}
 */
const volumeAskOf = ([width, height, depth, ...rest])=>({ ...askOf([width, height, ...rest]),
    depth });

/**
 * What the forms without Ex mean, as the documentation gives it: sizes and a
 * full chain of levels from the file, its format, the managed pool, no
 * colour key.
 *
 * @param {number} out
 */
const plainAsk = out=>volumeAskOf([D3DX_DEFAULT, D3DX_DEFAULT, D3DX_DEFAULT, D3DX_DEFAULT, 0,
    FMT.UNKNOWN, D3DPOOL_MANAGED, D3DX_DEFAULT, D3DX_DEFAULT, 0, 0, 0, out]);

/**
 * The textures made of an image: the name, its type, the sizes it is asked by and what the Ex
 * form's arguments from them on say.
 *
 * @type {[string, number, string, (rest: number[]) => TextureAsk][]}
 */
const MADE = [
    ['Texture', RTYPE.TEXTURE, 'UINT Width, UINT Height', askOf],
    ['CubeTexture', RTYPE.CUBETEXTURE, 'UINT Size', ([edge, ...rest])=>askOf([edge, edge,
        ...rest])],
    ['VolumeTexture', RTYPE.VOLUMETEXTURE, 'UINT Width, UINT Height, UINT Depth', volumeAskOf],
];

/**
 * @param {TextureHost} host
 */
export function createTextureLoader(host){
    const { lockedRect, method: call } = createDeviceCalls(host);
    const { guest } = host;
    const images = createImageCache(host.images);
    const sourcesOf = createImageSources(host);
    const { describe, infoOf, read, sources, storage } = sourcesOf;
    const surfaces = createLevelLoaders(host, sourcesOf);

    /** @param {number[]} args */
    const imageInfo = ([data, size, info])=>{
        if (!wholeAddress(data) || !(size >>> 0))
        {
            return D3DERR_INVALIDCALL;
        }
        return describe('D3DXGetImageInfoFromFileInMemory', sources.memory(data, size), info);
    };

    /**
     * The levels a create writes into the texture it makes: read in place
     * where the run's cache keeps the decode of the same file asked the same
     * way, else decoded from the file by `plan`. A cache hit remains on
     * loan through the last device call, so no backup of the file is needed.
     *
     * @param {string} api @param {Source} found @param {Work} work
     * @param {number} kind  the requested resource type
     * @param {(image: import('./images.js').Image) => import('./image-cache.js').Plain | number}
     *     plan  the image's texture, or the answer refusing it
     * @param {number} device @param {TextureAsk} ask @param {any} thread
     * @returns {Promise<number>}
     */
    const loadImage = async(work, api, found, device, ask, thread, kind, plan)=>{
        if (!found)
        {
            return D3DXERR_INVALIDDATA;
        }
        const dib = 'dib' in found;
        const data = dib ? found.dib : found;
        const source = data instanceof Uint8Array ? data : {
            address: data.address, length: data.size, fold: guest.foldBytes,
        };
        /** @param {import('./image-cache.js').Decoded} decoded */
        const send = async decoded=>{
            // Finish reading the caller's window before touching any guest output.
            await null;
            if (ask.info !== 0)
            {
                if (decoded.info instanceof DataView)
                {
                    for (let i = 0; i < INFO_WORDS * 4; i += 4)
                    {
                        guest.set32(ask.info + i, decoded.info.getUint32(i, true));
                    }
                }
                else
                {
                    guest.set32s(ask.info, decoded.info);
                }
            }
            return upload(device, decoded, {
                usage: ask.usage, pool: ask.pool, out: ask.out, thread,
            });
        };
        const kept = images.use(kind, ask, source, send, dib);
        if (kept)
        {
            return kept;
        }
        const input = source instanceof Uint8Array ? { bytes: source, borrowed: false }
            : imageInput(guest, source.address, source.length, work);
        if (!input)
        {
            return E_OUTOFMEMORY;
        }
        const { bytes: file, borrowed } = input;
        const image = read(api, file, work, undefined, dib);
        const plain = typeof image === 'number' ? image : plan(image);
        if (typeof plain === 'number')
        {
            return plain;
        }
        if (decodedFrom(plain, file))
        {
            images.keep(kind, ask, file, plain, dib);
        }
        if (borrowed)
        {
            for (const levels of plain.faces)
            {
                for (let i = 0; i < levels.length; i++)
                {
                    if (inFile(file, levels[i]))
                    {
                        const held = storage(work, levels[i]);
                        if (!held)
                        {
                            return E_OUTOFMEMORY;
                        }
                        levels[i] = held;
                    }
                }
            }
        }
        return send(plainDecoded(plain));
    };

    /**
     * A loader's handler: the device, where the image is, and what is asked, from its arguments;
     * then the image read, a texture of what was asked made of it, and its levels written.
     *
     * @param {string} api @param {number} type  D3DRESOURCETYPE.
     * @param {(args: number[]) => { device: number, given: boolean,
     *     found: Found, ask: TextureAsk }} parse
     *     `given` false where the call names no image at all.
     * @returns {(args: number[]) => number | Promise<number>}
     */
    const loader = (api, type, parse)=>args=>{
        const { device, given, found, ask } = parse(args.map(wholeAddress));
        if (ask.out !== 0)
        {
            guest.setPtr(ask.out, 0);
        }
        if (device === 0 || !given || ask.out === 0 || loadFilter(ask.filter) === null
            || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const thread = host.currentThread?.();
        return found(bytes=>textureWork(guest, work=>loadImage(work, api, bytes, device, ask,
            thread, type, image=>planned(work, api, image, ask, type))));
    };

    /**
     * The texture an image makes of what was asked, or the answer refusing it.
     *
     * @param {Work} work @param {string} api @param {import('./images.js').Image} image
     * @param {TextureAsk} ask @param {number} type
     */
    const planned = (work, api, image, ask, type)=>{
        const plan = planLevels(work, image, { ...ask,
            colorKey: keyFor(ask.colorKey, image.format, guest.pointerSize) }, type);
        if (!plan)
        {
            host.divergence?.(api, 'answered E_FAIL: the file is not a cube map');
            return E_FAIL;
        }
        if (plan.wanted !== plan.target)
        {
            host.divergence?.(api, `format ${plan.wanted} is not one this loader writes: `
                + 'A8R8G8B8 instead');
        }
        return { ...plan, info: infoOf(plan.source) };
    };

    /**
     * @param {GuestMethod} method @param {number | null} filled
     * @param {number | null} placed @param {boolean} unwinding
     */
    const releaseTextures = async(method, filled, placed, unwinding)=>{
        let failure;
        for (const object of [filled, placed])
        {
            if (object === null)
            {
                continue;
            }
            try
            {
                await method(object, UNKNOWN_RELEASE, []);
            }
            catch (e){
                if (unwinding || failure)
                {
                    host.divergence?.('D3DX', `Release after a failed upload also failed: ${e}`);
                }
                else
                {
                    failure = { error: e };
                }
            }
        }
        if (failure)
        {
            throw failure.error;
        }
    };

    /**
     * The texture made on the device and its levels written: a cube
     * texture's face by face, a volume's level by level, each its slices.
     *
     * @param {number} device @param {import('./image-cache.js').Decoded} plan
     * @param {{ usage: number, pool: number, out: number, thread: any }} asked
     * @returns {Promise<number>}
     */
    const upload = async(device, plan, { usage, pool, out, thread })=>{
        // The bridge places a call into the guest below the host call in flight,
        // and this one is in flight only once its handler has returned its promise.
        await null;
        const heap = /** @type {NonNullable<TextureHost['heap']>} */ (host.heap);
        // The texture's out pointer, then its lock: a rectangle, or a box, which is no
        // longer than one.
        const scratch = heap.allocate(POINTER_BYTES + LOCKED_RECT_BYTES);
        const locked = scratch + POINTER_BYTES;
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        /** @param {number} object @param {number} slot @param {number[]} rest */
        const method = (object, slot, rest)=>call(thread, object, slot, rest);
        let failed = D3D_OK;
        /** @param {number} given @param {number} into @returns {Promise<number | null>} */
        const create = async(given, into)=>{
            guest.setPtr(scratch, 0);
            const answer = plan.cube
                ? await method(device, DEVICE.CreateCubeTexture, [plan.w, plan.count, given,
                    plan.target, into, scratch, 0])
                : plan.depth
                    ? await method(device, DEVICE.CreateVolumeTexture, [plan.w, plan.h,
                        plan.depth, plan.count, given, plan.target, into, scratch, 0])
                    : await method(device, DEVICE.CreateTexture, [plan.w, plan.h, plan.count,
                        given, plan.target, into, scratch, 0]);
            if (answer !== D3D_OK)
            {
                failed = answer;
                return null;
            }
            return guest.ptr(scratch);
        };
        // Each successful create is ours until we publish its pointer.
        /** @type {number | null} */
        let filled = null;
        /** @type {number | null} */
        let placed = null;
        let unwinding = false;
        try
        {
            const lockable = pool !== D3DPOOL_DEFAULT || (usage & D3DUSAGE_DYNAMIC) !== 0;
            filled = await create(lockable ? usage : 0,
                lockable ? pool : D3DPOOL_SYSTEMMEM);
            if (filled === null)
            {
                return failed;
            }
            for (let face = 0; face < (plan.cube ? 6 : 1); face++)
            {
                // A cube texture's LockRect and UnlockRect name the face first.
                const which = plan.cube ? [face] : [];
                for (let level = 0; level < plan.count; level++)
                {
                    // LockBox and UnlockBox stand where LockRect and UnlockRect
                    // do; the box has a slice pitch between the row pitch and the bits.
                    const answer = await method(filled, TEXTURE.LockRect, [...which, level,
                        locked, 0, 0]);
                    if (answer !== D3D_OK)
                    {
                        return answer;
                    }
                    try
                    {
                        // A box's pointer follows two pitches at both widths.
                        const pitch = guest.u32(locked);
                        const slicePitch = plan.depth ? guest.u32(locked + 4) : 0;
                        const bits = plan.depth ? guest.ptr(locked + 8)
                            : lockedRect(locked).bits;
                        const { rowBytes, rows } = layoutOf(plan.target,
                            Math.max(1, plan.w >> level), Math.max(1, plan.h >> level));
                        const slices = plan.depth ? Math.max(1, plan.depth >> level) : 1;
                        // Written from where the decode is, in place.
                        const bytes = plan.level(face, level);
                        const packed = pitch === rowBytes;
                        const contiguous = packed && (slices === 1 || slicePitch === rows * pitch)
                            && bytes.length === slices * rows * pitch;
                        const chunk = contiguous ? bytes.length : packed ? rows * rowBytes
                            : rowBytes;
                        const planes = contiguous ? 1 : slices;
                        const lines = packed ? 1 : rows;
                        let from = 0;
                        for (let z = 0; z < planes; z++)
                        {
                            for (let row = 0; row < lines; row++)
                            {
                                guest.setBytes(bits + z * slicePitch + row * pitch, contiguous
                                    ? bytes : bytes.subarray(from, from + chunk));
                                from += chunk;
                            }
                        }
                    }
                    finally
                    {
                        await method(filled, TEXTURE.UnlockRect, [...which, level]);
                    }
                }
            }
            if (lockable)
            {
                guest.setPtr(out, filled);
                filled = null;
                return D3D_OK;
            }
            placed = await create(usage, pool);
            if (placed === null)
            {
                return failed;
            }
            const answer = await method(device, DEVICE.UpdateTexture, [filled, placed]);
            if (answer !== D3D_OK)
            {
                return answer;
            }
            const temporary = filled;
            filled = null;
            await method(temporary, UNKNOWN_RELEASE, []);
            guest.setPtr(out, placed);
            placed = null;
            return D3D_OK;
        }
        catch (e){
            unwinding = true;
            throw e;
        }
        finally
        {
            heap.free(scratch);
            if (filled !== null || placed !== null)
            {
                await releaseTextures(method, filled, placed, unwinding);
            }
        }
    };

    /** @type {Record<string, { sig: string, handler: (args: number[]) => any }>} */
    const exports = {
        D3DXGetImageInfoFromFileInMemory: {
            sig: 'HRESULT D3DXGetImageInfoFromFileInMemory(LPCVOID pSrcData, '
                + 'UINT SrcDataSize, D3DXIMAGE_INFO *pSrcInfo)',
            handler: imageInfo,
        },
    };
    /**
     * Where the image is: the arguments that say it, and what they say.
     *
     * @typedef {{ name: string, args: string, count: number,
     *     of: (api: string, args: number[]) => { given: boolean, found: Found } }} From
     */
    /** @type {From[]} */
    const places = [{ name: 'FileInMemory', args: 'LPCVOID pSrcData, UINT SrcDataSize', count: 2,
        of: (_api, [data, size])=>({ given: data !== 0 && size !== 0,
            found: use=>use(sources.memory(data, size)) }) }];
    for (const [suffix, text, string] of /** @type {const} */ ([['A', guest.A, 'LPCSTR'],
        ['W', guest.W, 'LPCWSTR']]))
    {
        places.push({ name: `File${suffix}`, args: `${string} pSrcFile`, count: 1,
            of: (api, [path])=>({ given: path !== 0,
                found: use=>sources.file(api, path, text, use) }) });
        places.push({ name: `Resource${suffix}`, count: 2,
            args: `HMODULE hSrcModule, ${string} pSrcResource`,
            of: (api, [module, name])=>({ given: true,
                found: use=>sources.resource(api, module, name, text, use) }) });
        const ofFile = `D3DXGetImageInfoFromFile${suffix}`;
        exports[ofFile] = {
            sig: `HRESULT ${ofFile}(${string} pSrcFile, D3DXIMAGE_INFO *pSrcInfo)`,
            handler: ([file, info])=>(file === 0 ? D3DERR_INVALIDCALL
                : sources.file(ofFile, file, text, async bytes=>describe(ofFile, bytes, info))) };
        const ofResource = `D3DXGetImageInfoFromResource${suffix}`;
        exports[ofResource] = {
            sig: `HRESULT ${ofResource}(HMODULE hSrcModule, ${string} pSrcResource, `
                + 'D3DXIMAGE_INFO *pSrcInfo)',
            handler: ([module, name, info])=>sources.resource(ofResource, module, name, text,
                async bytes=>describe(ofResource, bytes, info)) };
    }
    for (const [name, type, sizes, askFor] of MADE)
    {
        for (const { name: place, args: given, count, of } of places)
        {
            const api = `D3DXCreate${name}From${place}`;
            const suffix = /[AW]$/.exec(place)?.[0] ?? '';
            const ex = `${api.slice(0, api.length - suffix.length)}Ex${suffix}`;
            const out = `LPDIRECT3D${name.toUpperCase()}9 *pp${name}`;
            exports[api] = {
                sig: `HRESULT ${api}(LPDIRECT3DDEVICE9 pDevice, ${given}, ${out})`,
                handler: loader(api, type, ([device, ...rest])=>({ device, ...of(api, rest),
                    ask: plainAsk(rest[count]) })) };
            exports[ex] = {
                sig: `HRESULT ${ex}(LPDIRECT3DDEVICE9 pDevice, ${given}, ${sizes}, `
                    + 'UINT MipLevels, DWORD Usage, D3DFORMAT Format, D3DPOOL Pool, DWORD Filter, '
                    + 'DWORD MipFilter, D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo, '
                    + `PALETTEENTRY *pPalette, ${out})`,
                handler: loader(ex, type, ([device, ...rest])=>({ device, ...of(ex, rest),
                    ask: askFor(rest.slice(count)) })) };
        }
    }

    return { exports: { ...exports, ...surfaces.exports }, imageInfo,
        fromMemory: exports.D3DXCreateTextureFromFileInMemoryEx.handler,
        loadSurface: surfaces.loadSurface, loadSurfaceFromMemory: surfaces.loadSurfaceFromMemory };
}
