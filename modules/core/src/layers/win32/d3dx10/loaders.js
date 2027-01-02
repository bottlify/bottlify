/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';
import { NO_ROOM } from '../kernel32/vfs.js';

/**
 * D3DX's data loaders, ID3DX10DataLoader and ID3DX11DataLoader: what an
 * asynchronous load reads its bytes through -- memory the program holds, a
 * file read when the loader is told to load, a resource of a module. The
 * interface is not COM: three methods and no IUnknown, Load, Decompress and
 * Destroy, the last ending the loader.
 *
 * The contract is Wine's d3dx10 and d3dx11 tests: a memory loader hands back
 * the program's own pointer and size; a file loader reads the file at each
 * Load, keeping what it last read when the file has gone, and decompresses
 * nothing before a load succeeded; a resource loader is refused at creation
 * for a resource the module does not have.
 */

const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
/** D3DX10_ERR_INVALID_DATA and D3DX11_ERR_INVALID_DATA, one number. */
const D3DX_ERR_INVALID_DATA = 0x88760b59 | 0;
/** RT_RCDATA: where D3DX looks for a resource it is named. */
const RT_RCDATA = 10;

/**
 * A file's bytes, or what the call answers for having none: an argument no loader can be made of
 * at once (`early`), a file that is not read as the load's result (`hr`, pHResult too).
 *
 * @typedef {{ at: number, size: number, borrowed?: true } | { bytes: Uint8Array }} FileData
 * @typedef {FileData | { early: number } | { hr: number }} Found
 *
 * Where a call's file is: the loader's creating function and its arguments.
 * @typedef {{ kind: 'Memory' | 'File' | 'Resource', wide: boolean, args: number[] }} Source
 */

/**
 * @typedef {Object} LoaderHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {{ publish: (object: any, interfaceId: string) => number,
 *     unpublish?: (object: any, interfaceId: string) => boolean }} [vtables]
 * @property {(path: string) => Promise<{ at: number, size: number } | typeof NO_ROOM | null>}
 *     [readIntoHeap]  a file read into a heap block the caller frees (`vfs.js` readIntoHeap)
 * @property {import('../common/image-work.js').ResourceReader} [resource]
 */

/** The name its one table is published under: it has no IID, being no COM interface. */
const LOADER_ID = 'ID3DXDataLoader';

/**
 * An object of a table that is not COM -- no IUnknown, its last method
 * Destroy, which ends it -- published, or 0. D3DX's data loaders and
 * processors are such objects, each kind one table.
 *
 * @param {Pick<LoaderHost, 'vtables'>} host @param {string} id  the table's name
 * @param {{ name: string, argBytes?: number, sig?: string,
 *     invoke: (self: any, args: number[]) => number | Promise<number> }[]} methods
 *     every method but Destroy, in the table's order
 * @param {() => void | Promise<void>} end  what Destroy lets go
 * @returns {number}
 */
export function publishBare(host, id, methods, end){
    /** @type {any} */
    const object = {
        interfaceFor: (/** @type {string} */ asked)=>(asked === id ? record : null),
    };
    const record = Object.freeze({ object, id, methods: [...methods,
        { sig: 'HRESULT Destroy()',
            name: 'Destroy', invoke: ()=>{
                const ended = end();
                host.vtables?.unpublish?.(object, id);
                return ended ? ended.then(()=>S_OK) : S_OK;
            } }] });
    return host.vtables?.publish(object, id) ?? 0;
}

/**
 * @param {LoaderHost} host
 * @param {{ prefix: string, fileNotFound: number,
 *     string: (address: number, wide: boolean, max: number) => string }} how
 *     the library's prefix, its Direct3D's ERROR_FILE_NOT_FOUND, and a string reader
 */
