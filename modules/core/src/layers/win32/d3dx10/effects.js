/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DX 10's effects and effect pools, and the preprocessor of D3DX 10 and 11: a source in memory,
 * a file or a resource, handed on with the program's macros and include to the library that does
 * the work - d3dcompiler_43 compiles and preprocesses, d3d10 makes the effect.
 *
 * Each is a job of two steps, run in the call or given to a thread pump as a data processor: the
 * bytes processed, where a compile may take long, and the object made on the device's own thread.
 */

import { publishBare } from './loaders.js';

const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const D3DERR_INVALIDCALL = 0x8876086c | 0;

/** "DXBC": an effect already compiled. */
const DXBC = 0x43425844;
const BLOB = Object.freeze({ Release: 2, GetBufferPointer: 3, GetBufferSize: 4 });

const PROCESSOR_ID = 'ID3DXDataProcessor';
const COMPILER = 'd3dcompiler_43.dll';
const MACROS = 'const D3D10_SHADER_MACRO *pDefines, ID3D10Include *pInclude, ';
const COMPILE = `${MACROS}LPCSTR pProfile, UINT HLSLFlags, UINT FXFlags, ID3D10Device *pDevice, `;
const SOURCES = Object.freeze({
    Memory: { parameters: 'LPCVOID pData, SIZE_T DataLength, LPCSTR pSrcFileName, ', taken: 3 },
    File: { parameters: 'LPCTSTR pFileName, ', taken: 1 },
    Resource: { parameters: 'HMODULE hModule, LPCTSTR pResourceName, LPCTSTR pSrcFileName, ',
        taken: 3 },
});

/** @typedef {import('./loaders.js').FileData} FileData */
/** @typedef {import('./loaders.js').Found} Found */
/** @typedef {import('./loaders.js').Source} Source */

/**
 * `routine`: where a library of the process has a function, loaded on the thread named; 0 for none.
 *
 * @typedef {import('../d3dx9/device.js').DeviceHost & {
 *     divergence?: (api: string, detail: string) => void, currentThread?: () => any,
 *     vtables?: import('./loaders.js').LoaderHost['vtables'],
 *     routine?: (library: string, name: string, thread: any) => Promise<number> }} EffectHost
 */

/**
 * What a source is processed with, in memory of the job's own: a pump's work outlives the call,
 * and with it the strings and macros a program had on its stack.
 *
 * @typedef {{ name: number, defines: number, include: number, profile: number,
 *     end: () => void }} Settings
 */

/**
 * @typedef {{ process: (data: number, size: number, thread: any) => Promise<number>,
 *     make: (out: number, thread: any) => Promise<number>,
 *     end: (thread: any) => Promise<void> }} Job
 */

/**
 * `folder`: the file beside which #includes are read, where the program gives no include.
 *
 * @typedef {{ name: string | null, folder: string | null, defines: number, include: number,
 *     profile: number }} Given
 */

/**
 * What the library's other functions share with these.
 * @typedef {{ prefix: string, version: number, method: DeviceCalls['method'],
 *     found: (source: Source) => Found | Promise<Found>, releaseFile: (file: FileData) => void,
 *     pumped: (thread: any, pump: number, source: Source,
 *         makeProcessor: (out: number) => number, hr: number, out: number) => Promise<number>,
 *     answer: (at: number, hr: number) => number,
 *     giveBlob: (out: number, bytes: Uint8Array) => number,
 *     fileInclude: (source: string) => { pointer: number, end: () => void } | null }} Library
 */
/** @typedef {ReturnType<typeof import('../d3dx9/device.js').createDeviceCalls>} DeviceCalls */

