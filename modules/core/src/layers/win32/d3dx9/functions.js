/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * d3dx9 - the maths half of the Direct3D helper library.
 *
 * These are the functions a program links from d3dx9 that touch no device:
 * matrix and vector arithmetic over the caller's own memory. They matter here
 * for a reason that has nothing to do with drawing: d3dx9 exports every one of
 * them by an *undecorated* name, though each is `__stdcall`. An import bound to
 * a stub that pops nothing then leaves the caller's stack short by the width of
 * the arguments -- and a program that calls one during start-up walks off into
 * data a few frames later and faults on the first byte it tries to run. So the
 * whole of this file's contract is the byte counts; the maths is here because
 * once the count is right the maths is a few lines and a program that transposes
 * a matrix expects the transpose.
 *
 * The ones that build something on a device go through the program's own
 * device's methods: a texture from an image file (`texture.js`), an effect
 * (`effect.js`), a mesh (`mesh-object.js`, `shapes.js`). Those not built yet --
 * the teapot, text, simplification, a UV atlas, a normal map -- answer
 * E_NOTIMPL with the argument width still declared, their out-pointers null,
 * and say so where divergences are told.
 *
 * Matrices are row-major, sixteen floats, `m[row * 4 + col]` -- the layout
 * D3DXMATRIX has in memory and the one every function here reads and writes.
 * The arithmetic is code in the guest's own d3dx9 (`inguest.js`,
 * `inguest-matrix.js`, `inguest-vector.js`, `inguest-quaternion.js`),
 * compiled from its JavaScript: a program that multiplies its matrices every
 * frame pays for the x87's instructions, not a crossing into the host. Every
 * function each of those modules compiles is an export, and the table is the
 * same for every version of the library from d3dx9_24 to d3dx9_43, whose
 * mathematics does not differ.
 */

import { latin1, latinPart, sourceAt } from './source.js';
import { createFonts } from './font.js';
import { createSprites } from './sprite.js';
import { createLines } from './line.js';
import { createRenderToSurface } from './render-to-surface.js';
import { createRenderToEnvMap } from './render-to-env-map.js';
import { createEffects } from './effect.js';
import { createTextureLoader } from './texture.js';
import { createFilterTexture } from './filter-texture.js';
import { createTextureTools } from './texture-tools.js';
import { createTextureSaver } from './save-texture.js';
import { guestEntry } from '../msvcrt/guest-code.js';
import { createComObject } from '../ole32/objects.js';
import { createConstantTableObjects } from './constants.js';
import { createFragmentLinkers } from './fragment-linker.js';
import { createTextureFills } from './fill-texture.js';
import { createTextureShaders } from './texture-shader.js';
import { createShaderSemantics } from './semantics.js';
import { createSphericalHarmonics } from './sh.js';
import { createMatrixStacks } from './matrix-stack.js';
import { createMeshFunctions } from './mesh.js';
import { createMeshObjects } from './mesh-object.js';
import { createMeshRays } from './mesh-ray.js';
import { createShapes } from './shapes.js';
import { createDeclarationFunctions } from './fvf.js';
import { preprocess, preprocessTracked } from './preprocess.js';
import { assembleShader, disassembleShader } from './shader-asm.js';
import { MOST_TOKENS, functionLength } from '../common/shader-tokens.js';
import * as inGuest from './inguest.js';
import * as matrix from './inguest-matrix.js';
import * as vector from './inguest-vector.js';
import * as quaternion from './inguest-quaternion.js';
import { COMPILED } from './inguest.calls.js';
import { COMPILED as MATRIX } from './inguest-matrix.calls.js';
import { COMPILED as VECTOR } from './inguest-vector.calls.js';
import { COMPILED as QUATERNION } from './inguest-quaternion.calls.js';
import { wholeAddress } from '../common/pointers.js';
import { createCompile } from './compile-cache.js';
import { partsOf } from '../../../system/signature.js';
import { NO_ROOM } from '../kernel32/vfs.js';

const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;
const E_FAIL = 0x80004005;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DXERR_INVALIDDATA = 0x88760b59;
const IID_ID3DXBUFFER = '{8BA5FB08-5195-40E2-AC58-0D989C3A0102}';

/**
 * The facilities this surface does not build, and which arguments of each are
 * out-pointers it leaves null: a caller that does not check the answer finds
 * no object rather than whatever its variable held.
 *
 * @type {[sig: string, outs: number[]][]}
 */
