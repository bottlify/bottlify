/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { DEVICE, LOCKED_RECT_BYTES, POINTER_BYTES, SURFACE, TEXTURE, UNKNOWN_RELEASE,
    createDeviceCalls } from './device.js';
import { ImageError, readBmp, readDds, readImage } from './images.js';
import { FMT, isCompressed, isCopyable, isSupported, keptAsIs, layoutOf } from './formats.js';
import { texelsOf } from '../images-rust/texels.js';
import { ImageBytes, encodedImage } from '../../media/internal/encoded-image.js';
import { guestFields } from '../../../system/port.js';
import { roomDenied } from '../../../system/byte-range.js';
import { imageInput, imageWork } from '../common/image-work.js';
import { wholeAddress } from '../common/pointers.js';
import { NO_ROOM } from '../kernel32/vfs.js';
import { readLevel, textureWork, writeRows } from './texture-work.js';
import {
    createImageCache, decodedFrom, inFile, plainDecoded, INFO_WORDS,
    D3DRTYPE_TEXTURE, D3DRTYPE_CUBETEXTURE, D3DRTYPE_VOLUMETEXTURE,
} from './image-cache.js';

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
 * D3DX_DEFAULT, D3DX_DEFAULT_NONPOW2 and D3DX_FROM_FILE; the levels the file
 * does not hold are made with a box filter; a colour key replaces the texels
 * of that colour with transparent black. A cube texture is made only from a
 * cube map (a DDS file with all six faces), and a texture only from a file
 * that is not one. A volume texture is made of a volume DDS's own levels, its
 * size the file's, converted only to the format asked.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DXERR_INVALIDDATA = 0x88760b59;
const E_OUTOFMEMORY = 0x8007000e;
const D3DLOCK_READONLY = 0x10;
/** D3DSURFACE_DESC: Format, Type, Usage, Pool, MultiSampleType, MultiSampleQuality, Width, Height. */
const SURFACE_DESC_BYTES = 32;

export const D3DX_DEFAULT = 0xffffffff;
const D3DX_DEFAULT_NONPOW2 = 0xfffffffe;
export const D3DX_FROM_FILE = 0xfffffffd;

const D3DPOOL_DEFAULT = 0;
const D3DPOOL_MANAGED = 1;
const D3DPOOL_SYSTEMMEM = 2;
const D3DUSAGE_RENDERTARGET = 0x1;
const D3DUSAGE_DYNAMIC = 0x200;
const D3DTEXF_NONE = 0;
const RT_BITMAP = 2;
const RT_RCDATA = 10;

/** What of a surface is read or written; `drawn`: it is a render target of the default pool.
 * @typedef {{ format: number, width: number, height: number, drawn?: boolean }} SurfaceArea */

/**
 * @typedef {Object} TextureHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 * @property {(path: string, use: (bytes: Uint8Array) => Promise<number>) =>
 *     Promise<number | typeof NO_ROOM | null>} [withHeldFile]
 *     `use` on a file read into the program's heap for the FromFile loaders, held
 *     until `use` is done (`vfs.js` withHeldFile); null when there is no such file.
 * @property {import('../common/image-work.js').ResourceReader} [resource]
 *     A module's resource, for the FromResource loaders.
 * @property {import('../../cache/module.js').CacheSpace} images
 *     Where the loaders keep the images they decoded: the run's cache, for every
 *     process of it (`image-cache.js`).
 */

/** @typedef {(object: number, slot: number, rest: number[]) => Promise<number>} GuestMethod */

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
 * @property {number} mips
 * @property {number} usage
 * @property {number} format
 * @property {number} pool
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
const askOf = ([width, height, mips, usage, format, pool, , , colorKey, info, , out])=>
    ({ width, height, mips, usage, format, pool, colorKey, info, out });

/**
 * What the forms without Ex mean, as the documentation gives it: sizes and a
 * full chain of levels from the file, its format, the managed pool, no
 * colour key.
 *
 * @param {number} out
 */
const plainAsk = out=>askOf([D3DX_DEFAULT, D3DX_DEFAULT, D3DX_DEFAULT, 0, FMT.UNKNOWN,
    D3DPOOL_MANAGED, D3DX_DEFAULT, D3DX_DEFAULT, 0, 0, 0, out]);

/** @param {number} value */
const nextPowerOfTwo = value=>2 ** Math.ceil(Math.log2(Math.max(1, value)));

/** A size argument, as D3DX reads it. @param {number} asked @param {number} file */
function sizeOf(asked, file){
    if (asked === 0 || asked === D3DX_DEFAULT_NONPOW2 || asked === D3DX_FROM_FILE)
    {
        return file;
    }
    return asked === D3DX_DEFAULT ? nextPowerOfTwo(file) : asked;
}

/**
 * The format a file's texels go into when the program names none: the file's
 * own where this loader can write it, else the nearest that holds as much.
 *
 * @param {number} file
 */
function formatFromFile(file){
    if (isSupported(file) && file !== FMT.R8G8B8)
    {
        return file;
    }
    // A palette entry carries an alpha (peFlags), so P8's nearest is A8R8G8B8, as the
    // format table Wine's d3dx9 conformance tests hold to gives P8 eight bits of it.
    return file === FMT.R8G8B8 ? FMT.X8R8G8B8 : FMT.A8R8G8B8;
}

/**
 * @param {TextureHost} host
 */
