/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { DEVICE, LOCKED_RECT_BYTES, POINTER_BYTES, SURFACE, TEXTURE, UNKNOWN_RELEASE,
    createDeviceCalls } from './device.js';
import { ImageError, bitmapFile, readImage } from './images.js';
import {
    FMT, decodeTexels, encodeTexels, halve, isCompressed, isCopyable, isSupported, keptAsIs,
    layoutOf, resample,
} from './pixels.js';
import { wholeAddress } from '../common/pointers.js';
import { NO_ROOM } from '../kernel32/vfs.js';
import { createImageCache, decodedFrom, plainDecoded } from './image-cache.js';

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
const D3DUSAGE_DYNAMIC = 0x200;
const D3DRTYPE_TEXTURE = 3;
const D3DRTYPE_CUBETEXTURE = 5;
const D3DRTYPE_VOLUMETEXTURE = 4;
const RT_BITMAP = 2;
const RT_RCDATA = 10;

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
 * @property {(module: number, name: string | number, type: number) =>
 *     Promise<Uint8Array | null> | Uint8Array | null} [resource]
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
 * @typedef {(use: (bytes: Uint8Array | null | Promise<Uint8Array | null>) => Promise<number>)
 *     => Promise<number>} Found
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
        // A copy: a create decodes after its first wait (the run's cache is asked first).
        memory: (data, size)=>((data >>> 0) === 0 || (size >>> 0) === 0 ? null
            : guest.snapshot(data, size >>> 0)),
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
         * @returns {Promise<Uint8Array | null>}
         */
        resource: async(api, module, name, wide)=>{
            const key = (name >>> 0) < 0x10000 ? name >>> 0 : nameAt(name, wide);
            if (!host.resource)
            {
                host.divergence?.(api, `no resource reader is given to this layer: ${key}`);
                return null;
            }
            const data = await host.resource(module >>> 0, key, RT_RCDATA);
            if (data)
            {
                return data;
            }
            const dib = await host.resource(module >>> 0, key, RT_BITMAP);
            if (!dib)
            {
                return null;
            }
            try
            {
                return bitmapFile(dib);
            }
            catch (e){
                if (!(e instanceof ImageError))
                {
                    throw e;
                }
                host.divergence?.(api, `answered D3DXERR_INVALIDDATA: ${e.message}`);
                return null;
            }
        },
    };

    /**
     * The file read, or the answer a loader gives for one it cannot read.
     *
     * @param {string} api @param {Uint8Array} bytes
     * @returns {import('./images.js').Image | number}
     */
    const read = (api, bytes)=>{
        try
        {
            return readImage(bytes);
        }
        catch (e){
            if (!(e instanceof ImageError))
            {
                throw e;
            }
            host.divergence?.(api, `answered D3DXERR_INVALIDDATA: ${e.message}`);
            return D3DXERR_INVALIDDATA;
        }
    };

    /**
     * The image a call names, read once its bytes are there.
     *
     * @param {string} api @param {Uint8Array | null | Promise<Uint8Array | null>} found
     * @returns {Promise<import('./images.js').Image | number>}
     */
    const imageOf = async(api, found)=>{
        const bytes = await found;
        return bytes ? read(api, bytes) : D3DXERR_INVALIDDATA;
    };

    /**
     * The image a loader makes a texture or a surface of: a volume, which
     * only D3DXGetImageInfo describes, is refused.
     *
     * @param {string} api @param {Uint8Array | null | Promise<Uint8Array | null>} found
     * @returns {Promise<import('./images.js').Image | number>}
     */
    const flatImageOf = async(api, found)=>{
        const image = await imageOf(api, found);
        if (typeof image !== 'number' && image.depth)
        {
            host.divergence?.(api, 'answered D3DXERR_INVALIDDATA: a volume: not a 2D texture');
            return D3DXERR_INVALIDDATA;
        }
        return image;
    };

    /**
     * D3DXGetImageInfoFromFile's family: the description of an image wherever
     * it is.
     *
     * @param {string} api @param {Uint8Array | null | Promise<Uint8Array | null>} found
     * @param {number} info
     * @returns {Promise<number>}
     */
    const describe = async(api, found, info)=>described(await imageOf(api, found), info);

    /**
     * @param {import('./images.js').Image | number} image @param {number} info
     * @returns {number}
     */
    const described = (image, info)=>{
        if (typeof image === 'number')
        {
            return image;
        }
        if ((info >>> 0) !== 0)
        {
            writeInfo(info, image);
        }
        return D3D_OK;
    };

    /** @param {number[]} args */
    const imageInfo = ([data, size, info])=>{
        const bytes = sources.memory(data, size);
        return bytes ? described(read('D3DXGetImageInfoFromFileInMemory', bytes), info)
            : D3DERR_INVALIDCALL;
    };

    /**
     * The levels a create writes into the texture it makes: read in place
     * where the run's cache keeps the decode of the same file asked the same
     * way, else decoded from the file by `plan` (and kept, where it decoded
     * anything). A level the cache let go of between the find and its read
     * is decoded again from the file, the whole of it once.
     *
     * @param {string} api @param {Uint8Array | null | Promise<Uint8Array | null>} found
     * @param {string} asked  every argument the decode depends on
     * @param {(image: import('./images.js').Image) => import('./image-cache.js').Plain | number}
     *     plan  the image's texture, or the answer refusing it
     * @returns {Promise<import('./image-cache.js').Decoded | number>}
     */
    const decodedOf = async(api, found, asked, plan)=>{
        const file = await found;
        if (!file)
        {
            return D3DXERR_INVALIDDATA;
        }
        /** @returns {import('./image-cache.js').Plain | number} */
        const planned = ()=>{
            const image = read(api, file);
            return typeof image === 'number' ? image : plan(image);
        };
        const kept = images.find(asked, file);
        if (kept)
        {
            /** @type {import('./image-cache.js').Decoded | null} */
            let again = null;
            return { ...kept, read: (face, level, write)=>{
                if (again === null && kept.read(face, level, write))
                {
                    return true;
                }
                if (again === null)
                {
                    const plain = planned();
                    // The same bytes, decoded once already the same way.
                    if (typeof plain === 'number')
                    {
                        throw new Error(`${api}: a file decoded before failed to decode again`);
                    }
                    again = plainDecoded(plain);
                }
                return again.read(face, level, write);
            } };
        }
        const plain = planned();
        if (typeof plain === 'number')
        {
            return plain;
        }
        if (decodedFrom(plain, file))
        {
            images.keep(asked, file, plain);
        }
        return plainDecoded(plain);
    };

    /**
     * Every loader's work, once its handler has returned: the image read, a
     * texture (or cube texture) of what was asked made of it, and its levels
     * written.
     *
     * @param {string} api @param {number} device
     * @param {Uint8Array | null | Promise<Uint8Array | null>} found
     * @param {TextureAsk} ask @param {boolean} cube @param {any} thread
     * @returns {Promise<number>}
     */
    const build = async(api, device, found, ask, cube, thread)=>{
        const decoded = await decodedOf(api, found, [cube ? 'cube' : 'texture', ask.width,
            ask.height, ask.mips, ask.format, ask.colorKey].join(':'),
        image=>textureOf(api, image, ask, cube));
        if (typeof decoded === 'number')
        {
            return decoded;
        }
        if (ask.info !== 0)
        {
            guest.set32s(ask.info, decoded.info);
        }
        return upload(device, decoded, { usage: ask.usage, pool: ask.pool, out: ask.out, thread });
    };

    /**
     * The texture (or cube texture) of what was asked an image makes, its
     * levels in the texture's format, or the answer refusing it.
     *
     * @param {string} api @param {import('./images.js').Image} image
     * @param {TextureAsk} ask @param {boolean} cube
     * @returns {import('./image-cache.js').Plain | number}
     */
    const textureOf = (api, image, ask, cube)=>{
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
            levelsOf(levels, w, h, count, target, ask.colorKey));
        return { info: infoOf(image), w, h, depth: 0, count, target, cube, faces };
    };

    /**
     * A volume loader's work: the file's levels as they are, in the format
     * asked. D3DX would resize a volume asked another size and make the
     * levels the file lacks; this keeps the file's, and says so.
     *
     * @param {string} api @param {number} device
     * @param {Uint8Array | null | Promise<Uint8Array | null>} found
     * @param {TextureAsk & { depth: number }} ask @param {any} thread
     * @returns {Promise<number>}
     */
    const buildVolume = async(api, device, found, ask, thread)=>{
        const decoded = await decodedOf(api, found, ['volume', ask.width, ask.height, ask.depth,
            ask.mips, ask.format].join(':'), image=>volumeOf(api, image, ask));
        if (typeof decoded === 'number')
        {
            return decoded;
        }
        if (ask.info !== 0)
        {
            guest.set32s(ask.info, decoded.info);
        }
        return upload(device, decoded, { usage: ask.usage, pool: ask.pool, out: ask.out, thread });
    };

    /**
     * The volume texture an image makes: its levels, each its slices packed,
     * in the format asked; or the answer refusing it.
     *
     * @param {string} api @param {import('./images.js').Image} image
     * @param {TextureAsk & { depth: number }} ask
     * @returns {import('./image-cache.js').Plain | number}
     */
    const volumeOf = (api, image, ask)=>{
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
        const faces = [image.volume.slice(0, count).map(slices=>{
            const converted = slices.map(slice=>(target === slice.format ? slice.data
                : encodeTexels(target, decodeTexels(slice.format, slice.data, slice.width,
                    slice.height), slice.width, slice.height)));
            // A level the file holds in the format asked goes as it is, a view
            // of the file's bytes, its slices one after another there.
            const [first] = converted;
            const length = converted.reduce((sum, d)=>sum + d.length, 0);
            if (converted.every((d, z)=>d.buffer === first.buffer
                && d.byteOffset === first.byteOffset + z * first.length))
            {
                return new Uint8Array(first.buffer, first.byteOffset, length);
            }
            const out = new Uint8Array(length);
            let at = 0;
            for (const d of converted)
            {
                out.set(d, at);
                at += d.length;
            }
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
     *     found: () => Uint8Array | null | Promise<Uint8Array | null>,
     *     ask: TextureAsk & { depth: number } }} parse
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
        return found(bytes=>buildVolume(api, device, bytes, ask, thread));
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
        return found(bytes=>build(api, device, bytes, ask, cube, thread));
    };

    const fromMemory = loader('D3DXCreateTextureFromFileInMemoryEx', false,
        ([device, data, size, ...rest])=>({ device, given: data !== 0 && size !== 0,
            found: use=>use(sources.memory(data, size)), ask: askOf(rest) }));

    /**
     * The bytes of each level in the texture's format.
     *
     * @param {import('./images.js').Level[]} held  The file's levels, largest first.
     * @param {number} w @param {number} h
     * @param {number} count @param {number} target @param {number} colorKey
     * @returns {Uint8Array[]}
     */
    const levelsOf = (held, w, h, count, target, colorKey)=>{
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
                bgra = keptAsIs(own.format) ? decodeTexels(own.format, own.data, lw, lh)
                    : own.data.slice();
            }
            else if (previous && level > 0)
            {
                bgra = halve(previous, Math.max(1, w >> (level - 1)),
                    Math.max(1, h >> (level - 1))).bgra;
            }
            else
            {
                const top = held[0];
                const texels = keptAsIs(top.format)
                    ? decodeTexels(top.format, top.data, top.width, top.height) : top.data;
                bgra = resample(texels, top.width, top.height, lw, lh);
            }
            if (colorKey !== 0)
            {
                applyColorKey(bgra, colorKey);
            }
            previous = bgra;
            out.push(encodeTexels(target, bgra, lw, lh));
        }
        return out;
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
            return guest.u32(scratch);
        };
        try
        {
            const lockable = pool !== D3DPOOL_DEFAULT || (usage & D3DUSAGE_DYNAMIC) !== 0;
            const filled = await create(lockable ? usage : 0,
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
                        await method(filled, UNKNOWN_RELEASE, []);
                        return answer;
                    }
                    // A box's pointer follows two pitches, at the same place at both widths.
                    const pitch = guest.u32(locked);
                    const slicePitch = plan.depth ? guest.u32(locked + 4) : 0;
                    const bits = plan.depth ? guest.u32(locked + 8) : lockedRect(locked).bits;
                    const { rowBytes, rows } = layoutOf(plan.target, Math.max(1, plan.w >> level),
                        Math.max(1, plan.h >> level));
                    const slices = plan.depth ? Math.max(1, plan.depth >> level) : 1;
                    // Written from where the decode is, in place.
                    plan.read(face, level, bytes=>{
                        for (let z = 0; z < slices; z++)
                        {
                            for (let row = 0; row < rows; row++)
                            {
                                const from = (z * rows + row) * rowBytes;
                                guest.setBytes(bits + z * slicePitch + row * pitch,
                                    bytes.subarray(from, from + rowBytes));
                            }
                        }
                    });
                    await method(filled, TEXTURE.UnlockRect, [...which, level]);
                }
            }
            if (lockable)
            {
                guest.setPtr(out, filled);
                return D3D_OK;
            }
            const placed = await create(usage, pool);
            if (placed === null)
            {
                await method(filled, UNKNOWN_RELEASE, []);
                return failed;
            }
            const answer = await method(device, DEVICE.UpdateTexture, [filled, placed]);
            await method(filled, UNKNOWN_RELEASE, []);
            if (answer !== D3D_OK)
            {
                await method(placed, UNKNOWN_RELEASE, []);
                return answer;
            }
            guest.setPtr(out, placed);
            return D3D_OK;
        }
        finally
        {
            heap.free(scratch);
        }
    };

    /**
     * The half both surface loaders share: the source's texels, read as packed
     * rows of its format, brought to the destination's format and the size of
     * its rectangle and written through the destination's lock.
     *
     * @param {string} api
     * @param {number} dest @param {number} destRect @param {number} colorKey
     * @param {(method: GuestMethod, scratch: number)
     *     => Promise<number | { format: number, width: number, height: number }>} sourceArea
     * @param {(area: { format: number, width: number, height: number }, method: GuestMethod,
     *     scratch: number) => Promise<number | Uint8Array>} readSource
     * @returns {Promise<number>}
     */
    const intoSurface = async(api, dest, destRect, colorKey, sourceArea, readSource)=>{
        const thread = host.currentThread?.();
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
            const packed = await readSource(from, method, scratch);
            if (typeof packed === 'number')
            {
                return packed;
            }
            let bgra = copied ? null : decodeTexels(from.format, packed, from.width, from.height);
            if (bgra && (from.width !== to.width || from.height !== to.height))
            {
                bgra = resample(bgra, from.width, from.height, to.width, to.height);
            }
            if (bgra && colorKey !== 0)
            {
                applyColorKey(bgra, colorKey);
            }
            const bytes = bgra ? encodeTexels(to.format, bgra, to.width, to.height) : packed;
            const locked = scratch + SURFACE_DESC_BYTES;
            const write = layoutOf(to.format, to.width, to.height);
            /** The rows into a surface locked at `locked`. */
            const fill = ()=>{
                for (let row = 0, { pitch, bits } = lockedRect(locked); row < write.rows; row++)
                {
                    guest.setBytes(bits + row * pitch,
                        bytes.subarray(row * write.rowBytes, (row + 1) * write.rowBytes));
                }
            };
            const answer = await method(dest, SURFACE.LockRect, [locked, destRect, 0]);
            if (answer === D3D_OK)
            {
                fill();
                await method(dest, SURFACE.UnlockRect, []);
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
     * Writes an area of a surface that will not lock through a system-memory
     * surface of its own: made on the surface's device, filled, copied onto
     * the area's corner by UpdateSurface.
     *
     * @param {GuestMethod} method @param {number} dest @param {number} destRect
     * @param {{ format: number, width: number, height: number }} to
     * @param {number} locked  Room for a D3DLOCKED_RECT.
     * @param {() => void} fill  Writes the rows into what is locked there.
     * @returns {Promise<number>}
     */
    const throughCopy = async(method, dest, destRect, to, locked, fill)=>{
        const heap = /** @type {NonNullable<TextureHost['heap']>} */ (host.heap);
        // The device's pointer, the surface's, and the corner as a POINT.
        const scratch = heap.allocate(2 * POINTER_BYTES + 8);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        const made = scratch + POINTER_BYTES;
        const corner = made + POINTER_BYTES;
        let device = 0;
        let copy = 0;
        try
        {
            guest.setPtr(scratch, 0);
            let answer = await method(dest, SURFACE.GetDevice, [scratch]);
            device = answer === D3D_OK ? guest.u32(scratch) : 0;
            if (device === 0)
            {
                return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
            }
            guest.setPtr(made, 0);
            answer = await method(device, DEVICE.CreateOffscreenPlainSurface,
                [to.width, to.height, to.format, D3DPOOL_SYSTEMMEM, made, 0]);
            copy = answer === D3D_OK ? guest.u32(made) : 0;
            if (copy === 0)
            {
                return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
            }
            answer = await method(copy, SURFACE.LockRect, [locked, 0, 0]);
            if (answer !== D3D_OK)
            {
                return answer;
            }
            fill();
            await method(copy, SURFACE.UnlockRect, []);
            guest.set32s(corner, destRect === 0
                ? [0, 0] : [guest.u32(destRect) | 0, guest.u32(destRect + 4) | 0]);
            return await method(device, DEVICE.UpdateSurface, [copy, 0, dest, corner]);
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
     * A surface's format and the size of a rectangle of it, the whole surface
     * for a null one.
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
        const [left, top, right, bottom] = rect === 0
            ? [0, 0, guest.u32(scratch + 24), guest.u32(scratch + 28)]
            : [0, 4, 8, 12].map(at=>guest.u32(rect + at));
        return { format, width: right - left, height: bottom - top };
    };

    /**
     * An area's texels as packed rows, read from rows `pitch` bytes apart.
     *
     * @param {{ format: number, width: number, height: number }} area
     * @param {number} bits @param {number} pitch
     */
    const readRows = (area, bits, pitch)=>{
        const { rowBytes, rows } = layoutOf(area.format, area.width, area.height);
        const packed = new Uint8Array(rowBytes * rows);
        for (let row = 0; row < rows; row++)
        {
            guest.snapshot(bits + row * pitch, rowBytes,
                packed.subarray(row * rowBytes, (row + 1) * rowBytes));
        }
        return packed;
    };

    /**
     * The source's rectangle is read through its lock, brought to the
     * destination's format and the size of its rectangle, and written through
     * the destination's lock. A surface that cannot be locked -- a render
     * target in the default pool -- is answered as its lock answered.
     *
     * @param {number[]} args
     * @returns {number | Promise<number>}
     */
    const loadSurface = args=>{
        const [dest, , destRect, source, , sourceRect, , colorKey] = args.map(wholeAddress);
        if (dest === 0 || source === 0 || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const api = 'D3DXLoadSurfaceFromSurface';
        return intoSurface(api, dest, destRect, colorKey,
            (method, scratch)=>surfaceArea(method, scratch, source, sourceRect),
            async(from, method, scratch)=>{
                const locked = scratch + SURFACE_DESC_BYTES;
                const answer = await method(source, SURFACE.LockRect,
                    [locked, sourceRect, D3DLOCK_READONLY]);
                if (answer !== D3D_OK)
                {
                    host.divergence?.(api, `the source would not lock (0x${answer.toString(16)})`);
                    return answer;
                }
                const { pitch, bits } = lockedRect(locked);
                const packed = readRows(from, bits, pitch);
                await method(source, SURFACE.UnlockRect, []);
                return packed;
            });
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
        return intoSurface('D3DXLoadSurfaceFromMemory', dest, destRect, colorKey,
            async()=>({ format, width: right - left, height: bottom - top }),
            async from=>{
                const block = isCompressed(format) ? 4 : 1;
                const unit = layoutOf(format, block, block).rowBytes;
                return readRows(from, bits + Math.floor(top / block) * pitch
                    + Math.floor(left / block) * unit, pitch);
            });
    };

    /**
     * D3DXLoadSurfaceFromFile's family: the image's first level -- a cube
     * map's first face -- its rectangle pSrcRect or the whole of it, put into
     * the destination as D3DXLoadSurfaceFromSurface puts a surface's.
     *
     * @param {string} api @param {number} dest @param {number} destRect
     * @param {Uint8Array | null | Promise<Uint8Array | null>} found
     * @param {number} sourceRect @param {number} colorKey @param {number} info
     * @returns {Promise<number>}
     */
    const surfaceFromImage = (api, dest, destRect, found, sourceRect, colorKey, info)=>{
        /** @type {{ texels: Uint8Array, width: number, left: number, top: number } | null} */
        let picked = null;
        return intoSurface(api, dest, destRect, colorKey, async()=>{
            const image = await flatImageOf(api, found);
            if (typeof image === 'number')
            {
                return image;
            }
            if (info !== 0)
            {
                writeInfo(info, image);
            }
            const [left, top, right, bottom] = sourceRect === 0
                ? [0, 0, image.width, image.height]
                : [0, 4, 8, 12].map(at=>guest.u32(sourceRect + at) | 0);
            if (left < 0 || top < 0 || right > image.width || bottom > image.height)
            {
                return D3DERR_INVALIDCALL;
            }
            const first = image.levels[0];
            picked = { left, top, width: first.width, texels: keptAsIs(first.format)
                ? decodeTexels(first.format, first.data, first.width, first.height)
                : first.data };
            return { format: FMT.A8R8G8B8, width: right - left, height: bottom - top };
        }, async from=>{
            const { texels, width, left, top } = /** @type {NonNullable<typeof picked>} */ (
                picked);
            const out = new Uint8Array(from.width * from.height * 4);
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
        return found(bytes=>surfaceFromImage(api, dest, destRect, bytes, sourceRect, colorKey,
            info));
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
        /** The same without Ex: (pDevice, pSrcData, SrcDataSize, ppCubeTexture). */
        D3DXCreateCubeTextureFromFileInMemory: { argBytes: 16,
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
            handler: loadSurface,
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
            /**
             * HRESULT D3DXCreateTextureFromFile(LPDIRECT3DDEVICE9 pDevice, LPCTSTR pSrcFile,
             *     LPDIRECT3DTEXTURE9 *ppTexture)
             */
            [named('D3DXCreateTextureFromFile')]: { argBytes: 12,
                handler: loader(named('D3DXCreateTextureFromFile'), false, ([device, file,
                    out])=>({ device, given: file !== 0, ask: plainAsk(out),
                    found: use=>sources.file(named('D3DXCreateTextureFromFile'), file,
                        wide, use) })) },
            /**
             * HRESULT D3DXCreateTextureFromFileEx(LPDIRECT3DDEVICE9 pDevice, LPCTSTR pSrcFile,
             *     UINT Width, UINT Height, UINT MipLevels, DWORD Usage, D3DFORMAT Format,
             *     D3DPOOL Pool, DWORD Filter, DWORD MipFilter, D3DCOLOR ColorKey,
             *     D3DXIMAGE_INFO *pSrcInfo, PALETTEENTRY *pPalette,
             *     LPDIRECT3DTEXTURE9 *ppTexture)
             */
            [named('D3DXCreateTextureFromFileEx')]: { argBytes: 56,
                handler: loader(named('D3DXCreateTextureFromFileEx'), false, ([device, file,
                    ...rest])=>({ device, given: file !== 0, ask: askOf(rest),
                    found: use=>sources.file(named('D3DXCreateTextureFromFileEx'), file,
                        wide, use) })) },
            /**
             * HRESULT D3DXCreateTextureFromResource(LPDIRECT3DDEVICE9 pDevice,
             *     HMODULE hSrcModule, LPCTSTR pSrcResource, LPDIRECT3DTEXTURE9 *ppTexture)
             */
            [named('D3DXCreateTextureFromResource')]: { argBytes: 16,
                handler: loader(named('D3DXCreateTextureFromResource'), false, ([device, module,
                    name, out])=>({ device, given: true, ask: plainAsk(out),
                    found: use=>use(sources.resource(named('D3DXCreateTextureFromResource'), module,
                        name, wide)) })) },
            /** The Ex form: the module and resource, then as D3DXCreateTextureFromFileEx. */
            [named('D3DXCreateTextureFromResourceEx')]: { argBytes: 60,
                handler: loader(named('D3DXCreateTextureFromResourceEx'), false, ([device,
                    module, name, ...rest])=>({ device, given: true, ask: askOf(rest),
                    found: use=>use(sources.resource(named('D3DXCreateTextureFromResourceEx'),
                        module, name, wide)) })) },
            /**
             * HRESULT D3DXCreateCubeTextureFromFile(LPDIRECT3DDEVICE9 pDevice,
             *     LPCTSTR pSrcFile, LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)
             */
            [named('D3DXCreateCubeTextureFromFile')]: { argBytes: 12,
                handler: loader(named('D3DXCreateCubeTextureFromFile'), true, ([device, file,
                    out])=>({ device, given: file !== 0, ask: plainAsk(out),
                    found: use=>sources.file(named('D3DXCreateCubeTextureFromFile'), file,
                        wide, use) })) },
            /**
             * HRESULT D3DXCreateCubeTextureFromFileEx(LPDIRECT3DDEVICE9 pDevice,
             *     LPCTSTR pSrcFile, UINT Size, UINT MipLevels, DWORD Usage, D3DFORMAT Format,
             *     D3DPOOL Pool, DWORD Filter, DWORD MipFilter, D3DCOLOR ColorKey,
             *     D3DXIMAGE_INFO *pSrcInfo, PALETTEENTRY *pPalette,
             *     LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)
             */
            [named('D3DXCreateCubeTextureFromFileEx')]: { argBytes: 52,
                handler: loader(named('D3DXCreateCubeTextureFromFileEx'), true, ([device, file,
                    edge, ...rest])=>({ device, given: file !== 0, ask: askOf([edge, edge,
                    ...rest]), found: use=>sources.file(named('D3DXCreateCubeTextureFromFileEx'),
                    file, wide, use) })) },
            /**
             * HRESULT D3DXCreateCubeTextureFromResource(LPDIRECT3DDEVICE9 pDevice,
             *     HMODULE hSrcModule, LPCTSTR pSrcResource,
             *     LPDIRECT3DCUBETEXTURE9 *ppCubeTexture)
             */
            [named('D3DXCreateCubeTextureFromResource')]: { argBytes: 16,
                handler: loader(named('D3DXCreateCubeTextureFromResource'), true, ([device,
                    module, name, out])=>({ device, given: true, ask: plainAsk(out),
                    found: use=>use(sources.resource(named('D3DXCreateCubeTextureFromResource'),
                        module, name, wide)) })) },
            /** The Ex form: the module and resource, then as D3DXCreateCubeTextureFromFileEx. */
            [named('D3DXCreateCubeTextureFromResourceEx')]: { argBytes: 56,
                handler: loader(named('D3DXCreateCubeTextureFromResourceEx'), true, ([device,
                    module, name, edge, ...rest])=>({ device, given: true,
                    ask: askOf([edge, edge, ...rest]),
                    found: use=>use(sources.resource(named('D3DXCreateCubeTextureFromResourceEx'),
                        module, name, wide)) })) },
            /**
             * HRESULT D3DXCreateVolumeTextureFromFile(LPDIRECT3DDEVICE9 pDevice,
             *     LPCTSTR pSrcFile, LPDIRECT3DVOLUMETEXTURE9 *ppVolumeTexture)
             */
            [named('D3DXCreateVolumeTextureFromFile')]: { argBytes: 12,
                handler: volumeLoader(named('D3DXCreateVolumeTextureFromFile'), ([device, file,
                    out])=>({ device, given: file !== 0, ask: plainVolumeAsk(out),
                    found: use=>sources.file(named('D3DXCreateVolumeTextureFromFile'), file,
                        wide, use) })) },
            /** The Ex form: the file, then as D3DXCreateVolumeTextureFromFileInMemoryEx. */
            [named('D3DXCreateVolumeTextureFromFileEx')]: { argBytes: 60,
                handler: volumeLoader(named('D3DXCreateVolumeTextureFromFileEx'), ([device, file,
                    ...rest])=>({ device, given: file !== 0, ask: volumeAskOf(rest),
                    found: use=>sources.file(named('D3DXCreateVolumeTextureFromFileEx'), file,
                        wide, use) })) },
            /** HRESULT D3DXGetImageInfoFromFile(LPCTSTR pSrcFile, D3DXIMAGE_INFO *pSrcInfo) */
            [named('D3DXGetImageInfoFromFile')]: { argBytes: 8,
                handler: (/** @type {number[]} */ [file, info])=>((file >>> 0) === 0
                    ? D3DERR_INVALIDCALL : sources.file(named('D3DXGetImageInfoFromFile'), file,
                        wide, bytes=>describe(named('D3DXGetImageInfoFromFile'), bytes, info))) },
            /**
             * HRESULT D3DXGetImageInfoFromResource(HMODULE hSrcModule, LPCTSTR pSrcResource,
             *     D3DXIMAGE_INFO *pSrcInfo)
             */
            [named('D3DXGetImageInfoFromResource')]: { argBytes: 12,
                handler: (/** @type {number[]} */ [module, name, info])=>describe(
                    named('D3DXGetImageInfoFromResource'), sources.resource(
                        named('D3DXGetImageInfoFromResource'), module, name, wide), info) },
            /**
             * HRESULT D3DXLoadSurfaceFromFile(LPDIRECT3DSURFACE9 pDestSurface,
             *     const PALETTEENTRY *pDestPalette, const RECT *pDestRect, LPCTSTR pSrcFile,
             *     const RECT *pSrcRect, DWORD Filter, D3DCOLOR ColorKey,
             *     D3DXIMAGE_INFO *pSrcInfo)
             */
            [named('D3DXLoadSurfaceFromFile')]: { argBytes: 32,
                handler: surfaceLoader(named('D3DXLoadSurfaceFromFile'), ([, , , file,
                    sourceRect, , colorKey, info])=>({ given: file !== 0, sourceRect, colorKey,
                    info, found: use=>sources.file(named('D3DXLoadSurfaceFromFile'), file,
                        wide, use) })) },
            /**
             * HRESULT D3DXLoadSurfaceFromResource(LPDIRECT3DSURFACE9 pDestSurface,
             *     const PALETTEENTRY *pDestPalette, const RECT *pDestRect,
             *     HMODULE hSrcModule, LPCTSTR pSrcResource, const RECT *pSrcRect,
             *     DWORD Filter, D3DCOLOR ColorKey, D3DXIMAGE_INFO *pSrcInfo)
             */
            [named('D3DXLoadSurfaceFromResource')]: { argBytes: 36,
                handler: surfaceLoader(named('D3DXLoadSurfaceFromResource'), ([, , , module,
                    name, sourceRect, , colorKey, info])=>({ given: true, sourceRect, colorKey,
                    info, found: use=>use(sources.resource(named('D3DXLoadSurfaceFromResource'),
                        module, name, wide)) })) },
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