const NOT_BUILT = [
    ['HRESULT D3DXComputeNormalMap(LPDIRECT3DTEXTURE9 pTexture, LPDIRECT3DTEXTURE9 pSrcTexture, '
        + 'const PALETTEENTRY *pSrcPalette, DWORD Flags, DWORD Channel, FLOAT Amplitude)', []],
    ['HRESULT D3DXCreateTeapot(LPDIRECT3DDEVICE9 pDevice, LPD3DXMESH *ppMesh, '
        + 'LPD3DXBUFFER *ppAdjacency)', [1, 2]],
    ['HRESULT D3DXCreateTextA(LPDIRECT3DDEVICE9 pDevice, HDC hDC, LPCSTR pText, FLOAT Deviation, '
        + 'FLOAT Extrusion, LPD3DXMESH *ppMesh, LPD3DXBUFFER *ppAdjacency, '
        + 'LPGLYPHMETRICSFLOAT pGlyphMetrics)', [5, 6]],
    ['HRESULT D3DXSimplifyMesh(LPD3DXMESH pMesh, const DWORD *pAdjacency, '
        + 'const D3DXATTRIBUTEWEIGHTS *pVertexAttributeWeights, const FLOAT *pVertexWeights, '
        + 'DWORD MinValue, DWORD Options, LPD3DXMESH *ppMesh)', [6]],
    ['HRESULT D3DXUVAtlasPartition(LPD3DXMESH pMesh, UINT uMaxChartNumber, FLOAT fMaxStretch, '
        + 'DWORD dwTextureIndex, const DWORD *pdwAdjacency, const DWORD *pdwFalseEdgeAdjacency, '
        + 'const FLOAT *pfIMTArray, LPD3DXUVATLASCB pStatusCallback, FLOAT fCallbackFrequency, '
        + 'LPVOID pUserContext, DWORD dwOptions, LPD3DXMESH *ppMeshOut, '
        + 'LPD3DXBUFFER *ppFacePartitioning, LPD3DXBUFFER *ppVertexRemapArray, '
        + 'LPD3DXBUFFER *ppPartitionResultAdjacency, FLOAT *pfMaxStretchOut, '
        + 'UINT *puNumChartsOut)', [11, 12, 13, 14]],
];

/** D3D_SDK_VERSION of the DirectX 9 headers every d3dx9 version was built against. */
const D3D_SDK_VERSION = 32;

/**
 * The first version whose objects are laid out as this one's: ID3DXEffect gained a method at 26
 * and another at 27. Versions of one layout share a table, and with it their objects.
 *
 * @param {number} version  24 to 43.
 */
export const d3dxObjectsSince = version=>(version < 26 ? 24 : Math.min(version, 27));

/**
 * What differs between the d3dx9 versions' tables: the version a library
 * answers to. A program built against one SDK asks the library it imports
 * whether it is that SDK's (D3DXCheckVersion) and gives up when not; d3dx9_N's
 * D3DX_SDK_VERSION is N.
 *
 * @param {number} version  24 to 43.
 */
export function d3dxVersionFunctions(version){
    let muted = 0;
    return {
        D3DXCheckVersion: {
            sig: 'BOOL D3DXCheckVersion(UINT D3DSdkVersion, UINT D3DXSdkVersion)',
            /** @param {number[]} args */
            handler: ([d3d, d3dx])=>((d3d >>> 0) === D3D_SDK_VERSION && (d3dx >>> 0) === version
                ? 1 : 0),
        },
        /**
         * The setting before this call. A retail
         * library prints no debug output either way.
         */
        D3DXDebugMute: {
            sig: 'BOOL D3DXDebugMute(BOOL Mute)',
            /** @param {number[]} args */
            handler: ([mute])=>{
                const before = muted;
                muted = mute === 0 ? 0 : 1;
                return before;
            },
        },
    };
}

/**
 * Each module of guest code and what the build made of it: every function
 * compiled is exported under its own name.
 *
 * @type {[Record<string, any>, Record<string, import('../msvcrt/guest-code.js').GuestFunction>][]}
 */
const IN_GUEST = [[inGuest, COMPILED], [matrix, MATRIX], [vector, VECTOR],
    [quaternion, QUATERNION]];

/**
 * @typedef {Object} D3dxHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ publish: (object: any, interfaceId: string) => number }} [vtables]
 *           Where a COM object gets the interface pointer a program holds.
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any,
 *     allocateCode?: (bytes: number) => number }} [heap]
 *           Where code goes too: the slots of a COM method that answers a FLOAT.
 * @property {(call: { entry: number, args: number[], thread?: any })
 *     => Promise<number>} [callGuest]
 *           A call into the guest -- a device's own method, from a constant table's setter.
 * @property {(steps: Generator<{ entry: number, args?: number[], thread?: any }, any, number>)
 *     => any} [drive]
 *           Steps that call the guest, run by the bridge in the slice the call came in
 *           (`bridge.drive`); what a handler returns in place of a promise.
 * @property {import('../msvcrt/float.js').FloatHost} [fpu]
 *           Where a method answering a FLOAT leaves it.
 * @property {(name: string, args: number[]) => number} [gdi]
 *           A function of gdi32's, called: a font's device context and text metrics.
 * @property {() => any} [currentThread]
 *           Whose call is in flight: a call into the guest made after an await names it.
 * @property {(name: string) => { run: (job: (thread: any) => Promise<void>) => void }}
 *     [serviceThread]
 *           A thread of the program's that runs what it is handed: D3DX 10 and 11's
 *           thread pump's stages.
 * @property {(font: any) => any} [fontMetrics]
 *           What the font engine GDI draws with measures for a font, or null.
 * @property {<T, A>(code: number, font: any,
 *     read: (glyph: import('../gdi32/drawing.js').GlyphRead, arg: A) => T, arg?: A)
 *     => T | null} [glyph]
 *           One character's coverage from that engine, read in place inside `read`, or null.
 * @property {(record: { api: string, profile: string, entry: string,
 *     defines: [string, string][], flags: number, source: string,
 *     included: Record<string, string>, messages: string, tokens: Uint32Array | null })
 *     => void} [shaderCompiled]
 *           Told of each compile, for a tool that compares the source with what came out.
 * @property {(path: string, use: (bytes: Uint8Array) => number | Promise<number>) =>
 *     Promise<number | typeof NO_ROOM | null>} [withHeldFile]
 *           `use` on a file read into the program's heap and held until `use` is done
 *           (`vfs.js` withHeldFile): a texture's or an effect's.
 * @property {<T>(path: string, use: (bytes: Uint8Array) => T) =>
 *     T | typeof NO_ROOM | null | Promise<T | typeof NO_ROOM | null>} [withFile]
 *           `use` on a file read into the process (`vfs.js` withFile): a shader's source.
 * @property {import('../../cache/module.js').CacheSpace} compiles
 *           Where shader compiles done are kept: the run's cache, for every process of
 *           the run.
 * @property {import('../../cache/module.js').CacheSpace} images
 *           Where the texture loaders keep the images they decoded: the run's cache,
 *           for every process of the run.
 * @property {(path: string, bytes: Uint8Array) => Promise<boolean> | boolean} [writeFile]
 *           A file written whole, for D3DXSaveTextureToFile: false when it could not be.
 * @property {import('../common/image-work.js').ResourceReader} [resource]
 *           A module's resource, for D3DXCreateEffectFromResource and its kin.
 */

