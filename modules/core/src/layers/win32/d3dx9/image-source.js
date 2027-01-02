/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where D3DX's loaders get an image: the program's memory, a file it names or a resource of one
 * of its modules, and what the file there is, read or described.
 */

import { roomDenied } from '../../../system/byte-range.js';
import { guestFields } from '../../../system/port.js';
import { encodedImage } from '../../media/internal/encoded-image.js';
import { imageInput, imageWork } from '../common/image-work.js';
import { wholeAddress } from '../common/pointers.js';
import { NO_ROOM } from '../kernel32/vfs.js';
import { readDds } from './dds.js';
import {
    D3DRTYPE_CUBETEXTURE, D3DRTYPE_TEXTURE, D3DRTYPE_VOLUMETEXTURE, inFile,
} from './image-cache.js';
import { ImageError } from './image-error.js';
import { readBmp, readImage } from './images.js';

/** @typedef {import('../common/text.js').Text} Text  The A and W forms' width. */

/**
 * `withHeldFile`: `use` on a file read into the program's heap, held until `use` is done; null
 * when there is no such file. `images`: where decoded images are kept, for every process.
 *
 * @typedef {import('./device.js').DeviceHost & { currentThread?: () => any,
 *     divergence?: (api: string, detail: string) => void, resource?: ResourceReader,
 *     withHeldFile?: (path: string, use: (bytes: Uint8Array) => Promise<number>) =>
 *         Promise<number | typeof NO_ROOM | null>,
 *     images: import('../../cache/module.js').CacheSpace }} TextureHost
 */
/** @typedef {import('../common/image-work.js').ResourceReader} ResourceReader */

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

const D3D_OK = 0;
const D3DXERR_INVALIDDATA = 0x88760b59;
const E_OUTOFMEMORY = 0x8007000e;
const RT_BITMAP = 2;
const RT_RCDATA = 10;
const LONGEST_NAME = 1024;

/**
 * A volume's level as one: its slices, which a file holds one after another.
 *
 * @param {import('./formats.js').Level[]} slices
 */
export function wholeLevel(slices){
    const [{ data }] = slices;
    return { ...slices[0], depth: slices.length,
        data: new Uint8Array(data.buffer, data.byteOffset, data.length * slices.length) };
}

/** @param {TextureHost} host */
export function createImageSources(host){
    const { guest } = host;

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
     * The ways to an image file's bytes, each null when there are none.
     */
    const sources = {
        /** @param {number} data @param {number} size */
        memory: (data, size)=>({ address: data, size: size >>> 0 }),
        /**
         * @param {string} api @param {number} at @param {Text} text
         * @param {(bytes: Uint8Array | null) => Promise<number>} use
         * @returns {Promise<number>}
         */
        file: async(api, at, text, use)=>{
            const path = text.read(at, LONGEST_NAME);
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
         * @param {string} api @param {number} module @param {number} name @param {Text} text
         * @param {(bytes: Source) => Promise<number>} use
         * @returns {Promise<number>}
         */
        resource: async(api, module, name, text, use)=>{
            const resource = wholeAddress(name);
            const key = resource < 0x10000 ? resource : text.read(resource, LONGEST_NAME);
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
     * The first level of an image - a cube map's first face, a volume with its slices - and the
     * description of the whole of it. The bytes stay for as long as the work.
     *
     * @param {Work} work @param {string} api @param {Source} found @param {boolean} volumes
     *     Whether one is taken: a surface is made of a flat image.
     */
    const firstLevelOf = async(work, api, found, volumes)=>{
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
        if (image.depth && !volumes)
        {
            host.divergence?.(api, 'answered D3DXERR_INVALIDDATA: a volume: not a 2D texture');
            return D3DXERR_INVALIDDATA;
        }
        const level = image.volume ? wholeLevel(image.volume[0]) : { ...image.levels[0], depth: 1 };
        if (borrowed && inFile(file, level.data))
        {
            const bytes = storage(work, level.data);
            if (!bytes)
            {
                return E_OUTOFMEMORY;
            }
            level.data = bytes;
        }
        if (borrowed && level.palette)
        {
            level.palette = level.palette.slice();
        }
        return { level, info: infoOf(image) };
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

    return { describe, firstLevelOf, infoOf, read, sources, storage };
}
