/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The .btl bundle format on a host: read and write files of it with Node.
 * Published as `@bottlify/core/bundle/node`; the format's constants and
 * checksum, which a browser needs too, are `@bottlify/core/bundle`.
 *
 * A bundle holds a game and nothing else. What the game *is* -- its title, its
 * cover, which version this is -- lives in a manifest beside it, because that
 * is catalogue data: it changes without the bytes changing, it is read by
 * things that will never open the archive, and a format that carries it forces
 * a rewrite of gigabytes to correct a description.
 *
 * The shape is dictated by how it will be read: over HTTP, by a browser, a few
 * kilobytes at a time, in whatever order the game seeks. So
 *
 *   - a fixed header at the very front, so one small range request tells the
 *     reader where everything is;
 *   - data cut into fixed-size blocks, so reading a hundred bytes at a random
 *     offset costs one block, not a file;
 *   - a codec per block rather than per bundle, because game data is mostly
 *     already-compressed archives with a few executables mixed in, and the two
 *     want opposite answers;
 *   - the index at the end, so writing is a single forward pass over the input
 *     and never needs to seek back and patch a size.
 *
 * Layout:
 *
 *     0x00  magic "BTL1"                    4
 *     0x04  format version                  4
 *     0x08  block size                      4
 *     0x0c  reserved                        4
 *     0x10  index offset                    8
 *     0x18  index length (as stored)        8
 *     0x20  index codec                     4
 *     0x24  reserved                        4
 *           ... blocks, back to back ...
 *           ... index ...
 */