export function createDataLoaders(host, how){
    const { prefix, fileNotFound, string } = how;
    const { guest } = host;

    /**
     * A loader published, its three methods over `state`: `load` makes its
     * bytes available, `data` says where they are, `end` lets them go.
     *
     * @param {{ load: () => number | Promise<number>, data: () => { at: number, size: number }
     *     | null, end?: () => void }} state
     * @param {number} out
     */
    const publishLoader = (state, out)=>{
        /**
         * @param {any} _self
         * @param {number[]} args
         */
        const decompress = (_self, [dataAt, sizeAt])=>{
            const data = state.data();
            if (!data)
            {
                return E_FAIL;
            }
            if (dataAt !== 0)
            {
                guest.setPtr(dataAt, data.at);
            }
            // SIZE_T: pointer-sized, unsigned.
            if (sizeAt !== 0)
            {
                guest.setPtr(sizeAt, data.size);
            }
            return S_OK;
        };
        const pointer = publishBare(host, LOADER_ID, [
            { sig: 'HRESULT Load()', name: 'Load', invoke: ()=>state.load() },
            { sig: 'HRESULT Decompress(void **ppData, SIZE_T *pcBytes)', name: 'Decompress',
                invoke: decompress },
        ], ()=>state.end?.());
        if (!pointer)
        {
            state.end?.();
            return E_FAIL;
        }
        guest.setPtr(out, pointer);
        return S_OK;
    };

    /**
     * Bytes copied into the process's heap, for a loader to hand out; 0 when
     * there is no room.
     *
     * @param {Uint8Array | import('../common/image-work.js').ResourceRange} bytes
     * @param {number} size
     */
    const held = (bytes, size)=>{
        const at = host.heap?.allocate(Math.max(1, size)) ?? 0;
        if (!at)
        {
            return 0;
        }
        try
        {
            if ('address' in bytes)
            {
                guest.copy(at, bytes.address, size);
            }
            else
            {
                guest.setBytes(at, bytes);
            }
            return at;
        }
        catch (e){
            host.heap?.free(at);
            throw e;
        }
    };

    /**
     * The file loader: the file read at each Load, the last bytes read kept
     * when a later Load does not find it.
     *
     * @param {boolean} wide
     */
    const fileLoader = wide=>({
        sig: 'HRESULT D3DX10CreateAsyncFileLoader(LPCTSTR pFileName, '
            + 'ID3DX10DataLoader **ppDataLoader)',
        handler: (/** @type {number[]} */ [nameAt, out])=>{
            if (nameAt === 0 || out === 0)
            {
                return E_FAIL;
            }
            const path = string(wholeAddress(nameAt), wide, 260);
            /** @type {{ at: number, size: number } | null} */
            let data = null;
            const drop = ()=>{
                if (data)
                {
                    host.heap?.free(data.at);
                    data = null;
                }
            };
            return publishLoader({
                load: async()=>{
                    const block = await host.readIntoHeap?.(path) ?? null;
                    if (!block)
                    {
                        return fileNotFound;
                    }
                    if (block === NO_ROOM)
                    {
                        return E_FAIL;
                    }
                    drop();
                    data = block;
                    return S_OK;
                },
                data: ()=>data,
                end: drop,
            }, wholeAddress(out));
        },
    });

    /**
     * The resource loader: refused at creation for a resource the module does
     * not have (RT_RCDATA, by name or number), its bytes held from then on.
     *
     * @param {boolean} wide
     */
    const resourceLoader = wide=>({
        sig: 'HRESULT D3DX10CreateAsyncResourceLoader(HMODULE hSrcModule, LPCTSTR pSrcResource, '
            + 'ID3DX10DataLoader **ppDataLoader)',
        handler: async(/** @type {number[]} */ [module, nameAt, out])=>{
            if (out === 0)
            {
                return E_FAIL;
            }
            // MAKEINTRESOURCE: a number below 0x10000 in the pointer's place.
            const named = wholeAddress(nameAt);
            const name = named === 0 ? null : named < 0x10000 ? named : string(named, wide, 256);
            const found = name === null ? null
                : host.resource?.(wholeAddress(module), name, RT_RCDATA) ?? null;
            const bytes = found && 'address' in found ? found : await found;
            if (!bytes)
            {
                return D3DX_ERR_INVALID_DATA;
            }
            const size = 'address' in bytes ? bytes.size : bytes.length;
            const at = held(bytes, size);
            if (!at)
            {
                return E_FAIL;
            }
            return publishLoader({ load: ()=>S_OK, data: ()=>({ at, size }),
                end: ()=>host.heap?.free(at) }, wholeAddress(out));
        },
    });

    return {
        /** The program's own bytes, handed back as they are; Load does nothing. */
        [`${prefix}CreateAsyncMemoryLoader`]: {
            sig: 'HRESULT CreateAsyncMemoryLoader(LPCVOID pData, SIZE_T cbData, '
                + 'ID3DX11DataLoader **ppDataLoader)',
            handler: (/** @type {number[]} */ [data, size, out])=>{
                if (data === 0 || out === 0)
                {
                    return E_FAIL;
                }
                return publishLoader({ load: ()=>S_OK,
                    data: ()=>({ at: wholeAddress(data), size: size >>> 0 }) }, wholeAddress(out));
            },
        },
        [`${prefix}CreateAsyncFileLoaderA`]: fileLoader(false),
        [`${prefix}CreateAsyncFileLoaderW`]: fileLoader(true),
        [`${prefix}CreateAsyncResourceLoaderA`]: resourceLoader(false),
        [`${prefix}CreateAsyncResourceLoaderW`]: resourceLoader(true),
    };
}
