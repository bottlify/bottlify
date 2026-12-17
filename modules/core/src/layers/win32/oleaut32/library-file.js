/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { PeTables, rvaToFileOffset } from '../../loader/internal/pe.js';
import { DIR_RESOURCE, resourceInPrefix } from '../../loader/internal/resources.js';
import { NO_ROOM, readNamed, withBytes } from '../kernel32/vfs.js';
import { parseTypeLibrary } from './sltg.js';

/** @typedef {import('./typelib.js').TypeLibrary} Library */
/** @typedef {{ offset: number, length: number, use: (bytes: Uint8Array) => Step }} Range */
/** @typedef {{ next: Range } | { library: Library }} Step */

/**
 * LoadTypeLib and the interface catalog read the same file. Each step consumes
 * its bytes before another read can park the caller or grow the heap.
 *
 * @param {import('../kernel32/vfs.js').NamedFiles} files
 * @param {import('../kernel32/vfs.js').ProgramMemory} memory
 * @param {string} path @param {number} index
 * @returns {Library | typeof NO_ROOM | null | Promise<Library | typeof NO_ROOM>}
 */
export function readLibrary(files, memory, path, index){
    return readNamed(files, path, (node, size)=>{
        /** @param {Uint8Array} bytes @returns {Step} */
        const parse = bytes=>({ library: parseTypeLibrary(bytes) });

        /** @param {import('../../loader/internal/pe.js').PeImage} image
         * @param {Uint8Array} [head] @returns {Step} */
        const resource = (image, head)=>{
            const directory = image.directories[DIR_RESOURCE];
            if (!directory?.size)
            {
                throw new Error('the image has no resources');
            }
            const offset = rvaToFileOffset(image, directory.address);
            const limit = Math.min(directory.size, size - offset);
            /** @param {Uint8Array} bytes @returns {Step} */
            const lookup = bytes=>{
                const { found, need } = resourceInPrefix(bytes, limit, 'TYPELIB', index);
                if (need > bytes.length)
                {
                    const length = Math.min(limit, Math.max(need, bytes.length * 2));
                    return { next: { offset, length, use: lookup } };
                }
                if (!found)
                {
                    throw new Error(`the image has no TYPELIB resource ${index}`);
                }
                const start = rvaToFileOffset(image, found.rva);
                const end = start + found.size;
                if (start >= offset && end <= offset + bytes.length)
                {
                    return parse(bytes.subarray(start - offset, end - offset));
                }
                return { next: { offset: start, length: found.size, use: parse } };
            };
            return head && offset < head.length ? lookup(head.subarray(offset, offset + limit))
                : { next: { offset, length: Math.min(limit, 4096), use: lookup } };
        };

        /** @param {Uint8Array} bytes @returns {Step} */
        const identify = bytes=>{
            if (bytes[0] !== 0x4d || bytes[1] !== 0x5a)
            {
                return bytes.length === size ? parse(bytes)
                    : { next: { offset: 0, length: size, use: parse } };
            }
            const dos = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const pe = dos.getUint32(0x3c, true);
            /** @param {Uint8Array} header @param {Uint8Array} [prefix] @returns {Step} */
            const begin = (header, prefix)=>{
                const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
                const tables = new PeTables(view, pe, true);
                // Only consume the prefix inside this callback. After an
                // asynchronous read it may no longer name the same bytes.
                if (prefix)
                {
                    while (tables.length && tables.offset + tables.length <= prefix.length)
                    {
                        tables.take(prefix.subarray(tables.offset, tables.offset + tables.length));
                    }
                }
                if (!tables.length)
                {
                    return resource(tables.finish(), prefix);
                }
                return more(tables);
            };
            const length = Math.min(PeTables.prefix, size - pe);
            return pe + length <= bytes.length
                ? begin(bytes.subarray(pe, pe + length), bytes)
                : { next: { offset: pe, length, use: begin } };
        };

        /** @param {PeTables} tables @returns {Step} */
        const more = tables=>{
            /** @param {Uint8Array} bytes @returns {Step} */
            const use = bytes=>{
                tables.take(bytes);
                return tables.length
                    ? { next: { offset: tables.offset, length: tables.length, use } }
                    : resource(tables.finish());
            };
            return { next: { offset: tables.offset, length: tables.length, use } };
        };

        /**
         * @param {Step | typeof NO_ROOM} step
         * @returns {Library | typeof NO_ROOM | Promise<Library | typeof NO_ROOM>}
         */
        const advance = step=>{
            if (step === NO_ROOM || 'library' in step)
            {
                return step === NO_ROOM ? step : step.library;
            }
            const { offset, length, use } = step.next;
            if (offset < 0 || length <= 0 || offset + length > size)
            {
                throw new Error('type library outside the file');
            }
            const read = withBytes(files, memory, node, offset, length, bytes=>{
                if (bytes.length !== length)
                {
                    throw new Error('short type library read');
                }
                return use(bytes);
            });
            return read instanceof Promise ? read.then(advance) : advance(read);
        };
        return advance({ next: { offset: 0, length: Math.min(size, 1024),
            use: identify } });
    });
}