import { createReadStream, readSync } from 'node:fs';
import { open, stat, readdir, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import zlib from 'node:zlib';
import { MAGIC, HEADER_SIZE, FORMAT_VERSION, READABLE_VERSIONS, Codec, DEFAULT_BLOCK_SIZE, crc32 }
    from './bundle.js';

// Re-exported from the reader rather than restated here. A writer and a reader
// that each carry their own copy of a magic number, a header size or a version
// are two programs that can disagree about a file neither of them is wrong
// about -- and the version had already begun to.
//
// Codec: two compressors rather than one, chosen per block, because pack time
// is free and the two disagree often enough to matter. A reader must be able to
// decode whatever it finds; the manifest names the set a bundle actually used,
// so one that only has deflate can be told before it fetches anything.
export { MAGIC, HEADER_SIZE, FORMAT_VERSION, READABLE_VERSIONS, Codec, DEFAULT_BLOCK_SIZE };


/**
 * A block is stored uncompressed unless compression saves at least this much.
 *
 * Below it the saving is not worth the decompression on every future read --
 * and on this kind of data most blocks land at "saves nothing at all", so the
 * threshold is what keeps the archive fast rather than merely small.
 */
const MIN_SAVING = 0.04;

/**
 * How much of a block to compress before deciding whether to compress it.
 *
 * Game data is mostly already-compressed archives, and compressing all of it to
 * discover that is most of the build time. A cheap look at part of a block
 * predicts the rest well enough, because a block is one kind of data.
 *
 * A fraction and nothing else. A fixed size silently becomes a worse predictor
 * as the block grows -- a compressible region diluted into a large block stops
 * clearing the threshold, and the block is stored whole. That is what made large
 * blocks look bad when this was 96 KiB regardless, and a cap does the same thing
 * one block size later, which is why there is no longer one.
 */
const PROBE_FRACTION = 0.4;
const PROBE_LEVEL = 1;

const deflate = (/** @type {Buffer} */ bytes, /** @type {number} */ level)=>
    zlib.deflateRawSync(bytes, { level });
const inflate = (/** @type {Buffer | Uint8Array} */ bytes)=>zlib.inflateRawSync(bytes);

// Bundles packed before deflate became the only codec carry zstd blocks, so
// they are still read; nothing writes them.
const zstdUnpack = (/** @type {Buffer | Uint8Array} */ bytes)=>zlib.zstdDecompressSync(bytes);

/**
 * Chooses how to store one block, and returns it stored that way.
 *
 * @param {Buffer} block
 * @param {number} level
 * @returns {{ codec: number, bytes: Buffer }}
 */
export function packBlock(block, level = 9){
    const probeBytes = Math.ceil(block.length * PROBE_FRACTION);
    const probe = block.length > probeBytes ? block.subarray(0, probeBytes) : block;
    const sample = deflate(probe, PROBE_LEVEL);
    if (sample.length > probe.length * (1 - MIN_SAVING))
    {
        return { codec: Codec.STORED, bytes: block };
    }

    const packed = deflate(block, level);
    return packed.length <= block.length * (1 - MIN_SAVING)
        ? { codec: Codec.DEFLATE_RAW, bytes: packed }
        : { codec: Codec.STORED, bytes: block };
}

/**
 * @param {number} codec
 * @param {Buffer | Uint8Array} bytes
 * @returns {Buffer | Uint8Array}
 */
export function unpackBlock(codec, bytes){
    switch (codec){
        case Codec.STORED:
            return bytes;
        case Codec.DEFLATE_RAW:
            return inflate(bytes);
        case Codec.ZSTD:
            return zstdUnpack(bytes);
        default:
            throw new Error(`btl: unknown block codec ${codec}`);
    }
}

/**
 * Every file under a directory, in a stable order, with the paths a guest will
 * ask for: relative to the root and separated by backslashes.
 *
 * @param {string} root
 * @returns {Promise<{ files: { path: string, source: string, size: number }[],
 *                     directories: string[] }>}
 */
export async function scanTree(root){
    /** @type {{ path: string, source: string, size: number }[]} */
    const files = [];
    /** @type {string[]} */
    const directories = [];

    /** @param {string} dir */
    async function walk(dir){
        const entries = await readdir(dir, { withFileTypes: true });
        // Sorted so a rebuild of the same input produces the same bundle: a
        // directory listing's order is the filesystem's business, not ours.
        entries.sort((a, b)=>a.name < b.name ? -1 : 1);

        for (const entry of entries)
        {
            const path = join(dir, entry.name);
            if (entry.isDirectory())
            {
                await walk(path);
            }
            else if (entry.isFile())
            {
                const info = await stat(path);
                files.push({
                    path: relative(root, path).split(sep).join('\\'),
                    source: path,
                    size: info.size,
                });
            }
        }
        // An empty directory is part of what a program expects to find: some
        // create files in one and fail if it is missing, and nothing about the
        // file list would put it back. Only a genuinely empty one is recorded --
        // a directory holding another is rebuilt along with what it holds.
        if (entries.length === 0 && dir !== root)
        {
            directories.push(relative(root, dir).split(sep).join('\\'));
        }
    }

    await walk(root);
    return { files, directories };
}

/**
 * Writes a translation seed as a run of blocks at `cursor`, the way a file's
 * are written, and answers the index's `translations` entry for it.
 *
 * The seed is what the translator made of this bundle's code on one machine
 * (`exportSeed` in the cpu layer's translation store): a first run on another
 * starts its store from it instead of empty. It is not a file of the volume --
 * a guest never sees it, and a reader that does not know the entry skips it
 * -- and it is kept out of the bundle's digest, which stays that of the game.
 *
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {Uint8Array} seed
 * @param {{ offset: number, packed: number, codec: number, crc: number }[]} blocks  appended to
 * @param {number} cursor  where the first block goes
 * @param {{ blockSize: number, level: number, store: boolean }} how
 * @returns {Promise<{ cursor: number, entry: { size: number, firstBlock: number,
 *     blocks: number, sha256: string } }>}
 */
async function writeTranslations(handle, seed, blocks, cursor, { blockSize, level, store }){
    const bytesOf = Buffer.from(seed.buffer, seed.byteOffset, seed.byteLength);
    const firstBlock = blocks.length;
    for (let at = 0; at < bytesOf.length; at += blockSize)
    {
        const block = bytesOf.subarray(at, Math.min(at + blockSize, bytesOf.length));
        const { codec, bytes } = store
            ? { codec: Codec.STORED, bytes: block }
            : packBlock(block, level);
        await handle.write(bytes, 0, bytes.length, cursor);
        blocks.push({ offset: cursor, packed: bytes.length, codec, crc: crc32(bytes) });
        cursor += bytes.length;
    }
    return {
        cursor,
        entry: {
            size: bytesOf.length,
            firstBlock,
            blocks: blocks.length - firstBlock,
            sha256: createHash('sha256').update(bytesOf).digest('hex'),
        },
    };
}

/**
 * Writes a bundle.
 *
 * @param {Object} options
 * @param {string} options.root         Directory to pack.
 * @param {string} options.output       Path of the .btl file.
 * @param {number} [options.blockSize]
 * @param {number} [options.level]
 * @param {boolean} [options.store]     Store everything; skip compression entirely.
 * @param {(block: Buffer, level: number) => { codec: number, bytes: Buffer }} [options.pack]
 *     How a block is stored (`packBlock`); a test writes the codecs older bundles carry.
 * @param {Uint8Array} [options.translations]  A translation seed to carry.
 * @param {(progress: any) => void} [options.onProgress]
 * @returns {Promise<any>} what the manifest needs to know about the bundle
 */
export async function writeBundle(options){
    const {
        root, output, blockSize = DEFAULT_BLOCK_SIZE, level = 9, store = false, onProgress,
        translations, pack = packBlock,
    } = options;
    const { files, directories } = await scanTree(root);
    const handle = await open(output, 'w');

    const header = Buffer.alloc(HEADER_SIZE);
    header.write(MAGIC, 0, 'latin1');
    header.writeUInt32LE(FORMAT_VERSION, 4);
    header.writeUInt32LE(blockSize, 8);
    await handle.write(header, 0, HEADER_SIZE, 0);

    /** @type {{ offset: number, packed: number, codec: number, crc: number }[]} */
    const blocks = [];
    /** @type {any[]} */
    const index = [];
    const digest = createHash('sha256');

    let cursor = HEADER_SIZE;
    let rawTotal = 0;
    let packedTotal = 0;

    for (const file of files)
    {
        const firstBlock = blocks.length;
        const fileDigest = createHash('sha256');

        // Streamed rather than read whole: a bundle holds files far larger than
        // this process may hold in memory.
        const stream = createReadStream(file.source, { highWaterMark: blockSize });
        /** @type {Buffer[]} */
        let pending = [];
        let pendingBytes = 0;

        /** @param {Buffer} block */
        const emit = async block=>{
            fileDigest.update(block);
            const { codec, bytes } = store
                ? { codec: Codec.STORED, bytes: block }
                : pack(block, level);
            await handle.write(bytes, 0, bytes.length, cursor);
            digest.update(bytes);
            // Over the stored bytes, not the block's contents: this is checked
            // when a block arrives, before anything decodes it, so it has to be
            // a checksum of what actually travels.
            blocks.push({ offset: cursor, packed: bytes.length, codec, crc: crc32(bytes) });
            cursor += bytes.length;
            rawTotal += block.length;
            packedTotal += bytes.length;
            onProgress?.({ path: file.path, rawTotal, packedTotal, blocks: blocks.length });
        };

        for await (const chunk of stream)
        {
            pending.push(chunk);
            pendingBytes += chunk.length;
            while (pendingBytes >= blockSize)
            {
                const joined = Buffer.concat(pending, pendingBytes);
                await emit(joined.subarray(0, blockSize));
                pending = [joined.subarray(blockSize)];
                pendingBytes = pending[0].length;
            }
        }
        if (pendingBytes > 0)
        {
            await emit(Buffer.concat(pending, pendingBytes));
        }
        index.push({
            path: file.path,
            size: file.size,
            firstBlock,
            blocks: blocks.length - firstBlock,
            sha256: fileDigest.digest('hex'),
        });
    }

    /** @type {any} */
    let member = null;
    if (translations && translations.length > 0)
    {
        const written = await writeTranslations(handle, translations, blocks, cursor,
            { blockSize, level, store });
        cursor = written.cursor;
        member = written.entry;
    }

    const indexJson = Buffer.from(JSON.stringify({ blockSize, files: index, directories, blocks,
        ...(member === null ? {} : { translations: member }) }));
    const indexBytes = deflate(indexJson, 9);
    await handle.write(indexBytes, 0, indexBytes.length, cursor);

    header.writeBigUInt64LE(BigInt(cursor), 0x10);
    header.writeBigUInt64LE(BigInt(indexBytes.length), 0x18);
    header.writeUInt32LE(Codec.DEFLATE_RAW, 0x20);
    await handle.write(header, 0, HEADER_SIZE, 0);
    await handle.close();

    const total = cursor + indexBytes.length;
    return {
        format: `btl/${FORMAT_VERSION}`,
        blockSize,
        files: index.length,
        directories: directories.length,
        uncompressedBytes: rawTotal,
        bytes: total,
        ratio: rawTotal === 0 ? 1 : packedTotal / rawTotal,
        storedBlocks: blocks.filter(block=>block.codec === Codec.STORED).length,
        totalBlocks: blocks.length,
        indexBytes: indexBytes.length,
        sha256: digest.digest('hex'),
        // The index carries every block's checksum, so it is the one part of
        // the container whose own integrity cannot be established from inside
        // it. This digest belongs in the manifest, which comes from somewhere
        // other than the bytes it describes -- and unlike the whole-bundle
        // digest it is cheap enough to check on every launch.
        indexSha256: createHash('sha256').update(indexBytes).digest('hex'),
        translations: member,
    };
}

/**
 * Puts a translation seed into a bundle already written, or takes it out
 * (`seed` null): its blocks go where the index was, or where the seed it
 * replaces began, and a new index after them -- the game's blocks are not
 * touched, so a seed made from a run of a bundle rides in that same bundle
 * without packing the game again. The index's digest changes, and with it
 * the manifest's `indexSha256`.
 *
 * @param {string} path
 * @param {Uint8Array | null} seed
 * @param {{ level?: number, store?: boolean }} [how]
 * @returns {Promise<{ bytes: number, indexSha256: string, translations: any }>}
 */
export async function attachTranslations(path, seed, { level = 9, store = false } = {}){
    const handle = await open(path, 'r+');
    try
    {
        const header = Buffer.alloc(HEADER_SIZE);
        await handle.read(header, 0, HEADER_SIZE, 0);
        if (header.toString('latin1', 0, 4) !== MAGIC)
        {
            throw new Error(`${path} is not a .btl bundle`);
        }
        const blockSize = header.readUInt32LE(8);
        const indexOffset = Number(header.readBigUInt64LE(0x10));
        const stored = Buffer.alloc(Number(header.readBigUInt64LE(0x18)));
        await handle.read(stored, 0, stored.length, indexOffset);
        const { translations: old, ...index } = JSON.parse(
            Buffer.from(unpackBlock(header.readUInt32LE(0x20), stored)).toString());

        let cursor = indexOffset;
        if (old)
        {
            // Written after every file's blocks, by this function or the writer.
            if (old.firstBlock + old.blocks !== index.blocks.length)
            {
                throw new Error(`${path}: the translations are not the last blocks`);
            }
            cursor = index.blocks[old.firstBlock].offset;
            index.blocks = index.blocks.slice(0, old.firstBlock);
        }
        /** @type {any} */
        let member = null;
        if (seed !== null && seed.length > 0)
        {
            const written = await writeTranslations(handle, seed, index.blocks, cursor,
                { blockSize, level, store });
            cursor = written.cursor;
            member = written.entry;
        }
        const indexBytes = deflate(Buffer.from(JSON.stringify(
            { ...index, ...(member === null ? {} : { translations: member }) })), 9);
        await handle.write(indexBytes, 0, indexBytes.length, cursor);
        header.writeBigUInt64LE(BigInt(cursor), 0x10);
        header.writeBigUInt64LE(BigInt(indexBytes.length), 0x18);
        header.writeUInt32LE(Codec.DEFLATE_RAW, 0x20);
        await handle.write(header, 0, HEADER_SIZE, 0);
        await handle.truncate(cursor + indexBytes.length);
        return {
            bytes: cursor + indexBytes.length,
            indexSha256: createHash('sha256').update(indexBytes).digest('hex'),
            translations: member,
        };
    }
    finally
    {
        await handle.close();
    }
}

/**
 * A bundle's bytes out of a file on this disk as `bundle.fetch` asks for them
 * (`bundle-fetch.js`): each view read where it is, a count passed over.
 *
 * @param {import('node:fs/promises').FileHandle} handle
 * @returns {import('./bundle-fetch.js').BundleFetch}
 */
export function fileFetcher(handle){
    /** @type {import('./bundle-fetch.js').BundleFetch} */
    const fetch = async(offset, places)=>{
        let at = offset;
        for (const place of places)
        {
            if (typeof place === 'number')
            {
                at += place;
                continue;
            }
            const { bytesRead } = await handle.read(place, 0, place.length, at);
            if (bytesRead !== place.length)
            {
                throw new Error(`short read: ${bytesRead} of ${place.length} bytes at ${at}`);
            }
            at += place.length;
        }
    };
    fetch.now = (offset, into)=>{
        const read = readSync(handle.fd, into, 0, into.length, offset);
        if (read !== into.length)
        {
            throw new Error(`short read: ${read} of ${into.length} bytes at ${offset}`);
        }
        return true;
    };
    return fetch;
}

/**
 * Opens a bundle for reading: the header and the index, and nothing else until
 * something is actually read.
 *
 * @param {string} path
 */
export async function openBundle(path){
    const handle = await open(path, 'r');
    try {
        return await readerOf(handle, path);
    } catch (e){
        // Node ends the process over a handle left to the collector.
        await handle.close();
        throw e;
    }
}

/**
 * The reader over an open bundle, which closes the handle when it is closed.
 *
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {string} path
 */
async function readerOf(handle, path){
    const header = Buffer.alloc(HEADER_SIZE);
    await handle.read(header, 0, HEADER_SIZE, 0);

    if (header.toString('latin1', 0, 4) !== MAGIC)
    {
        throw new Error(`${path} is not a .btl bundle`);
    }
    const version = header.readUInt32LE(4);
    if (!READABLE_VERSIONS.includes(version))
    {
        throw new Error(`${path} is format version ${version}; this reader knows `
            + READABLE_VERSIONS.join(' and '));
    }

    const blockSize = header.readUInt32LE(8);
    const indexOffset = Number(header.readBigUInt64LE(0x10));
    const indexLength = Number(header.readBigUInt64LE(0x18));
    const indexCodec = header.readUInt32LE(0x20);

    const stored = Buffer.alloc(indexLength);
    await handle.read(stored, 0, indexLength, indexOffset);
    const index = JSON.parse(Buffer.from(unpackBlock(indexCodec, stored)).toString());

    const byPath = new Map(index.files.map((/** @type {any} */ file)=>
        [file.path.toLowerCase(), file]));

    return {
        blockSize,
        index,

        list: ()=>index.files,
        directories: ()=>index.directories,
        /** The translation seed's entry, or null for a bundle without one. */
        translations: index.translations ?? null,

        /** The translation seed, whole, or null. @returns {Promise<Buffer | null>} */
        async readTranslations(){
            const member = index.translations;
            if (!member)
            {
                return null;
            }
            /** @type {Buffer[]} */
            const parts = [];
            for (let at = member.firstBlock; at < member.firstBlock + member.blocks; at++)
            {
                const block = index.blocks[at];
                const raw = Buffer.alloc(block.packed);
                await handle.read(raw, 0, block.packed, block.offset);
                parts.push(Buffer.from(unpackBlock(block.codec, raw)));
            }
            return Buffer.concat(parts);
        },

        /** @param {string} filePath */
        stat: filePath=>byPath.get(filePath.toLowerCase()) ?? null,

        /**
         * Reads a range of one file, touching only the blocks it covers.
         *
         * @param {string} filePath
         * @param {number} [offset]
         * @param {number} [length]
         * @returns {Promise<Buffer>}
         */
        async read(filePath, offset = 0, length = Infinity){
            const file = byPath.get(filePath.toLowerCase());
            if (!file)
            {
                throw new Error(`${filePath} is not in this bundle`);
            }

            const end = Math.min(file.size, offset + length);
            if (end <= offset)
            {
                return Buffer.alloc(0);
            }

            const first = Math.floor(offset / blockSize);
            const last = Math.floor((end - 1) / blockSize);
            /** @type {Buffer[]} */
            const parts = [];

            for (let at = first; at <= last; at++)
            {
                const block = index.blocks[file.firstBlock + at];
                const raw = Buffer.alloc(block.packed);
                await handle.read(raw, 0, block.packed, block.offset);
                const bytes = Buffer.from(unpackBlock(block.codec, raw));

                const from = at === first ? offset - first * blockSize : 0;
                const to = at === last ? end - at * blockSize : bytes.length;
                parts.push(bytes.subarray(from, to));
            }
            return Buffer.concat(parts);
        },

        close: ()=>handle.close(),
    };
}

/**
 * Reads a whole bundle back and checks every block against its checksum and
 * every file against the digest recorded when it was written, where there is
 * one: `bad` names, once, each file a damaged block or a wrong digest is in.
 *
 * @param {string} path
 * @param {(progress: any) => void} [onProgress]
 */
export async function verifyBundle(path, onProgress){
    const bundle = await openBundle(path);
    let checked = 0;
    /** @type {string[]} */
    const bad = [];

    // Every block against the checksum its index records, as a page checks
    // each block it fetches: a bundle written in place records no file
    // digests, and checking only those passed it with nothing checked.
    let blocksChecked = 0;
    /** @type {number[]} */
    const badBlocks = [];
    const handle = await open(path, 'r');
    try
    {
        for (let at = 0; at < bundle.index.blocks.length; at++)
        {
            const block = bundle.index.blocks[at];
            if (block.crc === null || block.crc === undefined)
            {
                continue;
            }
            const raw = Buffer.alloc(block.packed);
            await handle.read(raw, 0, block.packed, block.offset);
            if (crc32(raw) !== block.crc)
            {
                badBlocks.push(at);
            }
            blocksChecked++;
        }
    }
    finally
    {
        await handle.close();
    }
    for (const at of badBlocks)
    {
        for (const file of bundle.list().filter((/** @type {any} */ one)=>one.blocks > 0
            && at >= one.firstBlock && at < one.firstBlock + one.blocks))
        {
            if (!bad.includes(file.path))
            {
                bad.push(file.path);
            }
        }
    }

    for (const file of bundle.list())
    {
        if (file.sha256 === undefined)
        {
            continue;
        }
        const digest = createHash('sha256');
        for (let at = 0; at < file.size; at += bundle.blockSize)
        {
            digest.update(await bundle.read(file.path, at, bundle.blockSize));
        }
        if (digest.digest('hex') !== file.sha256 && !bad.includes(file.path))
        {
            bad.push(file.path);
        }
        checked++;
        onProgress?.({ checked, total: bundle.list().length, path: file.path });
    }
    if (bundle.translations)
    {
        const seed = await bundle.readTranslations();
        if (seed === null
            || createHash('sha256').update(seed).digest('hex') !== bundle.translations.sha256)
        {
            bad.push('<translations>');
        }
    }

    await bundle.close();
    return { checked, blocksChecked, badBlocks, bad };
}

/** @param {string} directory */
export const ensureDirectory = directory=>mkdir(directory, { recursive: true });
