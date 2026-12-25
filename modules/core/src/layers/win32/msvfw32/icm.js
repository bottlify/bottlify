/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The installable-compressor manager (ICM) of Video for Windows: which
 * codecs the machine has, an HIC for each one opened, and the messages a
 * program sends through it (vfw.h, "Video Compression Manager").
 *
 * A codec is one of three kinds, as on Windows:
 *
 * - a driver the registry names, `HKLM\Software\Microsoft\Windows NT\CurrentVersion\Drivers32`
 *   value `vidc.cvid` = `iccvid.dll`: a system codec this layer answers itself
 *   (`codecs.js`), or a DLL a game installed, loaded and sent messages through
 *   its exported DriverProc;
 * - a function a program installed with ICInstall(ICINSTALL_FUNCTION): its own
 *   code, called as a DriverProc;
 * - none, and the manager says so: ICOpen answers NULL.
 *
 * FOURCCs name codecs without regard to case when a program opens one, as
 * Windows matches them; what a codec accepts in a stream's header is its own
 * business, and the system codecs take their FOURCC only as streams spell it.
 *
 * Drivers the registry lists are read once, when the library is loaded, for
 * enumeration by index (ICInfo's fccHandler below 256): one installed later is
 * found by its FOURCC but not by its index, as on Windows. A function installed
 * at any time is both.
 */

import {
    SYSTEM_CODECS, DRV_CLOSE, ICERR_OK, ICERR_BADHANDLE, ICERR_UNSUPPORTED, ICM_GETINFO,
    ICM_COMPRESS_QUERY, ICM_DECOMPRESS_QUERY, ICM_DECOMPRESS_GET_FORMAT, ICM_DECOMPRESS_GET_PALETTE,
    ICM_COMPRESS_GET_FORMAT, ICM_COMPRESS_GET_SIZE, ICM_COMPRESS_BEGIN, ICM_COMPRESS,
    ICM_COMPRESS_END, ICINFO_SIZE, ICVERSION, HEADER_SIZE, BI_RGB, BI_BITFIELDS, fourcc,
    infoOf, readHeader, strideOf, coloursOf,
} from './codecs.js';
import { wholeAddress } from '../common/pointers.js';
import { read, write } from '../../../system/layout.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { COMPVARS, ICCOMPRESS, ICOPEN } from './structs.js';

/** Where the registry lists the drivers, its values `type.handler`. */
export const DRIVERS32 = 'Software\\Microsoft\\Windows NT\\CurrentVersion\\Drivers32';

const DRV_LOAD = 1;
const DRV_ENABLE = 2;
const DRV_OPEN = 3;
const DRV_DISABLE = 5;
const DRV_FREE = 6;

const ICMODE_COMPRESS = 1;
export const ICMODE_DECOMPRESS = 2;
export const ICMODE_FASTDECOMPRESS = 3;
export const ICMODE_QUERY = 4;
const ICMODE_FASTCOMPRESS = 5;
const ICMODE_DRAW = 8;
const ICM_DRAW_QUERY = 0x401f;

const ICINSTALL_FUNCTION = 0x0001;
const ICINSTALL_DRIVER = 0x0002;
const ICINSTALL_UNICODE = 0x8000;

const ICCOMPRESS_KEYFRAME = 1;
const AVIIF_KEYFRAME = 0x10;
/** The longest driver file name, in characters. */
const MAX_PATH = 260;
/** The first HIC handed out, and the step between: small and never zero. */
const FIRST_HIC = 0x2000;

/** A FOURCC, a type or a handler, as one compares it: lower case. */
const folded = (/** @type {number} */ code)=>{
    let out = 0;
    for (let shift = 0; shift < 32; shift += 8)
    {
        let byte = code >>> shift & 255;
        if (byte >= 0x41 && byte <= 0x5a)
        {
            byte |= 0x20;
        }
        out |= byte << shift;
    }
    return wholeAddress(out);
};

/** A FOURCC as the four characters the registry names it with. */
const textOf = (/** @type {number} */ code)=>String.fromCharCode(code & 255, code >>> 8 & 255,
    code >>> 16 & 255, code >>> 24 & 255);

/**
 * @typedef {Object} IcmHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ values: (path: string) => [string, string][], get: (path: string, name: string) =>
 *     string | null,
 * set: (path: string, name: string, value: string) => void, remove: (path: string, name: string) =>
 *     boolean }} drivers
 *     the registry's driver list
 * @property {(entry: number, args: number[], thread?: any) => Promise<number>} call the program's
 *     code
 * @property {() => any} [callerThread]
 * @property {(bytes: number) => number} allocate  guest memory, GlobalAlloc's
 * @property {(address: number) => void} free
 * @property {(name: string) => Promise<number> | number} [loadDriver] a codec DLL's DriverProc, 0
 *     if none
 * @property {(name: string) => string | null} [iniDriver]  system.ini's [drivers32] entry of a name
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @typedef {Object} Driver
 * @property {number} type @property {number} handler
 * @property {'system' | 'function' | 'library'} kind
 * @property {import('./codecs.js').Codec} [codec]
 * @property {number} [proc]  the DriverProc of a function or a library
 * @property {string} [file]  the file the registry names
 */

/** @param {IcmHost} host */
export function createIcm(host){
    const { guest } = host;
    const memory = guest;
    const P = guest.pointerSize;
    /** @type {Driver[]} */
    const installed = [];
    /**
     * @type {Map<number, { driver: Driver, id: number, send: (message: number, first: number,
     *     second: number, thread?: any) => number | Promise<number> }>}
     */
    const open = new Map();
    let nextHic = FIRST_HIC;

    /**
     * A driver as a registry value names it: `type.handler` and its file.
     *
     * @param {string} name @param {string} value @returns {Driver | null}
     */
    const fromRegistry = (name, value)=>{
        const dot = name.indexOf('.');
        if (dot !== 4 || name.length !== 9)
        {
            return null;
        }
        const type = fourcc(name.slice(0, 4));
        const handler = fourcc(name.slice(5));
        const codec = SYSTEM_CODECS.find(one=>one.driver.toLowerCase() === value.toLowerCase()
            && folded(one.handler) === folded(handler));
        return codec ? { type, handler, kind: 'system', codec, file: value }
            : { type, handler, kind: 'library', file: value };
    };
    /** The drivers the registry lists as the library loads: what an index enumerates. */
    const listed = host.drivers.values(DRIVERS32)
        .map(([name, value])=>fromRegistry(name, value)).filter(driver=>driver !== null)
        .filter(driver=>/** @type {Driver} */ (driver).type === fourcc('vidc')
            || /** @type {Driver} */ (driver).type === fourcc('vids'));

    /** Every driver an index counts, the registry's then the functions'. */
    const enumerated = ()=>[.../** @type {Driver[]} */ (listed), ...installed];

    /** @param {number} type @param {number} handler @returns {Driver | null} */
    const find = (type, handler)=>{
        const fun = installed.find(one=>folded(one.type) === folded(type)
            && folded(one.handler) === folded(handler));
        if (fun)
        {
            return fun;
        }
        const name = `${textOf(type)}.${textOf(handler)}`;
        const value = host.drivers.values(DRIVERS32)
            .find(([key])=>key.toLowerCase() === name.toLowerCase());
        if (value)
        {
            return fromRegistry(value[0], value[1]);
        }
        // An older program installs its codec in system.ini's [drivers32], as
        // the registry's list was before NT; the manager reads it after the registry.
        const file = host.iniDriver?.(name);
        return file ? fromRegistry(name, file) : null;
    };

    /**
     * @param {Driver} driver @param {number} id @param {number} hic @param {number} message @param
     *     {number} first @param {number} second @param {any} [thread]  Whose call it is.
     */
    const callDriver = (driver, id, hic, message, first, second, thread = host.callerThread?.())=>
        host.call(/** @type {number} */ (driver.proc),
            [id, hic, message, wholeAddress(first), wholeAddress(second)], thread);

    /**
     * Opens a driver: a system codec at once, a function or a library through
     * DRV_LOAD, DRV_ENABLE and DRV_OPEN, whose answer is the instance's id.
     *
     * @param {Driver} driver @param {number} type @param {number} handler @param {number} mode
     * @returns {Promise<number>}
     */
    const openDriver = async(driver, type, handler, mode)=>{
        const thread = host.callerThread?.();
        const hic = nextHic;
        if (driver.kind === 'system')
        {
            const codec = /** @type {import('./codecs.js').Codec} */ (driver.codec);
            nextHic += 4;
            open.set(hic, { driver, id: 0, send: codec.open(memory) });
            return hic;
        }
        if (driver.kind === 'library' && driver.proc === undefined)
        {
            const proc = await (host.loadDriver?.(driver.file ?? '') ?? 0);
            if (!proc)
            {
                host.divergence?.('msvfw32',
                    `the codec ${textOf(driver.type)}.${textOf(driver.handler)}`
                    + ` names ${driver.file}, which has no DriverProc to load`);
                return 0;
            }
            driver.proc = proc;
        }
        nextHic += 4;
        const O = ICOPEN.at(P);
        const icopen = host.allocate(O.SIZE);
        guest.fill(icopen, 0, O.SIZE);
        guest.set32(icopen + O.dwSize, O.SIZE);
        guest.set32(icopen + O.fccType, type);
        guest.set32(icopen + O.fccHandler, handler);
        guest.set32(icopen + O.dwVersion, ICVERSION);
        guest.set32(icopen + O.dwFlags, mode);
        await callDriver(driver, 0, hic, DRV_LOAD, 0, 0, thread);
        await callDriver(driver, 0, hic, DRV_ENABLE, 0, 0, thread);
        const id = await callDriver(driver, 0, hic, DRV_OPEN, 0, icopen, thread) >>> 0;
        host.free(icopen);
        if (id === 0)
        {
            return 0;
        }
        open.set(hic, { driver, id,
            send: (message, first, second, caller)=>
                callDriver(driver, id, hic, message, first, second, caller) });
        return hic;
    };

    /** @param {number} type @param {number} handler @param {number} mode */
    const icOpen = async(type, handler, mode)=>{
        const driver = handler === 0
            ? enumerated().find(one=>folded(one.type) === folded(type)) ?? null
            : find(type, handler);
        return driver ? openDriver(driver, type >>> 0, handler >>> 0, mode >>> 0) : 0;
    };

    /** @param {number} hic @param {number} message @param {number} first @param {number} second
     * @param {any} [thread]  Whose call it is, after a wait. */
    const send = async(hic, message, first, second, thread = host.callerThread?.())=>{
        const instance = open.get(hic >>> 0);
        if (!instance)
        {
            return ICERR_BADHANDLE;
        }
        return (await instance.send(message >>> 0, wholeAddress(first), wholeAddress(second),
            thread)) | 0;
    };

    /** @param {number} hic */
    const close = async hic=>{
        const thread = host.callerThread?.();
        const instance = open.get(hic >>> 0);
        if (!instance)
        {
            return ICERR_BADHANDLE;
        }
        open.delete(hic >>> 0);
        await instance.send(DRV_CLOSE, 0, 0, thread);
        if (instance.driver.kind !== 'system')
        {
            await callDriver(instance.driver, 0, hic, DRV_DISABLE, 0, 0, thread);
            await callDriver(instance.driver, 0, hic, DRV_FREE, 0, 0, thread);
        }
        return ICERR_OK;
    };

    /**
     * ICINFO as the manager knows a driver without opening it: its type,
     * handler and file, no name - a name is the codec's to give through
     * ICGetInfo.
     *
     * @param {number} type @param {number} handler @param {string} file
     */
    const managerInfo = (type, handler, file)=>{
        const bytes = new Uint8Array(ICINFO_SIZE);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, ICINFO_SIZE, true);
        view.setUint32(4, type, true);
        view.setUint32(8, handler, true);
        view.setUint32(20, ICVERSION, true);
        for (let i = 0; i < Math.min(file.length, 127); i++)
        {
            view.setUint16(312 + i * 2, file.charCodeAt(i), true);
        }
        return bytes;
    };

    /**
     * BOOL ICInfo(fccType, fccHandler, ICINFO *info): a handler below 256 is an
     * index among the drivers of the type (any type for 0). A function driver
     * fills its own ICINFO: the manager clears it and sends ICM_GETINFO.
     *
     * @param {number} type @param {number} handler @param {number} info
     */
    const icInfo = async(type, handler, info)=>{
        type >>>= 0;
        handler >>>= 0;
        let driver;
        if (handler < 256)
        {
            const ofType = enumerated().filter(one=>type === 0
                || folded(one.type) === folded(type));
            driver = ofType[handler] ?? null;
        }
        else
        {
            driver = find(type, handler);
        }
        if (!driver)
        {
            if (info >>> 0)
            {
                guest.setBytes(info, managerInfo(type, handler, ''));
            }
            return 0;
        }
        if (!(info >>> 0))
        {
            return 1;
        }
        if (driver.kind === 'function')
        {
            guest.setBytes(info, managerInfo(0, 0, ''));
            await callDriver(driver, 0, 0, ICM_GETINFO, info, ICINFO_SIZE);
            return 1;
        }
        guest.setBytes(info, managerInfo(driver.type, driver.handler,
            driver.file ?? ''));
        return 1;
    };

    /** @param {number} hic @param {number} info @param {number} size */
    const icGetInfo = async(hic, info, size)=>{
        const instance = open.get(hic >>> 0);
        if (!instance || !(info >>> 0))
        {
            return 0;
        }
        if (instance.driver.kind === 'system')
        {
            const bytes = infoOf(/** @type {import('./codecs.js').Codec} */ (instance.driver.codec))
                .subarray(0, Math.min(size >>> 0, ICINFO_SIZE));
            guest.setBytes(info, bytes);
            return bytes.length;
        }
        return send(hic, ICM_GETINFO, info, size);
    };

    /**
     * HIC ICLocate(fccType, fccHandler, in, out, wFlags): the first codec that
     * answers the mode's query for the formats - the one the stream names
     * first, then every codec of the type.
     *
     * @param {number} type @param {number} handler @param {number} input @param {number} output
     * @param {number} mode
     */
    const icLocate = async(type, handler, input, output, mode)=>{
        const thread = host.callerThread?.();
        const message = (mode & 0xff) === ICMODE_COMPRESS || (mode & 0xff) === ICMODE_FASTCOMPRESS
            ? ICM_COMPRESS_QUERY : (mode & 0xff) === ICMODE_DRAW ? ICM_DRAW_QUERY
                : ICM_DECOMPRESS_QUERY;
        /** @param {Driver} driver */
        const tryDriver = async driver=>{
            const hic = await openDriver(driver, driver.type, driver.handler, mode);
            if (!hic)
            {
                return 0;
            }
            if (await send(hic, message, input, output, thread) === ICERR_OK)
            {
                return hic;
            }
            await close(hic);
            return 0;
        };
        if (handler >>> 0)
        {
            const driver = find(type, handler);
            return driver ? tryDriver(driver) : 0;
        }
        const named = readHeader(memory, input)?.compression ?? 0;
        /** @type {Driver[]} */
        const order = [];
        if (named > 0xffff)
        {
            const first = find(type, named);
            if (first)
            {
                order.push(first);
            }
        }
        for (const driver of enumerated())
        {
            if (folded(driver.type) === folded(type) && !order.includes(driver))
            {
                order.push(driver);
            }
        }
        for (const driver of order)
        {
            const hic = await tryDriver(driver);
            if (hic)
            {
                return hic;
            }
        }
        return 0;
    };

    /**
     * HIC ICGetDisplayFormat(hic, in, out, BitDepth, dx, dy): an output the
     * codec decompresses to for a display: the depth asked (32 for none) at the
     * size asked (the input's for none), then 16 bits as RGB and as 5-6-5
     * bitfields, 24 and 32 - none shallower than asked - then 32 bits at the
     * input's size, and last whatever the codec's own default output is. An
     * 8-bit answer asks the codec for its palette.
     *
     * @param {number} hic @param {number} input @param {number} output
     * @param {number} depth @param {number} width @param {number} height
     */
    const icGetDisplayFormat = async(hic, input, output, depth, width, height)=>{
        const thread = host.callerThread?.();
        const source = readHeader(memory, input);
        if (!source || !(output >>> 0))
        {
            return 0;
        }
        if (!(hic >>> 0))
        {
            hic = await icLocate(fourcc('vidc'), 0, input, 0, ICMODE_DECOMPRESS);
            if (!hic)
            {
                return 0;
            }
        }
        depth = depth | 0 || 32;
        if ((width | 0) <= 0 || (height | 0) <= 0)
        {
            width = source.width;
            height = source.height;
        }
        // A copy: each try starts from the input header as it was, even where
        // output and input are one block the tries write.
        const base = guest.snapshot(input, HEADER_SIZE);
        /** @param {number} w @param {number} h @param {number} bits @param {number} compression */
        const tryFormat = async(w, h, bits, compression)=>{
            guest.setBytes(output, base);
            guest.set32(output + B.biSize, HEADER_SIZE);
            guest.set32(output + B.biWidth, w);
            guest.set32(output + B.biHeight, h);
            guest.set16(output + B.biBitCount, bits);
            guest.set32(output + B.biCompression, compression);
            guest.set32(output + B.biSizeImage, strideOf(w, bits) * Math.abs(h));
            if (compression === BI_BITFIELDS)
            {
                guest.set32s(wholeAddress(output) + HEADER_SIZE, [0xf800, 0x07e0, 0x001f]);
            }
            return await send(hic, ICM_DECOMPRESS_QUERY, input, output, thread) === ICERR_OK;
        };
        /** @type {[number, number, number, number][]} */
        const tries = [[width, height, depth, BI_RGB]];
        if (depth <= 16)
        {
            tries.push([width, height, 16, BI_RGB], [width, height, 16, BI_BITFIELDS]);
        }
        if (depth <= 24)
        {
            tries.push([width, height, 24, BI_RGB]);
        }
        if (depth <= 32)
        {
            tries.push([width, height, 32, BI_RGB]);
        }
        tries.push([source.width, source.height, 32, BI_RGB]);
        for (const [w, h, bits, compression] of tries)
        {
            if (await tryFormat(w, h, bits, compression))
            {
                if (bits === 8)
                {
                    await send(hic, ICM_DECOMPRESS_GET_PALETTE, input, output, thread);
                }
                return hic;
            }
        }
        await send(hic, ICM_DECOMPRESS_GET_FORMAT, input, output, thread);
        return hic;
    };

    const V = COMPVARS.at(P);
    /** A COMPVARS field, a pointer whole. @param {number} pc @param {string} name */
    const field = (pc, name)=>Number(read(guest, pc, V, name));
    /** @param {number} pc @param {string} name @param {number} value */
    const setField = (pc, name, value)=>write(guest, pc, V, name, value);
    const ICMF_COMPVARS_VALID = 0x0001;

    /**
     * BOOL ICSeqCompressFrameStart(COMPVARS *pc, BITMAPINFO *lpbiIn): copies the
     * input format, asks the codec for its output format, makes the buffers a
     * frame is compressed into and from, and begins.
     *
     * @param {number} pc @param {number} info
     */
    const seqStart = async(pc, info)=>{
        const thread = host.callerThread?.();
        const header = readHeader(memory, info);
        const hic = field(pc, 'hic');
        if (!header || !open.has(hic))
        {
            return 0;
        }
        const inSize = (header.size || HEADER_SIZE) + coloursOf(header) * 4;
        const biIn = host.allocate(inSize);
        guest.copy(biIn, info, inSize);
        const outSize = await send(hic, ICM_COMPRESS_GET_FORMAT, biIn, 0, thread);
        if (outSize <= 0)
        {
            host.free(biIn);
            return 0;
        }
        const biOut = host.allocate(outSize);
        if (await send(hic, ICM_COMPRESS_GET_FORMAT, biIn, biOut, thread) !== ICERR_OK)
        {
            host.free(biIn);
            host.free(biOut);
            return 0;
        }
        const bitsSize = Math.max(await send(hic, ICM_COMPRESS_GET_SIZE, biIn, biOut, thread),
            readHeader(memory, biOut)?.sizeImage ?? 0);
        const bitsOut = host.allocate(Math.max(bitsSize, 4));
        const bitsPrev = host.allocate(Math.max(strideOf(header.width, header.bitCount)
            * Math.abs(header.height), 4));
        if (await send(hic, ICM_COMPRESS_BEGIN, biIn, biOut, thread) !== ICERR_OK)
        {
            [biIn, biOut, bitsOut, bitsPrev].forEach(host.free);
            return 0;
        }
        setField(pc, 'lpbiIn', biIn);
        setField(pc, 'lpbiOut', biOut);
        setField(pc, 'lpBitsOut', bitsOut);
        setField(pc, 'lpBitsPrev', bitsPrev);
        setField(pc, 'lFrame', 0);
        setField(pc, 'lKeyCount', field(pc, 'lKey'));
        return 1;
    };

    /**
     * LPVOID ICSeqCompressFrame(COMPVARS *pc, UINT uiFlags, LPVOID lpBits,
     *     BOOL *pfKey, LONG *plSize): compresses one frame - a key frame every
     * lKey frames, the first always - and hands back the buffer it is in.
     *
     * @param {number} pc @param {number} bits @param {number} keyOut @param {number} sizeOut
     */
    const seqFrame = async(pc, bits, keyOut, sizeOut)=>{
        const thread = host.callerThread?.();
        const hic = field(pc, 'hic');
        const biIn = field(pc, 'lpbiIn');
        const biOut = field(pc, 'lpbiOut');
        const bitsOut = field(pc, 'lpBitsOut');
        const bitsPrev = field(pc, 'lpBitsPrev');
        const frame = field(pc, 'lFrame');
        const every = field(pc, 'lKey');
        const header = readHeader(memory, biIn);
        if (!open.has(hic) || !header || !biOut)
        {
            return 0;
        }
        const key = frame === 0 || (every > 0 && frame % every === 0);
        // The record, then the ckid and the flags the codec answers in.
        const C = ICCOMPRESS.at(P);
        const call = host.allocate(C.SIZE + 8);
        const ckid = call + C.SIZE;
        guest.fill(call, 0, C.SIZE + 8);
        guest.set32(call + C.dwFlags, key ? ICCOMPRESS_KEYFRAME : 0);
        guest.setPtr(call + C.lpbiOutput, biOut);
        guest.setPtr(call + C.lpOutput, bitsOut);
        guest.setPtr(call + C.lpbiInput, biIn);
        guest.setPtr(call + C.lpInput, wholeAddress(bits));
        guest.setPtr(call + C.lpckid, ckid);
        guest.setPtr(call + C.lpdwFlags, ckid + 4);
        guest.set32(call + C.lFrameNum, frame);
        guest.set32(call + C.dwFrameSize, sizeOut !== 0 ? guest.u32(sizeOut) : 0);
        guest.set32(call + C.dwQuality, field(pc, 'lQ'));
        guest.setPtr(call + C.lpbiPrev, key ? 0 : biIn);
        // The system encoder can use the sequence's own history. It reads
        // nothing from it on a key frame. External drivers keep their ABI.
        const system = open.get(hic)?.driver.kind === 'system';
        guest.setPtr(call + C.lpPrev, key && !system ? 0 : bitsPrev);
        const answer = await send(hic, ICM_COMPRESS, call, C.SIZE, thread);
        const flags = guest.u32(ckid + 4);
        host.free(call);
        if (answer !== ICERR_OK)
        {
            return 0;
        }
        const length = strideOf(header.width, header.bitCount) * Math.abs(header.height);
        guest.copy(bitsPrev, bits, length);
        setField(pc, 'lFrame', frame + 1);
        if (keyOut !== 0)
        {
            guest.set32(keyOut, (flags & AVIIF_KEYFRAME) !== 0 || key ? 1 : 0);
        }
        if (sizeOut !== 0)
        {
            guest.set32(sizeOut, readHeader(memory, biOut)?.sizeImage ?? 0);
        }
        return bitsOut;
    };

    /**
     * void ICSeqCompressFrameEnd(COMPVARS *pc): ends, and frees the frame buffers. @param {number}
     *     pc
     */
    const seqEnd = async pc=>{
        const thread = host.callerThread?.();
        const hic = field(pc, 'hic');
        if (open.has(hic))
        {
            await send(hic, ICM_COMPRESS_END, 0, 0, thread);
        }
        for (const name of ['lpbiIn', 'lpBitsOut', 'lpBitsPrev'])
        {
            const at = field(pc, name);
            if (at)
            {
                host.free(at);
                setField(pc, name, 0);
            }
        }
    };

    /**
     * void ICCompressorFree(COMPVARS *pc): frees what the structure still owns
     * and closes its compressor, when the flags say the structure is one the
     * manager filled.
     *
     * @param {number} pc
     */
    const compressorFree = async pc=>{
        if (pc === 0 || (field(pc, 'dwFlags') & ICMF_COMPVARS_VALID) === 0)
        {
            return;
        }
        for (const name of ['lpbiIn', 'lpbiOut', 'lpBitsOut', 'lpBitsPrev', 'lpState'])
        {
            const at = field(pc, name);
            if (at)
            {
                host.free(at);
                setField(pc, name, 0);
            }
        }
        const hic = field(pc, 'hic');
        if (hic)
        {
            await close(hic);
            setField(pc, 'hic', 0);
        }
        setField(pc, 'dwFlags', 0);
    };

    /**
     * BOOL ICInstall(fccType, fccHandler, LPARAM lParam, LPSTR szDesc, UINT wFlags):
     * a function the program's own (ICINSTALL_FUNCTION), or a driver file the
     * registry is to name (ICINSTALL_DRIVER, the name ANSI or, with
     * ICINSTALL_UNICODE, wide).
     *
     * @param {number} type @param {number} handler @param {number} param @param {number} flags
     */
    const install = (type, handler, param, flags)=>{
        if (flags & ICINSTALL_FUNCTION)
        {
            const at = installed.findIndex(one=>folded(one.type) === folded(type)
                && folded(one.handler) === folded(handler));
            if (at >= 0)
            {
                installed.splice(at, 1);
            }
            installed.push({ type: type >>> 0, handler: handler >>> 0, kind: 'function',
                proc: wholeAddress(Number(param)) });
            return 1;
        }
        if (flags & ICINSTALL_DRIVER)
        {
            if (Number(param) === 0)
            {
                return 0;
            }
            const wide = (flags & ICINSTALL_UNICODE) !== 0;
            const file = guest.text(wholeAddress(Number(param)), wide,
                wide ? MAX_PATH * 2 : MAX_PATH);
            host.drivers.set(DRIVERS32, `${textOf(type)}.${textOf(handler)}`, file);
            return 1;
        }
        return 0;
    };

    /**
     * BOOL ICRemove(fccType, fccHandler, UINT wFlags) @param {number} type @param {number} handler
     */
    const remove = (type, handler)=>{
        const at = installed.findIndex(one=>folded(one.type) === folded(type)
            && folded(one.handler) === folded(handler));
        if (at >= 0)
        {
            installed.splice(at, 1);
            return 1;
        }
        const name = `${textOf(type)}.${textOf(handler)}`;
        const value = host.drivers.values(DRIVERS32)
            .find(([key])=>key.toLowerCase() === name.toLowerCase());
        return value && host.drivers.remove(DRIVERS32, value[0]) ? 1 : 0;
    };

    return { icOpen, close, send, icInfo, icGetInfo, icLocate, icGetDisplayFormat, seqStart,
        seqFrame,
        seqEnd, compressorFree, install, remove,
        /** Whether a handle is an open codec. @param {number} hic */
        isOpen: hic=>open.has(hic >>> 0),
        ICERR_UNSUPPORTED };
}