/**
 * @param {D3dxHost} host
 * @param {{ version?: number }} [options]  The d3dx9 version the table is for (24 to 43):
 *     the layout of ID3DXEffect changed at 26 and 27. The latest when absent.
 */
export function createD3dxFunctions(host, options = {}){
    const { guest } = host;
    const textures = createTextureLoader(host);
    const sprites = createSprites(host);
    const fonts = createFonts(host, sprites);
    const polylines = createLines(host);
    const textureTools = createTextureTools(host);
    const filterTexture = createFilterTexture(host, textures.loadSurface);
    const renderTargets = createRenderToSurface(host, textures);
    const environments = createRenderToEnvMap(host, { loadSurface: textures.loadSurface,
        checkCube: textureTools.D3DXCheckCubeTextureRequirements.handler,
        filterTexture: filterTexture.handler });
    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const buffer = {
        id: IID_ID3DXBUFFER,
        methods: [
            { sig: 'LPVOID GetBufferPointer()',
                name: 'GetBufferPointer', invoke: object=>object.state.data },
            { sig: 'DWORD GetBufferSize()', name: 'GetBufferSize',
                invoke: object=>object.state.size },
        ],
    };

    /**
     * A string D3DX reads byte for byte, a character each.
     *
     * @param {number} at @returns {string}
     */
    const latinAt = at=>guest.foldBytes(at, guest.stringByteLength(at, false, 4096),
        latinPart, '');
    /** A pointer's bytes in the calling process. */
    const POINTER = guest.pointerSize;
    /** Text as the bytes D3DX hands back: one a character, then a NUL. @param {string} text */
    const encode = text=>Uint8Array.from([...text, '\0'], c=>c.charCodeAt(0) & 0xff);

    /**
     * Publish guest storage, taking ownership even when publication fails.
     * @param {number} out @param {number} data @param {number} size
     */
    const publishBuffer = (out, data, size)=>{
        const heap = /** @type {NonNullable<D3dxHost['heap']>} */ (host.heap);
        const vtables = /** @type {NonNullable<D3dxHost['vtables']>} */ (host.vtables);
        const object = createComObject(IID_ID3DXBUFFER, { interfaces: [buffer],
            state: { data, size }, destroy: ()=>heap.free(data) });
        try
        {
            const pointer = vtables.publish(object, IID_ID3DXBUFFER);
            if (pointer === 0)
            {
                object.release();
                return E_OUTOFMEMORY;
            }
            guest.setPtr(out, pointer);
            return 0;
        }
        catch (e){
            object.release();
            throw e;
        }
    };

    /**
     * An ID3DXBuffer holding these bytes, its pointer written to `out`.
     *
     * @param {number} out @param {Uint8Array | number} bytes  Initial contents or a zeroed size.
     * @returns {number}  An HRESULT.
     */
    const giveBuffer = (out, bytes)=>{
        const heap = /** @type {NonNullable<D3dxHost['heap']>} */ (host.heap);
        const size = typeof bytes === 'number' ? bytes : bytes.length;
        const data = heap.allocate(Math.max(size, 1));
        if (data === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            if (typeof bytes === 'number')
            {
                guest.fill(data, 0, size);
            }
            else
            {
                guest.setBytes(data, bytes);
            }
        }
        catch (e){
            heap.free(data);
            throw e;
        }
        return publishBuffer(out, data, size);
    };

    /**
     * A font as D3DXCreateFont's arguments describe it.
     *
     * @param {number[]} args @param {boolean} isWide
     */
    const createFont = (args, isWide)=>{
        const [device, height, width, weight, mips, italic, charSet, precision, quality, pitch,
            face, out] = args;
        return fonts.create(device, ()=>({ height: height | 0, width: width >>> 0,
            weight: weight >>> 0, mipLevels: mips >>> 0, italic: italic ? 1 : 0,
            charSet: charSet & 0xff, outputPrecision: precision & 0xff, quality: quality & 0xff,
            pitchAndFamily: pitch & 0xff, faceName: faceNameAt(face, isWide) }), out);
    };

    /**
     * A font as a D3DXFONT_DESC describes it.
     *
     * @param {number[]} args @param {boolean} isWide
     */
    const createFontIndirect = ([device, described, out], isWide)=>{
        const desc = wholeAddress(described);
        if (desc === 0)
        {
            return D3DERR_INVALIDCALL;
        }
        return createFont([device, guest.i32(desc), guest.u32(desc + 4), guest.u32(desc + 8),
            guest.u32(desc + 12), guest.u32(desc + 16), guest.u8(desc + 20), guest.u8(desc + 21),
            guest.u8(desc + 22), guest.u8(desc + 23), desc + 24, out], isWide);
    };

    /** A face name, at most 31 characters. @param {number} at @param {boolean} isWide */
    const faceNameAt = (at, isWide)=>{
        if ((at >>> 0) === 0)
        {
            return '';
        }
        if (!isWide)
        {
            return latinAt(at).slice(0, 31);
        }
        return guest.wstr(at, 32 * 2).slice(0, 31);
    };

    /**
     * A D3DXMACRO array: name and definition pointers, until a null name.
     *
     * @param {number} at
     * @returns {[string, string][]}
     */
    const macrosAt = at=>{
        /** @type {[string, string][]} */
        const macros = [];
        for (let entry = wholeAddress(at); entry !== 0 && guest.ptr(entry) !== 0
            && macros.length < 1024;
            entry += 2 * POINTER)
        {
            const value = guest.ptr(entry + POINTER);
            macros.push([latinAt(guest.ptr(entry)), value === 0 ? '' : latinAt(value)]);
        }
        return macros;
    };

    /**
     * The program's ID3DXInclude as the preprocessor's include: Open (its
     * first slot -- the interface has no IUnknown) asked for the file, the
     * text read from what it hands back, and Close (the second) told.
     *
     * @param {number} include
     */
    const includer = include=>{
        // The thread whose call this answers, taken now: the calls into the
        // guest below come after an await, when another may be running.
        const thread = host.currentThread?.();
        return (/** @type {string} */ name, /** @type {boolean} */ system)=>
            open(include, thread, name, system);
    };

    /**
     * @param {number} include @param {any} thread @param {string} name @param {boolean} system
     * @returns {Promise<string | null>}
     */
    const open = async(include, thread, name, system)=>{
        const { heap, callGuest } = host;
        if (!heap || !callGuest)
        {
            return null;
        }
        // The name, then the data pointer and the byte count Open answers.
        const scratch = heap.allocate(name.length + 1 + 16);
        if (scratch === 0)
        {
            return null;
        }
        try
        {
            guest.setBytes(scratch, encode(name));
            const dataOut = scratch + name.length + 1;
            const bytesOut = dataOut + 8;
            guest.setPtr(dataOut, 0);
            guest.set32(bytesOut, 0);
            const answer = await callGuest({ entry: guest.method(include, 0), args: [include,
                system ? 1 : 0,
                scratch, 0, dataOut, bytesOut], thread });
            const data = guest.ptr(dataOut);
            if ((answer | 0) < 0 || data === 0)
            {
                return null;
            }
            const text = guest.foldBytes(data, guest.u32(bytesOut), latinPart, '');
            await callGuest({ entry: guest.method(include, 1), args: [include, data], thread });
            return text;
        }
        finally
        {
            heap.free(scratch);
        }
    };

    const meshes = createMeshObjects(host, { giveBuffer });
    const constantTables = createConstantTableObjects(host);
    const textureShaders = createTextureShaders(host, constantTables, publishBuffer);
    const compile = createCompile(host.compiles);
    const effects = createEffects(host, { giveBuffer, macrosAt, compile,
        includer: include=>includer(include),
        publishConstantTable: (block, version, out)=>constantTables.publish(block, version, out) },
    { version: options.version });

    /** @typedef {NonNullable<import('./preprocess.js').PreprocessOptions['include']>} Include */

    /**
     * A file's text, read into the process and decoded there as D3DX reads a
     * source it compiles: null where there is none, NO_ROOM where the heap
     * has none for it.
     *
     * @param {string} api @param {string} path
     * @returns {Promise<string | null | typeof NO_ROOM>}
     */
    const fileText = async(api, path)=>{
        if (!host.withFile)
        {
            host.divergence?.(api, `no file reader is given to this layer: ${path}`);
            return null;
        }
        return await host.withFile(path, latin1);
    };

    /**
     * D3DX's own includer for a source read from a file with no ID3DXInclude:
     * each file named relative to the directory of the one that includes it,
     * the first one's for the source itself.
     *
     * @param {string} api @param {string} path
     * @returns {Include}
     */
    const besides = (api, path)=>{
        /** @param {string} file */
        const folder = file=>file.slice(0, Math.max(file.lastIndexOf('\\'),
            file.lastIndexOf('/')) + 1);
        /** Where each file opened was found, by the name it was included by. */
        const found = new Map();
        return async(name, system, parent)=>{
            const target = /^([A-Za-z]:)?[\\/]/.test(name) ? name
                : folder(found.get(parent) ?? path) + name;
            const text = await fileText(api, target);
            if (typeof text === 'string')
            {
                found.set(name, target);
            }
            // An include the heap had no room for is one that would not open.
            return text === NO_ROOM ? null : text;
        };
    };

    /**
     * A shader's source as a function names it: its text, once read, and what
     * opens its #includes -- the program's ID3DXInclude when it gives one,
     * and for a file with none, the files beside it, as the documentation
     * says D3DX honours them there and nowhere else.
     *
     * @typedef {{ text: string | null | typeof NO_ROOM
     *     | Promise<string | null | typeof NO_ROOM>, include: Include | undefined }} ShaderSource
     */
    const shaderSources = {
        /** @param {number} data @param {number} size @param {number} include */
        memory: (data, size, include)=>/** @type {ShaderSource} */ ({
            text: sourceAt(guest, data, size >>> 0),
            include: (include >>> 0) === 0 ? undefined : includer(include >>> 0) }),
        /**
         * @param {string} api @param {number} file @param {boolean} wide @param {number} include
         * @returns {ShaderSource}
         */
        file: (api, file, wide, include)=>{
            const path = wide ? guest.wstr(file, 1024 * 2) : latinAt(file);
            return { text: fileText(api, path),
                include: (include >>> 0) === 0 ? besides(api, path) : includer(include >>> 0) };
        },
        /**
         * RT_RCDATA, where D3DX looks a shader up.
         *
         * @param {string} api @param {number} module @param {number} name @param {boolean} wide
         * @param {number} include
         * @returns {ShaderSource}
         */
        resource: (api, module, name, wide, include)=>{
            const key = (name >>> 0) < 0x10000 ? name >>> 0
                : wide ? guest.wstr(name, 1024 * 2) : latinAt(name);
            const read = async()=>{
                if (!host.resource)
                {
                    host.divergence?.(api, `no resource reader is given to this layer: ${key}`);
                    return null;
                }
                const found = host.resource(wholeAddress(module), key, 10);
                if (found && 'address' in found)
                {
                    return guest.foldBytes(found.address, found.size, latinPart, '');
                }
                const bytes = await found;
                return bytes ? latin1(bytes) : null;
            };
            return { text: read(),
                include: (include >>> 0) === 0 ? undefined : includer(include >>> 0) };
        },
    };

    /**
     * A shader function in the three forms D3DX has it: the source in memory
     * (pSrcData and SrcDataSize first), FromFile (a path) and FromResource (a
     * module and a name), A and W. After the source each takes the arguments
     * the in-memory form takes after its size.
     *
     * @param {string} name  The in-memory form's.
     * @param {string} params  What each takes after its source.
     * @param {(api: string, rest: number[], source: (include: number) => ShaderSource,
     *     given: boolean) => number | Promise<number>} run
     *     `given` false where the call names no source at all.
     * @returns {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any
     *     }>}
     */
    const shaderForms = (name, params, run)=>Object.fromEntries([
        [name, { sig: `HRESULT ${name}(LPCSTR pSrcData, UINT SrcDataLen, ${params})`,
            handler: (/** @type {number[]} */ [data, size, ...rest])=>run(name, rest, include=>shaderSources.memory(data, size, include),
                (data >>> 0) !== 0) }],
        ...['A', 'W'].flatMap(suffix=>{
            const wide = suffix === 'W';
            const fromFile = `${name}FromFile${suffix}`;
            const fromResource = `${name}FromResource${suffix}`;
            return [
                [fromFile, { sig: `HRESULT ${fromFile}(LPCTSTR pSrcFile, ${params})`,
                    handler: (/** @type {number[]} */ [file, ...rest])=>run(fromFile, rest, include=>shaderSources.file(fromFile, file,
                        wide, include), (file >>> 0) !== 0) }],
                [fromResource, {
                    sig: `HRESULT ${fromResource}(HMODULE hSrcModule, LPCTSTR pSrcResource, `
                        + `${params})`,
                    handler: (/** @type {number[]} */ [module, resource, ...rest])=>run(fromResource, rest, include=>shaderSources.resource(
                        fromResource, module, resource, wide, include), true) }],
            ];
        }),
    ]);

    /** Clears each out-pointer that is not null. @param {number[]} outs */
    const clearOuts = outs=>{
        for (const out of outs)
        {
            if ((out >>> 0) !== 0)
            {
                guest.setPtr(out, 0);
            }
        }
    };

    /**
     * D3DXPreprocessShader's work: the source run through the preprocessor
     * (`preprocess.js`), with the program's macros and includes, handed back
     * as a buffer of text ended by a NUL; a directive that fails answers E_FAIL
     * with its message in the error buffer.
     *
     * @param {ShaderSource} source @param {[string, string][]} macros
     * @param {number} textOut @param {number} errorsOut
     * @returns {Promise<number>}
     */
    const preprocessWork = async(source, macros, textOut, errorsOut)=>{
        const text = await source.text;
        if (text === null || text === NO_ROOM)
        {
            return text === NO_ROOM ? E_OUTOFMEMORY : D3DXERR_INVALIDDATA;
        }
        const result = await preprocess(text, { defines: macros, include: source.include });
        if ('error' in result)
        {
            if ((errorsOut >>> 0) !== 0)
            {
                giveBuffer(errorsOut, encode(`${result.error}\n`));
            }
            return E_FAIL;
        }
        return (textOut >>> 0) === 0 ? 0 : giveBuffer(textOut, encode(result.text));
    };

    /**
     * D3DXCompileShader's work: the HLSL compiler (`hlsl-compile.js`) from the
     * source through the preprocessor to the bytecode of the entry point for
     * the profile, and its constant table. What was found wrong -- and any
     * warning, for a compile that went through -- is text in the error
     * buffer, `file(line,col): error Xnnnn: ...` as fxc prints it; a compile
     * with errors answers E_FAIL and leaves the shader and the table null.
     *
     * @param {string} api @param {ShaderSource} source @param {[string, string][]} macros
     * @param {{ entry: string, profile: string, flags: number }} target
     * @param {number} shaderOut @param {number} errorsOut @param {number} tableOut
     * @returns {Promise<number>}
     */
    const compileWork = async(api, source, macros, target, shaderOut, errorsOut, tableOut)=>{
        const text = await source.text;
        if (text === null || text === NO_ROOM)
        {
            return text === NO_ROOM ? E_OUTOFMEMORY : D3DXERR_INVALIDDATA;
        }
        const { entry: entryName, profile, flags } = target;
        const result = await compile(text, { entry: entryName, profile, flags, defines: macros,
            include: source.include });
        host.shaderCompiled?.({ api, profile, entry: entryName, defines: macros, flags,
            source: text, included: Object.fromEntries(result.included.flatMap(file=>
                (file.text === null ? [] : [[file.name, file.text]]))),
            messages: result.messages, tokens: result.tokens });
        if ((errorsOut >>> 0) !== 0 && result.messages !== '')
        {
            giveBuffer(errorsOut, encode(result.messages));
        }
        if (!result.ok || !result.tokens)
        {
            // The line it points at, so a report says what the program
            // wrote and not only where.
            const lines = result.messages.split('\n');
            const first = lines.find(line=>/ error /.test(line)) ?? lines[0];
            const at = /^memory\((\d+),/.exec(first);
            const line = at ? text.split('\n')[Number(at[1]) - 1]?.trim() : undefined;
            host.divergence?.(api, `refused: ${first}${line ? ` -- ${line}` : ''}`);
            return E_FAIL;
        }
        const bytes = new Uint8Array(result.tokens.buffer, result.tokens.byteOffset,
            result.tokens.byteLength);
        const answer = giveBuffer(shaderOut, bytes);
        if (answer !== 0 || (tableOut >>> 0) === 0 || !result.constantTable)
        {
            return answer;
        }
        return constantTables.publish(result.constantTable, result.tokens[0], tableOut);
    };

    /**
     * D3DXAssembleShader's work: shader assembly (`shader-asm.js`) to
     * bytecode, after the preprocessor has had the program's macros and
     * includes. A line that does not assemble is `file(line): error: text` in
     * the error buffer, the line being the one of the file it came from; any
     * such line answers E_FAIL with no shader.
     *
     * @param {string} api @param {ShaderSource} source @param {[string, string][]} macros
     * @param {number} shaderOut @param {number} errorsOut
     * @returns {Promise<number>}
     */
    const assembleWork = async(api, source, macros, shaderOut, errorsOut)=>{
        const text = await source.text;
        if (text === null || text === NO_ROOM)
        {
            return text === NO_ROOM ? E_OUTOFMEMORY : D3DXERR_INVALIDDATA;
        }
        const expanded = await preprocessTracked(text, { defines: macros,
            include: source.include });
        /** @type {string[]} */
        const messages = [];
        let tokens = null;
        if ('error' in expanded)
        {
            messages.push(`${expanded.error}\n`);
        }
        else
        {
            const result = assembleShader(expanded.text);
            tokens = result.tokens;
            for (const { line, message } of result.errors)
            {
                const origin = expanded.origins[line - 1];
                messages.push(`${origin?.file ?? 'memory'}(${origin?.line ?? line}`
                    + `): error: ${message}\n`);
            }
        }
        if (messages.length > 0 && (errorsOut >>> 0) !== 0)
        {
            giveBuffer(errorsOut, encode(messages.join('')));
        }
        if (messages.length > 0 || !tokens)
        {
            host.divergence?.(api, `refused: ${messages[0]?.trim()}`);
            return E_FAIL;
        }
        return giveBuffer(shaderOut, new Uint8Array(tokens.buffer, tokens.byteOffset,
            tokens.byteLength));
    };

    /** @typedef {Parameters<typeof shaderForms>[2]} ShaderRun */

    /** @type {ShaderRun} */
    const preprocessRun = (api, [defines, include, textOut, errorsOut], source, given)=>{
        clearOuts([textOut, errorsOut]);
        if (!given || !host.heap || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        return preprocessWork(source(include), macrosAt(defines), textOut, errorsOut);
    };

    /** @type {ShaderRun} */
    const compileRun = (api, rest, source, given)=>{
        const [defines, include, entry, profile, flags, shaderOut, errorsOut, tableOut] = rest;
        clearOuts([shaderOut, errorsOut, tableOut]);
        if (!given || (profile >>> 0) === 0 || (shaderOut >>> 0) === 0 || !host.heap
            || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        return compileWork(api, source(include), macrosAt(defines), {
            entry: (entry >>> 0) === 0 ? 'main' : latinAt(entry),
            profile: latinAt(profile), flags: flags >>> 0 },
        shaderOut, errorsOut, tableOut);
    };

    /** @type {ShaderRun} */
    const assembleRun = (api, [defines, include, , shaderOut, errorsOut], source, given)=>{
        clearOuts([shaderOut, errorsOut]);
        if (!given || (shaderOut >>> 0) === 0 || !host.heap || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        return assembleWork(api, source(include), macrosAt(defines), shaderOut, errorsOut);
    };

    const maths = Object.fromEntries(IN_GUEST.flatMap(([source, compiled])=>
        Object.keys(compiled).map(name=>[name, guestEntry(source[name], compiled[name], host)])));
    const matrixStacks = createMatrixStacks(host, (name, args)=>maths[name].handler(args));

    return {
        ...maths,

        /** See sh.js. */
        ...createSphericalHarmonics(host),

        /** See matrix-stack.js. */
        D3DXCreateMatrixStack: {
            sig: 'HRESULT D3DXCreateMatrixStack(DWORD Flags, LPD3DXMATRIXSTACK *ppStack)',
            handler: matrixStacks.create,
        },

        ...constantTables.exports,

        /** See semantics.js. */
        ...createShaderSemantics(host),

        /** See mesh.js. */
        ...createMeshFunctions(host, { giveBuffer }),

        /** See mesh-ray.js. */
        ...createMeshRays(host, { giveBuffer }),

        /** See mesh-object.js. */
        ...meshes.exports,

        /** See shapes.js. */
        ...createShapes(host, meshes, { giveBuffer }),

        /** See fvf.js. */
        ...createDeclarationFunctions(host),

        /** See texture-tools.js. */
        ...textureTools,
        D3DXFilterTexture: filterTexture,

        /** See fill-texture.js and texture-shader.js. */
        ...createTextureFills(host, textureShaders.painterOf),
        ...textureShaders.exports,

        /** See fragment-linker.js. */
        ...createFragmentLinkers(host),

        /** See save-texture.js. */
        ...createTextureSaver(host, { giveBuffer, publishBuffer }),

        /** See effect.js. */
        ...effects.exports,

        ...Object.fromEntries(NOT_BUILT.map(([sig, outs])=>[partsOf(sig).name, {
            sig,
            /** @param {number[]} args */
            handler: args=>{
                for (const at of outs)
                {
                    if (args[at] !== 0)
                    {
                        guest.setPtr(args[at], 0);
                    }
                }
                host.divergence?.(partsOf(sig).name,
                    'answered E_NOTIMPL: nothing is built on a device here');
                return E_NOTIMPL;
            },
        }])),

        /** See texture.js. */
        ...textures.exports,

        /** See sprite.js. */
        D3DXCreateSprite: {
            sig: 'HRESULT D3DXCreateSprite(LPDIRECT3DDEVICE9 pDevice, LPD3DXSPRITE *ppSprite)',
            handler: sprites.create,
        },

        /** See line.js. */
        D3DXCreateLine: {
            sig: 'HRESULT D3DXCreateLine(LPDIRECT3DDEVICE9 pDevice, '
                + 'LPD3DXLINE *ppLine)',
            handler: polylines.create,
        },
        /** See render-to-surface.js. */
        D3DXCreateRenderToSurface: {
            sig: 'HRESULT D3DXCreateRenderToSurface(LPDIRECT3DDEVICE9 pDevice, '
                + 'UINT Width, UINT Height, D3DFORMAT Format, '
                + 'BOOL DepthStencil, D3DFORMAT DepthStencilFormat, '
                + 'LPD3DXRENDERTOSURFACE *ppRenderToSurface)',
            handler: renderTargets.create,
        },
        /** See render-to-env-map.js. */
        D3DXCreateRenderToEnvMap: {
            sig: 'HRESULT D3DXCreateRenderToEnvMap(LPDIRECT3DDEVICE9 pDevice, UINT Size, '
                + 'UINT MipLevels, D3DFORMAT Format, BOOL DepthStencil, '
                + 'D3DFORMAT DepthStencilFormat, LPD3DXRENDERTOENVMAP *ppRenderToEnvMap)',
            handler: environments.create,
        },

        D3DXCreateFontA: { sig: 'HRESULT D3DXCreateFontA(LPDIRECT3DDEVICE9 pDevice, INT Height, '
                               + 'UINT Width, UINT Weight, UINT MipLevels, BOOL Italic, '
                               + 'DWORD CharSet, DWORD OutputPrecision, DWORD Quality, '
                               + 'DWORD PitchAndFamily, LPCSTR pFaceName, LPD3DXFONT *ppFont)',
        handler: (/** @type {number[]} */ args)=>createFont(args, false) },
        /** The same, the face name wide. */
        D3DXCreateFontW: { sig: 'HRESULT D3DXCreateFontW(LPDIRECT3DDEVICE9 pDevice, INT Height, '
                               + 'UINT Width, UINT Weight, UINT MipLevels, BOOL Italic, '
                               + 'DWORD CharSet, DWORD OutputPrecision, DWORD Quality, '
                               + 'DWORD PitchAndFamily, LPCSTR pFaceName, LPD3DXFONT *ppFont)',
        handler: (/** @type {number[]} */ args)=>createFont(args, true) },
        D3DXCreateFontIndirectA: {
            sig: 'HRESULT D3DXCreateFontIndirectA(LPDIRECT3DDEVICE9 pDevice, '
            + 'CONST D3DXFONT_DESCA *pDesc, LPD3DXFONT *ppFont)',
            handler: (/** @type {number[]} */ args)=>
                createFontIndirect(args, false),
        },
        /** The same, D3DXFONT_DESCW. */
        D3DXCreateFontIndirectW: {
            sig: 'HRESULT D3DXCreateFontIndirectW(LPDIRECT3DDEVICE9 pDevice, '
            + 'CONST D3DXFONT_DESCA *pDesc, LPD3DXFONT *ppFont)',
            handler: (/** @type {number[]} */ args)=>
                createFontIndirect(args, true),
        },

        /**
         * An ID3DXBuffer over a block of that many bytes, zeroed, which goes
         * back to the heap with the last Release. A program fills one with
         * what it hands a shader or an effect, and does not check the answer
         * before it writes.
         */
        D3DXCreateBuffer: {
            sig: 'HRESULT D3DXCreateBuffer(DWORD NumBytes, LPD3DXBUFFER *ppBuffer)',
            /** @param {number[]} args */
            handler: ([bytes, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                guest.setPtr(out, 0);
                if (!host.heap || !host.vtables)
                {
                    return E_NOTIMPL;
                }
                return giveBuffer(out, bytes >>> 0);
            },
        },

        /** And its FromFile and FromResource forms. See preprocessWork. */
        ...shaderForms('D3DXPreprocessShader', 'const D3DXMACRO *pDefines, LPD3DXINCLUDE pInclude, '
            + 'LPD3DXBUFFER *ppShaderText, LPD3DXBUFFER *ppErrorMsgs', preprocessRun),

        /** And its FromFile and FromResource forms. See compileWork. */
        ...shaderForms('D3DXCompileShader', 'const D3DXMACRO*, LPD3DXINCLUDE, '
            + 'LPCSTR pFunctionName, LPCSTR pProfile, DWORD Flags, LPD3DXBUFFER *ppShader, '
            + 'LPD3DXBUFFER *ppErrorMsgs, LPD3DXCONSTANTTABLE *ppConstantTable', compileRun),

        /** And its FromFile and FromResource forms. See assembleWork. */
        ...shaderForms('D3DXAssembleShader', 'const D3DXMACRO *pDefines, LPD3DXINCLUDE pInclude, '
            + 'DWORD Flags, LPD3DXBUFFER *ppShader, LPD3DXBUFFER *ppErrorMsgs', assembleRun),

        /**
         * The listing of a shader (`shader-asm.js`) as text in a buffer, the
         * comment the program gave first. The colour codes are not written: they
         * are HTML-like markup for a viewer, and a program that asks for them
         * gets the plain text. Bytecode that is not a shader answers
         * D3DERR_INVALIDCALL.
         */
        D3DXDisassembleShader: {
            sig: 'HRESULT D3DXDisassembleShader(const DWORD *pShader, BOOL EnableColorCode, '
                + 'LPCSTR pComments, LPD3DXBUFFER *ppDisassembly)',
            /** @param {number[]} args */
            handler: ([shader, , comments, out])=>{
                if (wholeAddress(out) !== 0)
                {
                    guest.setPtr(out, 0);
                }
                if (wholeAddress(shader) === 0 || wholeAddress(out) === 0 || !host.heap
                    || !host.vtables)
                {
                    return D3DERR_INVALIDCALL;
                }
                // The length is in the stream: up to the end token, walked an
                // instruction at a time.
                /** @type {number[]} */
                const words = [];
                const length = functionLength(at=>{
                    while (words.length <= at)
                    {
                        words.push(guest.u32(wholeAddress(shader) + words.length * 4));
                    }
                    return words[at];
                });
                if (length === 0)
                {
                    host.divergence?.('D3DXDisassembleShader', 'refused: no shader function'
                        + ` ends within ${MOST_TOKENS} tokens`
                        + ` at 0x${wholeAddress(shader).toString(16)}`);
                    return D3DERR_INVALIDCALL;
                }
                words.length = length;
                let listing;
                try
                {
                    listing = disassembleShader(Uint32Array.from(words),
                        wholeAddress(comments) === 0
                            ? undefined : { comments: latinAt(comments) });
                }
                catch (e){
                    host.divergence?.('D3DXDisassembleShader', `refused: ${
                        /** @type {Error} */ (e).message}`);
                    return D3DERR_INVALIDCALL;
                }
                return giveBuffer(out, encode(listing));
            },
        },
    };
}