export function createTextureLoader(host){
    const { lockedRect, method: call } = createDeviceCalls(host);
    const { guest } = host;
    const pixels = ()=>texelsOf(guest.run);
    const images = createImageCache(host.images);

    /**
     * D3DXIMAGE_INFO's words for an image.
     *
     * @param {import('./images.js').Image} image @returns {number[]}
     */
    const infoOf = image=>[image.width, image.height, image.depth ?? 1, image.mipLevels,
        image.format, image.depth ? D3DRTYPE_VOLUMETEXTURE : image.faces ? D3DRTYPE_CUBETEXTURE
            : D3DRTYPE_TEXTURE, image.fileFormat];

    /**
     * Writes D3DXIMAGE_INFO.
     *
     * @param {number} at @param {import('./images.js').Image} image
     */
    const writeInfo = (at, image)=>guest.set32s(at, infoOf(image));

    /**
     * A string argument, a path or a resource's name, narrow or wide.
     *
     * @param {number} at @param {boolean} wide
     */
    const nameAt = (at, wide)=>guest.text(at, wide, wide ? 1024 * 2 : 1024);

    /**
     * The ways to an image file's bytes, each null when there are none.
     */
    const sources = {
        /** @param {number} data @param {number} size */
        memory: (data, size)=>({ address: data, size: size >>> 0 }),
        /**
         * @param {string} api @param {number} at @param {boolean} wide
         * @param {(bytes: Uint8Array | null) => Promise<number>} use
         * @returns {Promise<number>}
         */
        file: async(api, at, wide, use)=>{
            const path = nameAt(at, wide);
            if (!host.withHeldFile)
            {
                host.divergence?.(api, `no file reader is given to this layer: ${path}`);
                return use(null);
            }
            const answer = await host.withHeldFile(path, use);
            if (answer === NO_ROOM)
            {
                return E_OUTOFMEMORY;
            }
            if (answer === null)
            {
                // Windows answers the same for a file that is not there; said all the
                // same, since a file a bottle lacks is the usual reason.
                host.divergence?.(api, `answered D3DXERR_INVALIDDATA: no file ${path}`);
                return use(null);
            }
            return answer;
        },
        /**
         * @param {string} api @param {number} module @param {number} name @param {boolean} wide
         * @param {(bytes: Source) => Promise<number>} use
         * @returns {Promise<number>}
         */
        resource: async(api, module, name, wide, use)=>{
            const resource = wholeAddress(name);
            const key = resource < 0x10000 ? resource : nameAt(resource, wide);
            if (!host.resource)
            {
                host.divergence?.(api, `no resource reader is given to this layer: ${key}`);
                return use(null);
            }
            const data = host.resource(wholeAddress(module), key, RT_RCDATA);
            const file = data && 'then' in data ? await data : data;
            if (file)
            {
                return use(file);
            }
            const bitmap = host.resource(wholeAddress(module), key, RT_BITMAP);
            const dib = bitmap && 'then' in bitmap ? await bitmap : bitmap;
            return use(dib && { dib });
        },
    };

    /**
     * The file read, or the answer a loader gives for one it cannot read.
     *
     * @param {string} api
     * @param {Uint8Array | { header: import('../../../system/port.js').GuestFields,
     *     length: number }} bytes
     * @param {Work} work @param {number} [ddsSize] @param {boolean} [dib]
     * @returns {import('./images.js').Image | number}
     */
    const read = (api, bytes, work, ddsSize, dib = false)=>{
        try
        {
            if (!(bytes instanceof Uint8Array))
            {
                return readDds(bytes.header, bytes.length);
            }
            return dib ? readBmp(bytes, work, true) : readImage(bytes, work, ddsSize);
        }
        catch (e){
            if (roomDenied(e))
            {
                return E_OUTOFMEMORY;
            }
            if (!(e instanceof ImageError))
            {
                throw e;
            }
            host.divergence?.(api, `answered D3DXERR_INVALIDDATA: ${e.message}`);
            return D3DXERR_INVALIDDATA;
        }
    };

    // Keep an immutable payload only where the input loan ends before
    // the last device read. A cropped plane needs just its packed rows.
    /** @param {Work} work @param {Uint8Array | number} source */
    const storage = (work, source)=>{
        try
        {
            return typeof source === 'number' ? work.allocate(source)
                : encodedImage(source, undefined, work);
        }
        catch (e){
            if (roomDenied(e))
            {
                return null;
            }
            throw e;
        }
    };

    /**
     * @param {Work} work @param {string} api @param {Source} found
     * @param {boolean} describeSource
     */
    const flatImageOf = async(work, api, found, describeSource)=>{
        if (!found)
        {
            return D3DXERR_INVALIDDATA;
        }
        const fileAt = 'dib' in found ? found.dib : found;
        const input = fileAt instanceof Uint8Array ? { bytes: fileAt, borrowed: false }
            : imageInput(guest, fileAt.address, fileAt.size, work);
        if (!input)
        {
            return E_OUTOFMEMORY;
        }
        const { bytes: file, borrowed } = input;
        const image = read(api, file, work, undefined, 'dib' in found);
        if (typeof image === 'number')
        {
            return image;
        }
        if (image.depth)
        {
            host.divergence?.(api, 'answered D3DXERR_INVALIDDATA: a volume: not a 2D texture');
            return D3DXERR_INVALIDDATA;
        }
        const first = image.levels[0];
        if (borrowed && inFile(file, first.data))
        {
            const bytes = storage(work, first.data);
            if (!bytes)
            {
                return E_OUTOFMEMORY;
            }
            first.data = bytes;
        }
        // Keep only the selected level, but describe the complete source before
        // releasing the other faces and mip levels.
        return { first, width: image.width, height: image.height,
            info: describeSource ? infoOf(image) : null };
    };

    /**
     * D3DXGetImageInfoFromFile's family: the description of an image wherever
     * it is.
     *
     * @param {string} api @param {Source} found @param {number} info
     * @returns {number}
     */
    const describe = (api, found, info)=>{
        if (!found)
        {
            return D3DXERR_INVALIDDATA;
        }
        // With nowhere to put it nothing is read: that there is a file is all it says.
        if (wholeAddress(info) === 0)
        {
            return D3D_OK;
        }
        const file = 'dib' in found ? found.dib : found;
        return imageWork(guest.run, work=>{
            const dib = 'dib' in found;
            if (file instanceof Uint8Array)
            {
                return described(read(api, file, work, file.length, dib), info);
            }
            const { address, size: length } = file;
            if (!dib && length >= 128 && guest.u32(address) === 0x20534444)
            {
                const header = guestFields(guest, address, 128);
                return described(read(api, { header, length }, work), info);
            }
            const input = imageInput(guest, address, length, work);
            return input ? described(read(api, input.bytes, work, length, dib), info)
                : E_OUTOFMEMORY;
        });
    };

    /**
     * @param {import('./images.js').Image | number} image @param {number} info
     * @returns {number}
     */
    const described = (image, info)=>{
        if (typeof image === 'number')
        {
            return image;
        }
        writeInfo(info, image);
        return D3D_OK;
    };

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
     * Every loader's work, once its handler has returned: the image read, a
     * texture (or cube texture) of what was asked made of it, and its levels
     * written.
     *
     * @param {string} api @param {number} device
     * @param {Source} found @param {Work} work
     * @param {TextureAsk} ask @param {boolean} cube @param {any} thread
     * @returns {Promise<number>}
     */
    const build = (work, api, device, found, ask, cube, thread)=>loadImage(work, api, found,
        device, ask, thread, cube ? D3DRTYPE_CUBETEXTURE : D3DRTYPE_TEXTURE,
        image=>textureOf(work, api, image, ask, cube));

    /**
     * The texture (or cube texture) of what was asked an image makes, its
     * levels in the texture's format, or the answer refusing it.
     *
     * @param {Work} work @param {string} api @param {import('./images.js').Image} image
     * @param {TextureAsk} ask @param {boolean} cube
     * @returns {import('./image-cache.js').Plain | number}
     */
    const textureOf = (work, api, image, ask, cube)=>{
        if (image.depth)
        {
            host.divergence?.(api, 'answered D3DXERR_INVALIDDATA: a volume: not a 2D texture');
            return D3DXERR_INVALIDDATA;
        }
        if (cube !== Boolean(image.faces))
        {
            host.divergence?.(api, `answered D3DXERR_INVALIDDATA: ${cube
                ? 'the file is not a cube map' : 'a cube map: not a 2D texture'}`);
            return D3DXERR_INVALIDDATA;
        }
        const w = sizeOf(ask.width, image.width);
        const h = cube ? w : sizeOf(ask.height, image.height);
        let target = ask.format === FMT.UNKNOWN || ask.format === D3DX_FROM_FILE
            ? formatFromFile(image.format) : ask.format;
        if (!isSupported(target))
        {
            host.divergence?.(api, `format ${target} is not one this loader writes: A8R8G8B8 `
                + 'instead');
            target = FMT.A8R8G8B8;
        }
        const full = Math.floor(Math.log2(Math.max(w, h))) + 1;
        const mips = ask.mips;
        const count = mips === 0 || mips === D3DX_DEFAULT ? full
            : mips === D3DX_FROM_FILE ? Math.min(full, image.mipLevels) : Math.min(full, mips);
        const faces = (image.faces ?? [image.levels]).map(levels=>
            levelsOf(work, levels, w, h, count, target, ask.colorKey));
        return { info: infoOf(image), w, h, depth: 0, count, target, cube, faces };
    };

    /**
     * A volume loader's work: the file's levels as they are, in the format
     * asked. D3DX would resize a volume asked another size and make the
     * levels the file lacks; this keeps the file's, and says so.
     *
     * @param {string} api @param {number} device
     * @param {Source} found @param {Work} work
     * @param {TextureAsk & { depth: number }} ask @param {any} thread
     * @returns {Promise<number>}
     */
    const buildVolume = (work, api, device, found, ask, thread)=>loadImage(work, api, found,
        device, ask, thread, D3DRTYPE_VOLUMETEXTURE, image=>volumeOf(work, api, image, ask));

    /**
     * The volume texture an image makes: its levels, each its slices packed,
     * in the format asked; or the answer refusing it.
     *
     * @param {Work} work @param {string} api @param {import('./images.js').Image} image
     * @param {TextureAsk & { depth: number }} ask
     * @returns {import('./image-cache.js').Plain | number}
     */
    const volumeOf = (work, api, image, ask)=>{
        if (!image.depth || !image.volume)
        {
            host.divergence?.(api, `answered D3DXERR_INVALIDDATA: ${image.depth
                ? `a volume of format ${image.format}, not read` : 'not a volume'}`);
            return D3DXERR_INVALIDDATA;
        }
        /** @param {number} asked @param {number} file */
        const kept = (asked, file)=>asked === 0 || asked === file || asked >= D3DX_FROM_FILE;
        if (!kept(ask.width, image.width) || !kept(ask.height, image.height)
            || !kept(ask.depth, image.depth))
        {
            host.divergence?.(api, `asked ${ask.width}x${ask.height}x${ask.depth}: the `
                + `file's ${image.width}x${image.height}x${image.depth} is kept`);
        }
        const target = ask.format === FMT.UNKNOWN || ask.format === D3DX_FROM_FILE
            ? image.format : ask.format;
        const held = image.volume.length;
        const count = ask.mips === 0 || ask.mips >= D3DX_FROM_FILE ? held
            : Math.min(held, ask.mips);
        if (!isSupported(target))
        {
            return D3DERR_INVALIDCALL;
        }
        const faces = [image.volume.slice(0, count).map(slices=>{
            const [{ width, height, format, data }] = slices;
            // readDds keeps a volume's slices consecutive within each level.
            if (format === target)
            {
                return new Uint8Array(data.buffer, data.byteOffset, data.length * slices.length);
            }
            const { rowBytes, rows } = layoutOf(target, width, height);
            const size = rowBytes * rows;
            const out = work.allocate(size * slices.length);
            const mark = work.head;
            const scratch = format !== FMT.A8R8G8B8 && target !== FMT.A8R8G8B8
                ? work.allocate(width * height * 4) : null;
            for (let z = 0; z < slices.length; z++)
            {
                const into = out.subarray(z * size, (z + 1) * size);
                const source = slices[z].data;
                const bgra = format === FMT.A8R8G8B8 ? source
                    : pixels().decode(format, source, width, height, scratch ?? into);
                if (target !== FMT.A8R8G8B8)
                {
                    pixels().encode(target, bgra, width, height, into);
                }
            }
            work.rewind(mark);
            return out;
        })];
        return { info: infoOf(image), w: image.width, h: image.height, depth: image.depth, count,
            target, cube: false, faces };
    };

    /**
     * A volume loader's handler, as `loader` is a texture loader's.
     *
     * @param {string} api
     * @param {(args: number[]) => { device: number, given: boolean,
     *     found: Found, ask: TextureAsk & { depth: number } }} parse
     * @returns {(args: number[]) => number | Promise<number>}
     */
    const volumeLoader = (api, parse)=>args=>{
        const { device, given, found, ask } = parse(args.map(wholeAddress));
        if (ask.out !== 0)
        {
            guest.setPtr(ask.out, 0);
        }
        if (device === 0 || !given || ask.out === 0 || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const thread = host.currentThread?.();
        return found(bytes=>textureWork(guest, work=>
            buildVolume(work, api, device, bytes, ask, thread)));
    };

    /**
     * The Ex form's arguments after the image's source: Width, Height, Depth, then
     * as a texture's.
     *
     * @param {number[]} rest
     */
    const volumeAskOf = ([width, height, depth, ...rest])=>({ ...askOf([width, height,
        ...rest]), depth });
    /** @param {number} out */
    const plainVolumeAsk = out=>({ ...plainAsk(out), depth: D3DX_DEFAULT });

    /**
     * A loader's handler: the device, where the image is, and what is asked,
     * from its arguments.
     *
     * @param {string} api @param {boolean} cube
     * @param {(args: number[]) => { device: number, given: boolean,
     *     found: Found, ask: TextureAsk }} parse
     *     `given` false where the call names no image at all.
     * @returns {(args: number[]) => number | Promise<number>}
     */
    const loader = (api, cube, parse)=>args=>{
        const { device, given, found, ask } = parse(args.map(wholeAddress));
        if (ask.out !== 0)
        {
            guest.setPtr(ask.out, 0);
        }
        if (device === 0 || !given || ask.out === 0 || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const thread = host.currentThread?.();
        return found(bytes=>textureWork(guest, work=>
            build(work, api, device, bytes, ask, cube, thread)));
    };

    const fromMemory = loader('D3DXCreateTextureFromFileInMemoryEx', false,
        ([device, data, size, ...rest])=>({ device, given: data !== 0 && size !== 0,
            found: use=>use(sources.memory(data, size)), ask: askOf(rest) }));

    /**
     * The bytes of each level in the texture's format.
     *
     * @param {Work} work
     * @param {import('./images.js').Level[]} held  The file's levels, largest first.
     * @param {number} w @param {number} h
     * @param {number} count @param {number} target @param {number} colorKey
     * @returns {Uint8Array[]}
     */
    const levelsOf = (work, held, w, h, count, target, colorKey)=>{
        const scratch = new ImageBytes(work.run);
        try
        {
            return convertLevels(work, scratch, held, w, h, count, target, colorKey);
        }
        finally
        {
            scratch.release();
        }
    };

    /**
     * @param {Work} work @param {Work} scratch
     * @param {import('./images.js').Level[]} held
     * @param {number} w @param {number} h
     * @param {number} count @param {number} target @param {number} colorKey
     */
    const convertLevels = (work, scratch, held, w, h, count, target, colorKey)=>{
        const plane = target === FMT.A8R8G8B8 ? work : scratch;
        /** @type {Uint8Array[]} */
        const out = [];
        /** @type {Uint8Array | null} */
        let previous = null;
        for (let level = 0; level < count; level++)
        {
            const lw = Math.max(1, w >> level);
            const lh = Math.max(1, h >> level);
            const own = held[level];
            const fits = own && own.width === lw && own.height === lh;
            if (fits)
            {
                scratch.rewind(-1);
            }
            if (fits && own.format === target && colorKey === 0)
            {
                // A compressed or deep level already in the format asked for
                // goes as it is.
                out.push(own.data);
                previous = null;
                continue;
            }
            /** @type {Uint8Array} */
            let bgra;
            if (fits)
            {
                bgra = keptAsIs(own.format)
                    ? pixels().decode(own.format, own.data, lw, lh, plane)
                    : colorKey ? encodedImage(own.data, undefined, plane) : own.data;
            }
            else if (previous && level > 0)
            {
                // Only an encoded mip's private decode may be reduced in place.
                const reuse = plane === scratch && previous !== held[level - 1]?.data;
                bgra = pixels().halve(previous, Math.max(1, w >> (level - 1)),
                    Math.max(1, h >> (level - 1)), reuse ? previous.subarray(0, lw * lh * 4)
                        : plane);
            }
            else
            {
                const top = held[0];
                const into = plane.allocate(lw * lh * 4);
                const mark = scratch.head;
                const texels = keptAsIs(top.format)
                    ? pixels().decode(top.format, top.data, top.width, top.height, scratch)
                    : top.data;
                bgra = pixels().resample(texels, top.width, top.height, lw, lh, into);
                scratch.rewind(mark);
            }
            if (colorKey !== 0)
            {
                applyColorKey(bgra, colorKey);
            }
            previous = bgra;
            out.push(target === FMT.A8R8G8B8 ? bgra
                : pixels().encode(target, bgra, lw, lh, work));
        }
        return out;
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

    /**
     * Read packed bits for a copy or decoded BGRA for conversion while the
     * source is available. Only the run's bytes survive until the destination lock.
     *
     * @param {Work} work
     *
     * @param {string} api @param {any} thread  the caller's, taken before anything is awaited
     * @param {number} dest @param {number} destRect @param {number} colorKey
     * @param {(method: GuestMethod, scratch: number)
     *     => Promise<number | SurfaceArea>} sourceArea
     * @param {(area: SurfaceArea, method: GuestMethod,
     *     scratch: number, copy: boolean) => Promise<number | Uint8Array>} readSource
     * @param {(method: GuestMethod) => Promise<number>} [copyOnDevice]  asked of a copy as it is
     *     between two render targets
     * @returns {Promise<number>}
     */
    const intoSurface = async(work, api, thread, dest, destRect, colorKey, sourceArea, readSource,
        copyOnDevice)=>
    {
        // As for `upload`: the call into the guest goes below this one once it is in flight.
        await null;
        const heap = /** @type {NonNullable<TextureHost['heap']>} */ (host.heap);
        const scratch = heap.allocate(SURFACE_DESC_BYTES + LOCKED_RECT_BYTES);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        /** @type {GuestMethod} */
        const method = (object, slot, rest)=>call(thread, object, slot, rest);
        try
        {
            const from = await sourceArea(method, scratch);
            const to = await surfaceArea(method, scratch, dest, destRect);
            if (typeof from === 'number' || typeof to === 'number')
            {
                return typeof from === 'number' ? from : /** @type {number} */ (to);
            }
            // One format at one size with no key is a copy of the rows, as D3DX
            // makes it: a compressed one decoded and encoded again took the
            // Crysis demo's engine a tenth of its time, and changed its blocks.
            // A format with no codec here goes this way only.
            const copied = from.format === to.format && from.width === to.width
                && from.height === to.height && colorKey === 0;
            const converted = isSupported(from.format) && isSupported(to.format);
            if (!(converted || (copied && isCopyable(from.format)))
                || from.width <= 0 || from.height <= 0 || to.width <= 0 || to.height <= 0)
            {
                host.divergence?.(api, `answered D3DERR_INVALIDCALL:`
                    + ` format ${from.format} ${from.width}x${from.height} into format`
                    + ` ${to.format} ${to.width}x${to.height} is not a copy this loader makes`);
                return D3DERR_INVALIDCALL;
            }
            if (copyOnDevice && copied && from.drawn && to.drawn
                && await copyOnDevice(method) === D3D_OK)
            {
                return D3D_OK;
            }
            const packed = await readSource(from, method, scratch, copied);
            if (typeof packed === 'number')
            {
                return packed;
            }
            let bgra = copied ? null : packed;
            if (bgra && (from.width !== to.width || from.height !== to.height))
            {
                bgra = pixels().resample(bgra, from.width, from.height, to.width, to.height,
                    work);
            }
            if (bgra && colorKey !== 0)
            {
                applyColorKey(bgra, colorKey);
            }
            const bytes = bgra && to.format !== FMT.A8R8G8B8
                ? pixels().encode(to.format, bgra, to.width, to.height, work) : bgra ?? packed;
            const locked = scratch + SURFACE_DESC_BYTES;
            const write = layoutOf(to.format, to.width, to.height);
            /** The rows into a surface locked at `locked`. */
            const fill = ()=>{
                const { pitch, bits } = lockedRect(locked);
                writeRows(guest, bits, pitch, write.rows, bytes);
            };
            const answer = await method(dest, SURFACE.LockRect, [locked, destRect, 0]);
            if (answer === D3D_OK)
            {
                try
                {
                    fill();
                }
                finally
                {
                    await method(dest, SURFACE.UnlockRect, []);
                }
                return D3D_OK;
            }
            // A destination that will not lock - a render target's surface -
            // is written as D3DX writes one: into a system-memory surface of
            // its format, which the device then copies onto it (UpdateSurface).
            // A program that sets a render target's texels goes this way (XNA's
            // Texture2D.SetData on a RenderTarget2D, a game's map).
            const through = await throughCopy(method, dest, destRect, to, locked, fill);
            if (through !== D3D_OK)
            {
                host.divergence?.(api, `the destination would not lock`
                    + ` (0x${answer.toString(16)}) nor take a copy (0x${through.toString(16)})`);
                return answer;
            }
            return D3D_OK;
        }
        finally
        {
            heap.free(scratch);
        }
    };

    /**
     * What `use` answers with a surface's device, held for it.
     *
     * @param {GuestMethod} method @param {number} surface
     * @param {(device: number) => Promise<number>} use
     * @returns {Promise<number>}
     */
    const onDeviceOf = async(method, surface, use)=>{
        const heap = /** @type {NonNullable<TextureHost['heap']>} */ (host.heap);
        const room = heap.allocate(POINTER_BYTES);
        if (room === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.setPtr(room, 0);
        const answer = await method(surface, SURFACE.GetDevice, [room]);
        const device = answer === D3D_OK ? guest.ptr(room) : 0;
        heap.free(room);
        if (device === 0)
        {
            return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
        }
        try
        {
            return await use(device);
        }
        finally
        {
            await method(device, UNKNOWN_RELEASE, []);
        }
    };

    /**
     * A system-memory surface made on a surface's device, for `use` to carry bytes through where
     * the surface will not lock, and let go of after.
     *
     * @param {GuestMethod} method @param {number} surface
     * @param {{ format: number, width: number, height: number }} of  what is made
     * @param {(device: number, copy: number, room: number) => Promise<number>} use  `room`: 8 bytes
     */
    const withCopy = async(method, surface, { width, height, format }, use)=>{
        const heap = /** @type {NonNullable<TextureHost['heap']>} */ (host.heap);
        // The device's pointer, the copy's, and the room.
        const scratch = heap.allocate(3 * POINTER_BYTES + 8);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        const made = scratch + POINTER_BYTES;
        let device = 0;
        let copy = 0;
        try
        {
            guest.setPtr(scratch, 0);
            let answer = await method(surface, SURFACE.GetDevice, [scratch]);
            device = answer === D3D_OK ? guest.ptr(scratch) : 0;
            if (device === 0)
            {
                return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
            }
            guest.setPtr(made, 0);
            answer = await method(device, DEVICE.CreateOffscreenPlainSurface,
                [width, height, format, D3DPOOL_SYSTEMMEM, made, 0]);
            copy = answer === D3D_OK ? guest.ptr(made) : 0;
            if (copy === 0)
            {
                return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
            }
            return await use(device, copy, made + POINTER_BYTES);
        }
        finally
        {
            if (copy !== 0)
            {
                await method(copy, UNKNOWN_RELEASE, []);
            }
            if (device !== 0)
            {
                await method(device, UNKNOWN_RELEASE, []);
            }
            heap.free(scratch);
        }
    };

    /**
     * Writes an area of a surface that will not lock: into a copy, put onto the area's corner by
     * UpdateSurface.
     *
     * @param {GuestMethod} method @param {number} dest @param {number} destRect
     * @param {{ format: number, width: number, height: number }} to
     * @param {number} locked  Room for a D3DLOCKED_RECT.
     * @param {() => void} fill  Writes the rows into what is locked there.
     */
    const throughCopy = (method, dest, destRect, to, locked, fill)=>withCopy(method, dest, to,
        async(device, copy, corner)=>{
            const answer = await method(copy, SURFACE.LockRect, [locked, 0, 0]);
            if (answer !== D3D_OK)
            {
                return answer;
            }
            try
            {
                fill();
            }
            finally
            {
                await method(copy, SURFACE.UnlockRect, []);
            }
            guest.set32s(corner, destRect === 0
                ? [0, 0] : [guest.u32(destRect) | 0, guest.u32(destRect + 4) | 0]);
            return method(device, DEVICE.UpdateSurface, [copy, 0, dest, corner]);
        });

    /**
     * Reads a surface that will not lock, a render target's: all of it into a copy, by way of a
     * plain target where it is one of several samples a texel or no target itself, and `take` with
     * the copy locked.
     *
     * @param {GuestMethod} method @param {number} source @param {number} sourceRect
     * @param {number} scratch @param {() => void} take
     */
    const readThroughCopy = async(method, source, sourceRect, scratch, take)=>{
        const whole = await surfaceArea(method, scratch, source, 0);
        if (typeof whole === 'number')
        {
            return whole;
        }
        return withCopy(method, source, whole, async(device, copy, room)=>{
            let answer = await method(device, DEVICE.GetRenderTargetData, [source, copy]);
            if (answer !== D3D_OK)
            {
                guest.setPtr(room, 0);
                answer = await method(device, DEVICE.CreateRenderTarget,
                    [whole.width, whole.height, whole.format, 0, 0, 0, room, 0]);
                const plain = answer === D3D_OK ? guest.ptr(room) : 0;
                if (plain === 0)
                {
                    return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
                }
                try
                {
                    answer = await method(device, DEVICE.StretchRect, [source, 0, plain, 0, 0]);
                    answer = answer === D3D_OK
                        ? await method(device, DEVICE.GetRenderTargetData, [plain, copy]) : answer;
                }
                finally
                {
                    await method(plain, UNKNOWN_RELEASE, []);
                }
            }
            answer = answer === D3D_OK ? await method(copy, SURFACE.LockRect,
                [scratch + SURFACE_DESC_BYTES, sourceRect, D3DLOCK_READONLY]) : answer;
            if (answer !== D3D_OK)
            {
                return answer;
            }
            try
            {
                take();
            }
            finally
            {
                await method(copy, SURFACE.UnlockRect, []);
            }
            return D3D_OK;
        });
    };

    /**
     * A surface's format and the size of a rectangle of it, the whole surface
     * for a null one, and whether it is a render target of the default pool.
     *
     * @param {GuestMethod} method @param {number} scratch
     * @param {number} surface @param {number} rect
     */
    const surfaceArea = async(method, scratch, surface, rect)=>{
        const answer = await method(surface, SURFACE.GetDesc, [scratch]);
        if (answer !== D3D_OK)
        {
            return answer;
        }
        const format = guest.u32(scratch);
        const drawn = (guest.u32(scratch + 8) & D3DUSAGE_RENDERTARGET) !== 0
            && guest.u32(scratch + 12) === D3DPOOL_DEFAULT;
        const [left, top, right, bottom] = rect === 0
            ? [0, 0, guest.u32(scratch + 24), guest.u32(scratch + 28)]
            : [0, 4, 8, 12].map(at=>guest.u32(rect + at));
        return { format, width: right - left, height: bottom - top, drawn };
    };

    /**
     * The source's rectangle is read through its lock, brought to the destination's format and
     * size, and written through the destination's lock. A render target of the default pool is
     * copied to a surface that locks (`readThroughCopy`), as D3DX does, with no lock tried first,
     * which waits for all that is drawn; one such to another, unchanged, is the device's to copy:
     * Dead Space's back buffer every frame, 2 MB read back and sent again.
     *
     * @param {number[]} args @param {any} [thread]  whose call it answers, given past an await
     * @returns {number | Promise<number>}
     */
    const loadSurface = (args, thread = host.currentThread?.())=>{
        const [dest, , destRect, source, , sourceRect, , colorKey] = args.map(wholeAddress);
        if (dest === 0 || source === 0 || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const api = 'D3DXLoadSurfaceFromSurface';
        return textureWork(guest, work=>intoSurface(work, api, thread, dest, destRect, colorKey,
            (method, scratch)=>surfaceArea(method, scratch, source, sourceRect),
            async(from, method, scratch, copy)=>{
                const locked = scratch + SURFACE_DESC_BYTES;
                const lock = ()=>method(source, SURFACE.LockRect,
                    [locked, sourceRect, D3DLOCK_READONLY]);
                let answer = from.drawn ? D3DERR_INVALIDCALL : await lock();
                const rows = ()=>{
                    const { pitch, bits } = lockedRect(locked);
                    return readLevel(guest, work, bits, pitch, from, copy);
                };
                if (answer !== D3D_OK)
                {
                    /** @type {number | Uint8Array} */
                    let bytes = answer;
                    const through = await readThroughCopy(method, source, sourceRect, scratch, ()=>{
                        bytes = rows();
                    });
                    if (through === D3D_OK)
                    {
                        return bytes;
                    }
                    answer = from.drawn ? await lock() : answer;
                    if (answer !== D3D_OK)
                    {
                        host.divergence?.(api, `the source would not lock`
                            + ` (0x${answer.toString(16)}) nor be copied`
                            + ` (0x${through.toString(16)})`);
                        return answer;
                    }
                }
                try
                {
                    return rows();
                }
                finally
                {
                    await method(source, SURFACE.UnlockRect, []);
                }
            }, method=>onDeviceOf(method, source, device=>method(device, DEVICE.StretchRect,
                [source, sourceRect, dest, destRect, D3DTEXF_NONE]))));
    };

    /**
     * pSrcMemory is the top-left corner of the whole source image, its rows
     * SrcPitch bytes apart -- rows of 4x4 blocks for a compressed format -- and
     * pSrcRect, which may not be null, the part of it read. The rest is
     * D3DXLoadSurfaceFromSurface's.
     *
     * @param {number[]} args
     * @returns {number | Promise<number>}
     */
    const loadSurfaceFromMemory = args=>{
        const [dest, , destRect, bits, format, pitch, , sourceRect, , colorKey]
            = args.map(wholeAddress);
        if (dest === 0 || bits === 0 || sourceRect === 0 || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const [left, top, right, bottom] = [0, 4, 8, 12].map(at=>guest.u32(sourceRect + at));
        const api = 'D3DXLoadSurfaceFromMemory';
        const thread = host.currentThread?.();
        return textureWork(guest, work=>intoSurface(work, api, thread, dest, destRect, colorKey,
            async()=>({ format, width: right - left, height: bottom - top }),
            async(from, method, scratch, copy)=>{
                const block = isCompressed(format) ? 4 : 1;
                const unit = layoutOf(format, block, block).rowBytes;
                const at = bits + Math.floor(top / block) * pitch + Math.floor(left / block) * unit;
                return readLevel(guest, work, at, pitch, from, copy);
            }));
    };

    /**
     * D3DXLoadSurfaceFromFile's family: the image's first level -- a cube
     * map's first face -- its rectangle pSrcRect or the whole of it, put into
     * the destination as D3DXLoadSurfaceFromSurface puts a surface's.
     *
     * @param {string} api @param {any} thread @param {number} dest @param {number} destRect
     * @param {Source} found @param {Work} work
     * @param {number} sourceRect @param {number} colorKey @param {number} info
     * @returns {Promise<number>}
     */
    const surfaceFromImage = async(work, api, thread, dest, destRect, found, sourceRect, colorKey,
        info)=>
    {
        const image = await flatImageOf(work, api, found, info !== 0);
        /** @type {{ texels: Uint8Array, width: number, left: number, top: number } | null} */
        let picked = null;
        return intoSurface(work, api, thread, dest, destRect, colorKey, async()=>{
            if (typeof image === 'number')
            {
                return image;
            }
            if (image.info)
            {
                guest.set32s(info, image.info);
            }
            const [left, top, right, bottom] = sourceRect === 0
                ? [0, 0, image.width, image.height]
                : [0, 4, 8, 12].map(at=>guest.u32(sourceRect + at) | 0);
            if (left < 0 || top < 0 || right > image.width || bottom > image.height)
            {
                return D3DERR_INVALIDCALL;
            }
            const { first } = image;
            picked = { left, top, width: first.width, texels: keptAsIs(first.format)
                ? pixels().decode(first.format, first.data, first.width, first.height, work)
                : first.data };
            return { format: FMT.A8R8G8B8, width: right - left, height: bottom - top };
        }, async from=>{
            const { texels, width, left, top } = /** @type {NonNullable<typeof picked>} */ (
                picked);
            if (colorKey === 0 && (from.width === width || from.height === 1))
            {
                const start = (top * width + left) * 4;
                return texels.subarray(start, start + from.width * from.height * 4);
            }
            const out = storage(work, from.width * from.height * 4);
            if (!out)
            {
                return E_OUTOFMEMORY;
            }
            for (let y = 0; y < from.height; y++)
            {
                const at = ((top + y) * width + left) * 4;
                out.set(texels.subarray(at, at + from.width * 4), y * from.width * 4);
            }
            return out;
        });
    };

    /**
     * A surface loader's handler: the destination, its rectangle, where the
     * image is, the source rectangle, the colour key and pSrcInfo, from its
     * arguments.
     *
     * @param {string} api
     * @param {(args: number[]) => { given: boolean, found: Found, sourceRect: number,
     *     colorKey: number, info: number }} parse
     * @returns {(args: number[]) => number | Promise<number>}
     */
    const surfaceLoader = (api, parse)=>args=>{
        const [dest, , destRect] = args.map(wholeAddress);
        const { given, found, sourceRect, colorKey, info } = parse(args.map(wholeAddress));
        if (dest === 0 || !given || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const thread = host.currentThread?.();
        return found(bytes=>textureWork(guest, work=>surfaceFromImage(work, api, thread, dest,
            destRect, bytes, sourceRect, colorKey, info)));
    };

    /** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>} */
    const exports = {
        D3DXCreateTextureFromFileInMemoryEx: {
            sig: 'HRESULT D3DXCreateTextureFromFileInMemoryEx(LPDIRECT3DDEVICE9 pDevice, '
                + 'LPCVOID pSrcData, UINT SrcDataSize, '
                + 'UINT Width, UINT Height, UINT MipLevels, '
                + 'DWORD Usage, D3DFORMAT Format, '
                + 'D3DPOOL Pool, DWORD Filter, '
                + 'DWORD MipFilter, D3DCOLOR ColorKey, '
                + 'D3DXIMAGE_INFO *pSrcInfo, '
                + 'PALETTEENTRY *pPalette, '
                + 'LPDIRECT3DTEXTURE9 *ppTexture)',
            handler: fromMemory,
        },
        D3DXCreateTextureFromFileInMemory: {
            sig: 'HRESULT D3DXCreateTextureFromFileInMemory(LPDIRECT3DDEVICE9 pDevice, '
            + 'LPCVOID pSrcData, UINT SrcDataSize, LPDIRECT3DTEXTURE9 *ppTexture)',
            handler: loader('D3DXCreateTextureFromFileInMemory', false, ([device, data, size,
                out])=>({ device, given: data !== 0 && size !== 0,
                found: use=>use(sources.memory(data, size)), ask: plainAsk(out) })),
        },
        D3DXCreateCubeTextureFromFileInMemoryEx: {
            sig: 'HRESULT D3DXCreateCubeTextureFromFileInMemoryEx(LPDIRECT3DDEVICE9 pDevice, '
            + 'LPCVOID pSrcData, UINT SrcDataSize, UINT Size, UINT MipLevels, DWORD Usage, '
            + 'D3DFORMAT Format, D3DPOOL Pool, DWORD Filter, DWORD MipFilter, D3DCOLOR ColorKey, '
            + 'D3DXIMAGE_INFO *pSrcInfo, PALETTEENTRY *pPalette, '
            + 'LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)',
            handler: loader('D3DXCreateCubeTextureFromFileInMemoryEx', true, ([device, data,
                size, edge, ...rest])=>({ device, given: data !== 0 && size !== 0,
                found: use=>use(sources.memory(data, size)), ask: askOf([edge, edge, ...rest]) })),
        },
        D3DXCreateCubeTextureFromFileInMemory: {
            sig: 'HRESULT D3DXCreateCubeTextureFromFileInMemory(LPDIRECT3DDEVICE9 pDevice, '
                + 'LPCVOID pSrcData, UINT SrcDataSize, LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)',
            handler: loader('D3DXCreateCubeTextureFromFileInMemory', true, ([device, data,
                size, out])=>({ device, given: data !== 0 && size !== 0,
                found: use=>use(sources.memory(data, size)), ask: plainAsk(out) })) },
        D3DXGetImageInfoFromFileInMemory: {
            sig: 'HRESULT D3DXGetImageInfoFromFileInMemory(LPCVOID pSrcData, '
                + 'UINT SrcDataSize, D3DXIMAGE_INFO *pSrcInfo)',
            handler: imageInfo,
        },
        D3DXCreateVolumeTextureFromFileInMemory: {
            sig: 'HRESULT D3DXCreateVolumeTextureFromFileInMemory(LPDIRECT3DDEVICE9 pDevice, '
            + 'LPCVOID pSrcData, UINT SrcDataSize, LPDIRECT3DVOLUMETEXTURE9 *ppVolumeTexture)',
            handler: volumeLoader('D3DXCreateVolumeTextureFromFileInMemory', ([device, data,
                size, out])=>({ device, given: data !== 0 && size !== 0,
                found: use=>use(sources.memory(data, size)), ask: plainVolumeAsk(out) })),
        },
        D3DXCreateVolumeTextureFromFileInMemoryEx: {
            sig: 'HRESULT D3DXCreateVolumeTextureFromFileInMemoryEx(LPDIRECT3DDEVICE9 pDevice, '
            + 'LPCVOID pSrcData, UINT SrcDataSize, UINT Width, UINT Height, UINT Depth, '
            + 'UINT MipLevels, DWORD Usage, D3DFORMAT Format, D3DPOOL Pool, DWORD Filter, '
            + 'DWORD MipFilter, D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo, '
            + 'PALETTEENTRY *pPalette, LPDIRECT3DVOLUMETEXTURE9 *ppVolumeTexture)',
            handler: volumeLoader('D3DXCreateVolumeTextureFromFileInMemoryEx', ([device, data,
                size, ...rest])=>({ device, given: data !== 0 && size !== 0,
                found: use=>use(sources.memory(data, size)), ask: volumeAskOf(rest) })),
        },
        D3DXLoadSurfaceFromFileInMemory: {
            sig: 'HRESULT D3DXLoadSurfaceFromFileInMemory(LPDIRECT3DSURFACE9 pDestSurface, '
            + 'const PALETTEENTRY *pDestPalette, const RECT *pDestRect, LPCVOID pSrcData, '
            + 'UINT SrcData, const RECT *pSrcRect, DWORD Filter, D3DCOLOR ColorKey, '
            + 'D3DXIMAGE_INFO *pSrcInfo)',
            handler: surfaceLoader('D3DXLoadSurfaceFromFileInMemory', ([, , , data, size,
                sourceRect, , colorKey, info])=>({ given: data !== 0 && size !== 0,
                found: use=>use(sources.memory(data, size)), sourceRect, colorKey, info })),
        },
        D3DXLoadSurfaceFromSurface: {
            sig: 'HRESULT D3DXLoadSurfaceFromSurface(LPDIRECT3DSURFACE9 pDestSurface, '
                + 'const PALETTEENTRY *pDestPalette, '
                + 'const RECT *pDestRect, '
                + 'LPDIRECT3DSURFACE9 pSrcSurface, '
                + 'const PALETTEENTRY *pSrcPalette, '
                + 'const RECT *pSrcRect, DWORD Filter, '
                + 'D3DCOLOR ColorKey)',
            handler: args=>loadSurface(args),
        },
        D3DXLoadSurfaceFromMemory: {
            sig: 'HRESULT D3DXLoadSurfaceFromMemory(LPDIRECT3DSURFACE9 pDestSurface, '
                + 'const PALETTEENTRY *pDestPalette, '
                + 'const RECT *pDestRect, LPCVOID pSrcMemory, '
                + 'D3DFORMAT SrcFormat, UINT SrcPitch, '
                + 'const PALETTEENTRY *pSrcPalette, '
                + 'const RECT *pSrcRect, DWORD Filter, '
                + 'D3DCOLOR ColorKey)',
            handler: loadSurfaceFromMemory,
        },
    };
    for (const suffix of ['A', 'W'])
    {
        const wide = suffix === 'W';
        /** @param {string} name */
        const named = name=>`${name}${suffix}`;
        Object.assign(exports, {
            [named('D3DXCreateTextureFromFile')]: {
                sig: 'HRESULT D3DXCreateTextureFromFile(LPDIRECT3DDEVICE9 pDevice, '
                    + 'LPCTSTR pSrcFile, LPDIRECT3DTEXTURE9 *ppTexture)',
                handler: loader(named('D3DXCreateTextureFromFile'), false, ([device, file,
                    out])=>({ device, given: file !== 0, ask: plainAsk(out),
                    found: use=>sources.file(named('D3DXCreateTextureFromFile'), file,
                        wide, use) })) },
            [named('D3DXCreateTextureFromFileEx')]: {
                sig: 'HRESULT D3DXCreateTextureFromFileEx(LPDIRECT3DDEVICE9 pDevice, '
                    + 'LPCTSTR pSrcFile, UINT Width, UINT Height, UINT MipLevels, DWORD Usage, '
                    + 'D3DFORMAT Format, D3DPOOL Pool, DWORD Filter, DWORD MipFilter, '
                    + 'D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo, PALETTEENTRY *pPalette, '
                    + 'LPDIRECT3DTEXTURE9 *ppTexture)',
                handler: loader(named('D3DXCreateTextureFromFileEx'), false, ([device, file,
                    ...rest])=>({ device, given: file !== 0, ask: askOf(rest),
                    found: use=>sources.file(named('D3DXCreateTextureFromFileEx'), file,
                        wide, use) })) },
            [named('D3DXCreateTextureFromResource')]: {
                sig: 'HRESULT D3DXCreateTextureFromResource(LPDIRECT3DDEVICE9 pDevice, '
                    + 'HMODULE hSrcModule, LPCTSTR pSrcResource, LPDIRECT3DTEXTURE9 *ppTexture)',
                handler: loader(named('D3DXCreateTextureFromResource'), false, ([device, module,
                    name, out])=>({ device, given: true, ask: plainAsk(out),
                    found: use=>sources.resource(named('D3DXCreateTextureFromResource'), module,
                        name, wide, use) })) },
            [named('D3DXCreateTextureFromResourceEx')]: {
                sig: 'HRESULT D3DXCreateTextureFromResourceEx(LPDIRECT3DDEVICE9 pDevice, '
                    + 'HMODULE hSrcModule, LPCTSTR pSrcResource, UINT Width, UINT Height, '
                    + 'UINT MipLevels, DWORD Usage, D3DFORMAT Format, D3DPOOL Pool, DWORD Filter, '
                    + 'DWORD MipFilter, D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo, '
                    + 'PALETTEENTRY *pPalette, LPDIRECT3DTEXTURE9 *ppTexture)',
                handler: loader(named('D3DXCreateTextureFromResourceEx'), false, ([device,
                    module, name, ...rest])=>({ device, given: true, ask: askOf(rest),
                    found: use=>sources.resource(named('D3DXCreateTextureFromResourceEx'),
                        module, name, wide, use) })) },
            [named('D3DXCreateCubeTextureFromFile')]: {
                sig: 'HRESULT D3DXCreateCubeTextureFromFile(LPDIRECT3DDEVICE9 pDevice, '
                    + 'LPCTSTR pSrcFile, LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)',
                handler: loader(named('D3DXCreateCubeTextureFromFile'), true, ([device, file,
                    out])=>({ device, given: file !== 0, ask: plainAsk(out),
                    found: use=>sources.file(named('D3DXCreateCubeTextureFromFile'), file,
                        wide, use) })) },
            [named('D3DXCreateCubeTextureFromFileEx')]: {
                sig: 'HRESULT D3DXCreateCubeTextureFromFileEx(LPDIRECT3DDEVICE9 pDevice, '
                    + 'LPCTSTR pSrcFile, UINT Size, UINT MipLevels, DWORD Usage, '
                    + 'D3DFORMAT Format, D3DPOOL Pool, DWORD Filter, DWORD MipFilter, '
                    + 'D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo, PALETTEENTRY *pPalette, '
                    + 'LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)',
                handler: loader(named('D3DXCreateCubeTextureFromFileEx'), true, ([device, file,
                    edge, ...rest])=>({ device, given: file !== 0, ask: askOf([edge, edge,
                    ...rest]), found: use=>sources.file(named('D3DXCreateCubeTextureFromFileEx'),
                    file, wide, use) })) },
            [named('D3DXCreateCubeTextureFromResource')]: {
                sig: 'HRESULT D3DXCreateCubeTextureFromResource(LPDIRECT3DDEVICE9 pDevice, '
                    + 'HMODULE hSrcModule, LPCTSTR pSrcResource, '
                    + 'LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)',
                handler: loader(named('D3DXCreateCubeTextureFromResource'), true, ([device,
                    module, name, out])=>({ device, given: true, ask: plainAsk(out),
                    found: use=>sources.resource(named('D3DXCreateCubeTextureFromResource'),
                        module, name, wide, use) })) },
            [named('D3DXCreateCubeTextureFromResourceEx')]: {
                sig: 'HRESULT D3DXCreateCubeTextureFromResourceEx(LPDIRECT3DDEVICE9 pDevice, '
                    + 'HMODULE hSrcModule, LPCTSTR pSrcResource, UINT Size, UINT MipLevels, '
                    + 'DWORD Usage, D3DFORMAT Format, D3DPOOL Pool, DWORD Filter, '
                    + 'DWORD MipFilter, D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo, '
                    + 'PALETTEENTRY *pPalette, LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)',
                handler: loader(named('D3DXCreateCubeTextureFromResourceEx'), true, ([device,
                    module, name, edge, ...rest])=>({ device, given: true,
                    ask: askOf([edge, edge, ...rest]),
                    found: use=>sources.resource(named('D3DXCreateCubeTextureFromResourceEx'),
                        module, name, wide, use) })) },
            [named('D3DXCreateVolumeTextureFromFile')]: {
                sig: 'HRESULT D3DXCreateVolumeTextureFromFile(LPDIRECT3DDEVICE9 pDevice, '
                    + 'LPCTSTR pSrcFile, LPDIRECT3DVOLUMETEXTURE9 *ppVolumeTexture)',
                handler: volumeLoader(named('D3DXCreateVolumeTextureFromFile'), ([device, file,
                    out])=>({ device, given: file !== 0, ask: plainVolumeAsk(out),
                    found: use=>sources.file(named('D3DXCreateVolumeTextureFromFile'), file,
                        wide, use) })) },
            [named('D3DXCreateVolumeTextureFromFileEx')]: {
                sig: 'HRESULT D3DXCreateVolumeTextureFromFileEx(LPDIRECT3DDEVICE9 pDevice, '
                    + 'LPCTSTR pSrcFile, UINT Width, UINT Height, UINT Depth, UINT MipLevels, '
                    + 'DWORD Usage, D3DFORMAT Format, D3DPOOL Pool, DWORD Filter, '
                    + 'DWORD MipFilter, D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo, '
                    + 'PALETTEENTRY *pPalette, LPDIRECT3DVOLUMETEXTURE9 *ppVolumeTexture)',
                handler: volumeLoader(named('D3DXCreateVolumeTextureFromFileEx'), ([device, file,
                    ...rest])=>({ device, given: file !== 0, ask: volumeAskOf(rest),
                    found: use=>sources.file(named('D3DXCreateVolumeTextureFromFileEx'), file,
                        wide, use) })) },
            [named('D3DXGetImageInfoFromFile')]: {
                sig: 'HRESULT D3DXGetImageInfoFromFile(LPCTSTR pSrcFile, D3DXIMAGE_INFO *pSrcInfo)',
                handler: (/** @type {number[]} */ [file, info])=>(wholeAddress(file) === 0
                    ? D3DERR_INVALIDCALL : sources.file(named('D3DXGetImageInfoFromFile'), file,
                        wide, async bytes=>describe(named('D3DXGetImageInfoFromFile'), bytes,
                            info))) },
            [named('D3DXGetImageInfoFromResource')]: {
                sig: 'HRESULT D3DXGetImageInfoFromResource(HMODULE hSrcModule, '
                    + 'LPCTSTR pSrcResource, D3DXIMAGE_INFO *pSrcInfo)',
                handler: (/** @type {number[]} */ [module, name, info])=>sources.resource(
                    named('D3DXGetImageInfoFromResource'), module, name, wide,
                    async bytes=>describe(named('D3DXGetImageInfoFromResource'), bytes, info)) },
            [named('D3DXLoadSurfaceFromFile')]: {
                sig: 'HRESULT D3DXLoadSurfaceFromFile(LPDIRECT3DSURFACE9 pDestSurface, '
                    + 'const PALETTEENTRY *pDestPalette, const RECT *pDestRect, LPCTSTR pSrcFile, '
                    + 'const RECT *pSrcRect, DWORD Filter, D3DCOLOR ColorKey, '
                    + 'D3DXIMAGE_INFO *pSrcInfo)',
                handler: surfaceLoader(named('D3DXLoadSurfaceFromFile'), ([, , , file,
                    sourceRect, , colorKey, info])=>({ given: file !== 0, sourceRect, colorKey,
                    info, found: use=>sources.file(named('D3DXLoadSurfaceFromFile'), file,
                        wide, use) })) },
            [named('D3DXLoadSurfaceFromResource')]: {
                sig: 'HRESULT D3DXLoadSurfaceFromResource(LPDIRECT3DSURFACE9 pDestSurface, '
                    + 'const PALETTEENTRY *pDestPalette, const RECT *pDestRect, '
                    + 'HMODULE hSrcModule, LPCTSTR pSrcResource, const RECT *pSrcRect, '
                    + 'DWORD Filter, D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo)',
                handler: surfaceLoader(named('D3DXLoadSurfaceFromResource'), ([, , , module,
                    name, sourceRect, , colorKey, info])=>({ given: true, sourceRect, colorKey,
                    info, found: use=>sources.resource(named('D3DXLoadSurfaceFromResource'),
                        module, name, wide, use) })) },
        });
    }

    return { exports, fromMemory, imageInfo, loadSurface, loadSurfaceFromMemory };
}

/**
 * Texels of the key's colour, alpha included, made transparent black.
 *
 * @param {Uint8Array} bgra @param {number} key  ARGB.
 */
function applyColorKey(bgra, key){
    for (let i = 0; i < bgra.length; i += 4)
    {
        const argb = (bgra[i + 3] << 24 | bgra[i + 2] << 16 | bgra[i + 1] << 8 | bgra[i]) >>> 0;
        if (argb === key >>> 0)
        {
            bgra.fill(0, i, i + 4);
        }
    }
}
