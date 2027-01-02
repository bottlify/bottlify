/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { POINTER_BYTES, TEXTURE, UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls }
    from './device.js';
import { createDeviceObjects } from './device-object.js';
import { createSurfaceScenes, noScene } from './surface-scene.js';

/**
 * ID3DXRenderToEnvMap: the surroundings of a point drawn into an environment map, a scene a
 * face. A cube map's faces are drawn into as they are (`surface-scene.js`) and its levels
 * below the first made by the filter End is given.
 *
 * A sphere, a hemisphere and a paraboloid map, which D3DX bends out of a cube map of its
 * own, are not made: their Begin answers E_NOTIMPL and says so.
 */

const IID_ID3DXRENDERTOENVMAP = '{313F1B4B-C7B0-4FA2-9D9D-8D380B64385E}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;
const D3DUSAGE_RENDERTARGET = 0x1;
const D3DX_FILTER_NONE = 1;
const FACES = 6;

/**
 * @typedef {import('./surface-scene.js').LoadSurface} Handler
 * @typedef {{ loadSurface: Handler, checkCube: Handler, filterTexture: Handler }} MapTools
 *     D3DXLoadSurfaceFromSurface, D3DXCheckCubeTextureRequirements and D3DXFilterTexture.
 */

/**
 * @param {import('./device-object.js').DeviceObjectHost & {
 *     divergence?: (api: string, detail: string) => void }} host
 * @param {MapTools} tools
 */