/** @param {EffectHost} host @param {Library} library */
export function createEffectFunctions(host, library){
    const { guest } = host;
    const { prefix, version, method, found, releaseFile, pumped, answer, giveBlob, fileInclude }
        = library;
    const pointer = guest.pointerSize;


    /**
     * @param {Given} given
     * @returns {Settings | null}  Null when the heap has no room.
     */
    const settingsOf = ({ name, folder, defines, include, profile })=>{
        const heap = /** @type {NonNullable<EffectHost['heap']>} */ (host.heap);
        /** @type {(string | null)[]} */
        const strings = [name, profile === 0 ? null : guest.cstr(profile, 64)];
        let macros = 0;
        for (let at = defines; at !== 0 && guest.ptr(at) !== 0; at += 2 * pointer, macros++)
        {
            const value = guest.ptr(at + pointer);
            strings.push(guest.cstr(guest.ptr(at), 1024),
                value === 0 ? null : guest.cstr(value, 1024));
        }
        // The macros' pairs of pointers and the null pair that ends them, then the strings.
        const table = (macros + 1) * 2 * pointer;
        const block = heap.allocate(strings.reduce((sum, text)=>sum + (text?.length ?? -1) + 1,
            table));
        if (block === 0)
        {
            return null;
        }
        let next = block + table;
        const placed = strings.map(text=>{
            if (text === null)
            {
                return 0;
            }
            const at = next;
            guest.writeAnsi(at, text, text.length + 1);
            next += text.length + 1;
            return at;
        });
        for (let i = 0; i < (macros + 1) * 2; i++)
        {
            guest.setPtr(block + i * pointer, placed[i + 2] ?? 0);
        }
        const files = include === 0 && folder !== null ? fileInclude(folder) : null;
        return { name: placed[0], profile: placed[1], defines: defines === 0 ? 0 : block,
            include: files?.pointer ?? include, end: ()=>{
                files?.end();
                heap.free(block);
            } };
    };

    /** @param {number[]} outs */
    const clear = outs=>outs.forEach(out=>{
        if (out !== 0)
        {
            guest.setPtr(out, 0);
        }
    });

    /**
     * A function of another library of the process, called; a library or a function that is not
     * there is E_FAIL, said, its reason the messages.
     *
     * @param {string} dll @param {string} name @param {number[]} args @param {any} thread
     * @param {number} errors
     */
    const ask = async(dll, name, args, thread, errors)=>{
        const entry = await host.routine?.(dll, name, thread) ?? 0;
        if (entry === 0 || !host.callGuest)
        {
            host.divergence?.(`${prefix} effects`, `answered E_FAIL: no ${name} in ${dll}`);
            refuse(errors, `error X0000: ${dll} has no ${name} here`);
            return E_FAIL;
        }
        return await host.callGuest({ entry, args,
            ...(thread === undefined ? {} : { thread }) }) | 0;
    };

    /** @param {number} errors @param {string} reason */
    const refuse = (errors, reason)=>{
        if (errors !== 0)
        {
            giveBlob(errors, Uint8Array.from(`${reason}\n\0`, c=>c.charCodeAt(0) & 0xff));
        }
    };

    /**
     * An effect or a pool: compiled where it is a source, kept, and made of what was kept.
     *
     * @param {Settings} settings @param {{ flags: number, effectFlags: number, device: number,
     *     isPool: boolean, pool: number, errors: number }} how  `pool`: whose child it is, or 0.
     * @returns {Job}
     */
    const effectJob = (settings, { flags, effectFlags, device, isPool, pool, errors })=>{
        const heap = /** @type {NonNullable<EffectHost['heap']>} */ (host.heap);
        /** @type {{ blob: number } | { at: number, size: number } | null} */
        let kept = null;
        const drop = async(/** @type {any} */ thread)=>{
            const before = kept;
            kept = null;
            if (before && 'blob' in before)
            {
                await method(thread, before.blob, BLOB.Release, []);
            }
            else if (before)
            {
                heap.free(before.at);
            }
        };
        return {
            process: async(data, size, thread)=>{
                await drop(thread);
                if (size >= 4 && guest.u32(data) === DXBC)
                {
                    // The loader's bytes are lent for this step alone.
                    const at = heap.allocate(size);
                    if (at === 0)
                    {
                        return E_OUTOFMEMORY;
                    }
                    guest.copy(at, data, size);
                    kept = { at, size };
                    return S_OK;
                }
                if (settings.profile === 0)
                {
                    refuse(errors, 'error X3506: unrecognized compiler target \'\'');
                    return D3DERR_INVALIDCALL;
                }
                const slot = heap.allocate(pointer);
                if (slot === 0)
                {
                    return E_OUTOFMEMORY;
                }
                try
                {
                    guest.setPtr(slot, 0);
                    const source = [data, size, settings.name, settings.defines,
                        settings.include];
                    // The compilers before version 40 are D3D10.dll's own, of one profile.
                    const own = version < 40 && guest.cstr(settings.profile, 16) === 'fx_4_0';
                    const compiled = await (own
                        ? ask('d3d10.dll', 'D3D10CompileEffectFromMemory',
                            [...source, flags, effectFlags, slot, errors], thread, errors)
                        : ask(COMPILER, 'D3DCompile', [...source, 0, settings.profile, flags,
                            effectFlags, slot, errors], thread, errors));
                    const blob = guest.ptr(slot);
                    kept = blob === 0 ? null : { blob };
                    return compiled < 0 || blob !== 0 ? compiled : E_FAIL;
                }
                finally
                {
                    heap.free(slot);
                }
            },
            make: async(out, thread)=>{
                if (!kept)
                {
                    return E_FAIL;
                }
                const [at, size] = 'blob' in kept
                    ? [await method(thread, kept.blob, BLOB.GetBufferPointer, []),
                        await method(thread, kept.blob, BLOB.GetBufferSize, [])]
                    : [kept.at, kept.size];
                return isPool
                    ? ask('d3d10.dll', 'D3D10CreateEffectPoolFromMemory',
                        [at, size, effectFlags, device, out], thread, 0)
                    : ask('d3d10.dll', 'D3D10CreateEffectFromMemory',
                        [at, size, effectFlags, device, pool, out], thread, 0);
            },
            end: async thread=>{
                settings.end();
                await drop(thread);
            },
        };
    };

    /**
     * A preprocessed source: all of it is done where the bytes are, and no device has a part.
     *
     * @param {Settings} settings @param {number} text @param {number} errors
     * @returns {Job}
     */
    const preprocessJob = (settings, text, errors)=>({
        process: (data, size, thread)=>ask(COMPILER, 'D3DPreprocess', [data, size, settings.name,
            settings.defines, settings.include, text, errors], thread, errors),
        make: async()=>S_OK,
        end: async()=>settings.end(),
    });

    /**
     * The job as an ID3DX10DataProcessor, its own to end.
     *
     * @param {Job} job @param {number} out
     */
    const publish = (job, out)=>{
        const at = publishBare(host, PROCESSOR_ID, [
            { sig: 'HRESULT Process(void *pData, SIZE_T cBytes)', name: 'Process',
                invoke: async(_self, [data, size])=>{
                    const thread = host.currentThread?.();
                    await null;
                    return data === 0 || size === 0 ? E_FAIL
                        : job.process(data, size, thread);
                } },
            { sig: 'HRESULT CreateDeviceObject(void **ppDataObject)', name: 'CreateDeviceObject',
                invoke: async(_self, [object])=>{
                    const thread = host.currentThread?.();
                    await null;
                    return job.make(object, thread);
                } },
        ], async()=>{
            const thread = host.currentThread?.();
            await null;
            await job.end(thread);
        });
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.setPtr(out, at);
        return S_OK;
    };

    /**
     * A call's job, done here or by the program's pump. What the source itself is refused for
     * leaves every out-parameter as it was; once there is a source, `cleared` are null.
     *
     * @param {Source} source @param {Given} given @param {(settings: Settings) => Job} jobOf
     * @param {{ pump: number, cleared: number[], out: number, hr: number }} to
     */
    const run = async(source, given, jobOf, { pump, cleared, out, hr })=>{
        const thread = host.currentThread?.();
        await null;
        if (pump !== 0)
        {
            return pumped(thread, pump, source, at=>{
                clear(cleared);
                const settings = settingsOf(given);
                return settings ? publish(jobOf(settings), at) : E_OUTOFMEMORY;
            }, hr, out);
        }
        const file = await found(source);
        if ('early' in file)
        {
            return file.early | 0;
        }
        clear(cleared);
        if ('hr' in file)
        {
            return answer(hr, file.hr | 0);
        }
        const at = 'at' in file ? file : placed(file.bytes);
        const settings = at ? settingsOf(given) : null;
        if (!at || !settings)
        {
            at && releaseFile(at);
            return answer(hr, E_OUTOFMEMORY);
        }
        const job = jobOf(settings);
        try
        {
            const processed = await job.process(at.at, at.size, thread);
            return answer(hr, processed < 0 ? processed : await job.make(out, thread));
        }
        finally
        {
            await job.end(thread);
            releaseFile(at);
        }
    };

    /** A resource's bytes where the compiler can read them. @param {Uint8Array} bytes */
    const placed = bytes=>{
        const at = host.heap?.allocate(Math.max(1, bytes.length)) ?? 0;
        if (at === 0)
        {
            return null;
        }
        guest.setBytes(at, bytes);
        return { at, size: bytes.length };
    };

    /**
     * The functions of one kind over the three sources, and the two that take text in both widths.
     *
     * @param {string} name @param {string} parameters  Those after the source's.
     * @param {(source: Source, name: string | null, folder: string | null, rest: number[]) =>
     *     Promise<number>} work
     * @returns {[string, { sig: string, handler: (args: number[]) => Promise<number> }][]}
     */
    const overSources = (name, parameters, work)=>/** @type {const} */ (
        [['Memory', false, ''], ['File', false, 'A'], ['File', true, 'W'],
            ['Resource', false, 'A'], ['Resource', true, 'W']]).map(([kind, wide, suffix])=>{
        const own = SOURCES[kind];
        const api = `${prefix}${name}From${kind}${suffix}`;
        return [api, { sig: `HRESULT ${api}(${own.parameters}${parameters})`,
            handler: async(/** @type {number[]} */ args)=>{
                const file = args[own.taken - 1];
                const text = file === 0 ? null : guest.text(file, wide, wide ? 260 * 2 : 260);
                return work({ kind, wide, args }, text,
                    kind === 'File' ? text : null, args.slice(own.taken));
            } }];
    });

    /** @param {string} name @param {boolean} isPool */
    const effects = (name, isPool)=>{
        /** @type {Parameters<typeof overSources>[2]} */
        const work = async(source, text, folder, given)=>{
            const [defines, include, profile, flags, effectFlags, device, ...rest] = given;
            const [pool, pump, out, errors, hr] = isPool ? [0, ...rest] : rest;
            return device === 0 || !host.callGuest || !host.heap ? E_FAIL
                : run(source, { name: text, folder, defines, include, profile },
                    settings=>effectJob(settings, { flags, effectFlags, device, isPool, pool,
                        errors }),
                    { pump, cleared: [errors], out, hr });
        };
        return overSources(name, `${COMPILE}${isPool ? '' : 'ID3D10EffectPool *pEffectPool, '}`
            + `ID3DX10ThreadPump *pPump, ${isPool ? 'ID3D10EffectPool' : 'ID3D10Effect'} `
            + '**ppMade, ID3D10Blob **ppErrors, HRESULT *pHResult', work);
    };

    /**
     * A processor for the program's own pump and loader to use.
     *
     * @param {number} out @param {number[]} cleared @param {Given} given
     * @param {(settings: Settings) => Job} jobOf
     */
    const processor = (out, cleared, given, jobOf)=>{
        if (out === 0 || !host.heap || !host.callGuest)
        {
            return E_INVALIDARG;
        }
        clear([out, ...cleared]);
        const settings = settingsOf(given);
        return settings ? publish(jobOf(settings), out) : E_OUTOFMEMORY;
    };

    /** @param {boolean} isPool */
    const effectProcessor = isPool=>{
        const api = `${prefix}CreateAsyncEffect${isPool ? 'Pool' : ''}CreateProcessor`;
        return [api, { sig: `HRESULT ${api}(LPCSTR pFileName, ${COMPILE}${isPool ? ''
            : 'ID3D10EffectPool *pPool, '}ID3D10Blob **ppErrorBuffer, `
            + 'ID3DX10DataProcessor **ppProcessor)',
        handler: (/** @type {number[]} */ args)=>{
            const [name, defines, include, profile, flags, effectFlags, device, ...rest]
                = args;
            const [pool, errors, out] = isPool ? [0, ...rest] : rest;
            return device === 0 ? E_INVALIDARG : processor(out, [errors],
                { name: name === 0 ? null : guest.cstr(name, 260), folder: null, defines,
                    include, profile },
                settings=>effectJob(settings, { flags, effectFlags, device, isPool, pool,
                    errors }));
        } }];
    };

    return Object.fromEntries([
        ...overSources('PreprocessShader', `${MACROS}ID3DX10ThreadPump *pPump, `
            + 'ID3D10Blob **ppShaderText, ID3D10Blob **ppErrorMsgs, HRESULT *pHResult',
        async(source, name, folder, [defines, include, pump, text, errors, hr])=>
            (!host.callGuest || !host.heap ? E_FAIL
                : run(source, { name, folder, defines, include, profile: 0 },
                    settings=>preprocessJob(settings, text, errors),
                    { pump, cleared: [text, errors], out: 0, hr }))),
        [`${prefix}CreateAsyncShaderPreprocessProcessor`, {
            sig: `HRESULT ${prefix}CreateAsyncShaderPreprocessProcessor(LPCSTR pFileName, `
                + `${MACROS}ID3D10Blob **ppShaderText, ID3D10Blob **ppErrorBuffer, `
                + 'ID3DX10DataProcessor **ppProcessor)',
            handler: (/** @type {number[]} */ args)=>{
                const [name, defines, include, text, errors, out] = args;
                return processor(out, [text, errors],
                    { name: name === 0 ? null : guest.cstr(name, 260), folder: null, defines,
                        include, profile: 0 },
                    settings=>preprocessJob(settings, text, errors));
            } }],
        ...prefix === 'D3DX10' ? [...effects('CreateEffect', false),
            ...effects('CreateEffectPool', true), effectProcessor(false), effectProcessor(true)]
            : [],
    ]);
}
