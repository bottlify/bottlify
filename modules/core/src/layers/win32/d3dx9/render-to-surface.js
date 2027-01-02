/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createDeviceObjects } from './device-object.js';
import { createSurfaceScenes, noScene } from './surface-scene.js';

/**
 * ID3DXRenderToSurface: a scene drawn into a surface of the program's, which has to be of
 * the size and format the object was made for (`surface-scene.js`). The mip filter EndScene
 * is given is not applied: the levels below the surface's are not remade.
 */

const IID_ID3DXRENDERTOSURFACE = '{6985F346-2C3D-43B3-BE8B-DAAE8A03D894}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;

/**
 * @param {import('./device-object.js').DeviceObjectHost} host
 * @param {{ loadSurface: import('./surface-scene.js').LoadSurface }} textures
 */
export function createRenderToSurface(host, textures){
    const { guest } = host;
    const objects = createDeviceObjects(host);
    const scenes = createSurfaceScenes(host, textures.loadSurface);

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const renderToSurface = {
        id: IID_ID3DXRENDERTOSURFACE,
        methods: [
            objects.getDevice,
            { sig: 'HRESULT GetDesc(D3DXRTS_DESC *pDesc)',
                name: 'GetDesc', invoke: (object, [at])=>{
                    if (at === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const d = object.state.desc;
                    guest.set32s(at, [d.width, d.height, d.format, d.depthStencil, d.depthFormat]);
                    return D3D_OK;
                } },
            { sig: 'HRESULT BeginScene(LPDIRECT3DSURFACE9 pSurface, CONST D3DVIEWPORT9 *pViewport)',
                name: 'BeginScene', invoke: (object, [surface, viewport])=>{
                    const state = object.state;
                    if (state.inScene || surface === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    return scenes.begin(state, surface, viewport,
                        host.currentThread?.());
                } },
            { sig: 'HRESULT EndScene(DWORD MipFilter)',
                name: 'EndScene', invoke: object=>{
                    if (!object.state.inScene)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    return scenes.end(object.state, host.currentThread?.());
                } },
            /** Nothing outlives a scene, so nothing to let go. */
            { sig: 'HRESULT OnLostDevice()', name: 'OnLostDevice', invoke: ()=>D3D_OK },
            { sig: 'HRESULT OnResetDevice()', name: 'OnResetDevice', invoke: ()=>D3D_OK },
        ],
    };

    /**
     * HRESULT D3DXCreateRenderToSurface(LPDIRECT3DDEVICE9 pDevice, UINT Width, UINT Height,
     *     D3DFORMAT Format, BOOL DepthStencil, D3DFORMAT DepthStencilFormat,
     *     LPD3DXRENDERTOSURFACE *ppRenderToSurface)
     *
     * @param {number[]} args
     */
    const create = ([device, width, height, format, depthStencil, depthFormat, out])=>
        objects.create(device, out, ()=>({ descriptor: renderToSurface,
            state: { desc: { width: width >>> 0, height: height >>> 0, format: format >>> 0,
                depthStencil: depthStencil ? 1 : 0, depthFormat: depthFormat >>> 0 },
            ...noScene() },
            letGo: scenes.letGo }));

    return { create, renderToSurface, objectAt: objects.objectAt };
}