export function createRenderToEnvMap(host, tools){
    const { guest } = host;
    const { method } = createDeviceCalls(host);
    const objects = createDeviceObjects(host);
    const scenes = createSurfaceScenes(host, tools.loadSurface);
    const heap = ()=>/** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (
        host.heap);

    /**
     * Room in the guest for the length of `use`.
     *
     * @param {number} bytes @param {(at: number) => Promise<number>} use
     */
    const withRoom = async(bytes, use)=>{
        const at = heap().allocate(bytes);
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            return await use(at);
        }
        finally
        {
            heap().free(at);
        }
    };

    /**
     * A cube map taken to be drawn into: of the size and format the object was made for.
     *
     * @param {any} state @param {number} cube @param {any} thread
     */
    const beginCube = async(state, cube, thread)=>{
        await null;
        return withRoom(32, async at=>{
            const described = await method(thread, cube, TEXTURE.GetLevelDesc, [0, at]);
            if (described !== D3D_OK)
            {
                return described;
            }
            if (guest.u32(at) !== state.desc.format || guest.u32(at + 24) !== state.desc.width)
            {
                return D3DERR_INVALIDCALL;
            }
            await method(thread, cube, UNKNOWN_ADDREF, []);
            state.cube = cube;
            return D3D_OK;
        });
    };

    /** The face drawn last ended, if there is one. @param {any} state @param {any} thread */
    const endFace = async(state, thread)=>(state.inScene ? scenes.end(state, thread) : D3D_OK);

    /** @param {any} state @param {number} face @param {any} thread */
    const beginFace = async(state, face, thread)=>{
        await null;
        const ended = await endFace(state, thread);
        return ended !== D3D_OK ? ended : withRoom(POINTER_BYTES, async out=>{
            guest.setPtr(out, 0);
            const got = await method(thread, state.cube, TEXTURE.GetSurfaceLevel, [face, 0, out]);
            if (got !== D3D_OK)
            {
                return got;
            }
            const surface = guest.ptr(out);
            const begun = await scenes.begin(state, surface, 0, thread);
            await method(thread, surface, UNKNOWN_RELEASE, []);
            return begun;
        });
    };

    /** @param {any} state @param {number} filter @param {any} thread */
    const end = async(state, filter, thread)=>{
        await null;
        const answer = await endFace(state, thread);
        const { cube } = state;
        state.cube = 0;
        const filtered = answer === D3D_OK && filter !== D3DX_FILTER_NONE
            && state.desc.mipLevels > 1
            ? (await tools.filterTexture([cube, 0, 0, filter], thread)) >>> 0 : answer;
        await method(thread, cube, UNKNOWN_RELEASE, []);
        return filtered;
    };

    /** A map bent out of a cube, which is not made here. @param {string} name @param {string[]} maps */
    const bent = (name, maps)=>({ name,
        sig: `HRESULT ${name}(${maps.map(map=>`LPDIRECT3DTEXTURE9 ${map}`).join(', ')})`,
        invoke: (/** @type {any} */ object, /** @type {number[]} */ args)=>{
            if (object.state.cube !== 0 || args.some(at=>at === 0))
            {
                return D3DERR_INVALIDCALL;
            }
            host.divergence?.(`ID3DXRenderToEnvMap::${name}`,
                'answered E_NOTIMPL: only a cube map is drawn into here');
            return E_NOTIMPL;
        } });

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const renderToEnvMap = {
        id: IID_ID3DXRENDERTOENVMAP,
        methods: [
            objects.getDevice,
            { sig: 'HRESULT GetDesc(D3DXRTE_DESC *pDesc)', name: 'GetDesc',
                invoke: (object, [at])=>{
                    if (at === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const { desc } = object.state;
                    guest.set32s(at, [desc.width, desc.mipLevels, desc.format,
                        desc.depthStencil, desc.depthFormat]);
                    return D3D_OK;
                } },
            { sig: 'HRESULT BeginCube(LPDIRECT3DCUBETEXTURE9 pCubeTex)', name: 'BeginCube',
                invoke: (object, [cube])=>(object.state.cube !== 0 || cube === 0
                    ? D3DERR_INVALIDCALL
                    : beginCube(object.state, cube, host.currentThread?.())) },
            bent('BeginSphere', ['pTex']),
            bent('BeginHemisphere', ['pTexZPos', 'pTexZNeg']),
            bent('BeginParabolic', ['pTexZPos', 'pTexZNeg']),
            { sig: 'HRESULT Face(D3DCUBEMAP_FACES Face, DWORD MipFilter)', name: 'Face',
                invoke: (object, [face])=>(object.state.cube === 0 || (face >>> 0) >= FACES
                    ? D3DERR_INVALIDCALL
                    : beginFace(object.state, face, host.currentThread?.())) },
            { sig: 'HRESULT End(DWORD MipFilter)', name: 'End',
                invoke: (object, [filter])=>(object.state.cube === 0 ? D3DERR_INVALIDCALL
                    : end(object.state, filter >>> 0, host.currentThread?.())) },
            // Nothing of the device outlives a scene, so nothing to let go.
            { sig: 'HRESULT OnLostDevice()', name: 'OnLostDevice', invoke: ()=>D3D_OK },
            { sig: 'HRESULT OnResetDevice()', name: 'OnResetDevice', invoke: ()=>D3D_OK },
        ],
    };

    /**
     * HRESULT D3DXCreateRenderToEnvMap(LPDIRECT3DDEVICE9 pDevice, UINT Size, UINT MipLevels,
     *     D3DFORMAT Format, BOOL DepthStencil, D3DFORMAT DepthStencilFormat,
     *     LPD3DXRENDERTOENVMAP *ppRenderToEnvMap)
     *
     * The size, the levels and the format are what D3DXCheckCubeTextureRequirements makes
     * of those asked for; the depth format is kept as asked and tried at a face.
     *
     * @param {number[]} args
     */
    const create = ([device, size, mipLevels, format, depthStencil, depthFormat, out])=>{
        if (device === 0 || out === 0 || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        const thread = host.currentThread?.();
        return (async()=>{
            await null;
            return withRoom(12, async at=>{
                guest.set32s(at, [size, mipLevels, format]);
                const checked = (await tools.checkCube([device, at, at + 4,
                    D3DUSAGE_RENDERTARGET, at + 8, 0], thread)) >>> 0;
                const [width, levels, taken] = [0, 4, 8].map(o=>guest.u32(at + o));
                return checked !== D3D_OK ? checked
                    : objects.create(device, out, ()=>({ descriptor: renderToEnvMap,
                        state: { desc: { width, height: width, mipLevels: levels, format: taken,
                            depthStencil: depthStencil ? 1 : 0, depthFormat: depthFormat >>> 0 },
                        cube: 0, ...noScene() },
                        letGo: async(state, last)=>{
                            await scenes.letGo(state, last);
                            if (state.cube !== 0)
                            {
                                await method(last, state.cube, UNKNOWN_RELEASE, []);
                            }
                        } }), thread);
            });
        })();
    };

    return { create, renderToEnvMap, objectAt: objects.objectAt };
}
