/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createDeviceObjects } from './device-object.js';

/**
 * ID3DXFragmentLinker, which joins shader fragments D3DX compiled apart: an object that holds
 * its device and no fragments. Fragments are neither compiled nor read here, so that a program
 * that gives it any is told so, and finds none in it.
 */

const IID_ID3DXFRAGMENTLINKER = '{1A2C0CC2-E5B6-4EBC-9E8D-390E057811B6}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_NOTIMPL = 0x80004001;

/**
 * @param {import('./device-object.js').DeviceObjectHost & {
 *     divergence?: (api: string, detail: string) => void }} host
 */
export function createFragmentLinkers(host){
    const { guest } = host;
    const objects = createDeviceObjects(host);

    /**
     * A method that would need fragments.
     *
     * @param {string} name @param {string} params @param {number[]} [outs]  Pointers it leaves
     *     null.
     * @returns {import('../ole32/objects.js').ComMethod}
     */
    const refused = (name, params, outs = [])=>({ name, sig: `HRESULT ${name}(${params})`,
        invoke: (_, args)=>{
            for (const at of outs)
            {
                if (args[at] !== 0)
                {
                    guest.setPtr(args[at], 0);
                }
            }
            host.divergence?.(`ID3DXFragmentLinker::${name}`, 'answered E_NOTIMPL: shader '
                + 'fragments are not read');
            return E_NOTIMPL;
        } });

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const descriptor = {
        id: IID_ID3DXFRAGMENTLINKER,
        methods: [
            objects.getDevice,
            { sig: 'UINT GetNumberOfFragments()', name: 'GetNumberOfFragments', invoke: ()=>0 },
            { sig: 'D3DXHANDLE GetFragmentHandleByIndex(UINT Index)',
                name: 'GetFragmentHandleByIndex', invoke: ()=>0 },
            { sig: 'D3DXHANDLE GetFragmentHandleByName(LPCSTR Name)',
                name: 'GetFragmentHandleByName', invoke: ()=>0 },
            { sig: 'HRESULT GetFragmentDesc(D3DXHANDLE Name, LPD3DXFRAGMENT_DESC FragDesc)',
                name: 'GetFragmentDesc', invoke: ()=>D3DERR_INVALIDCALL },
            refused('AddFragments', 'const DWORD *Fragments'),
            refused('GetAllFragments', 'LPD3DXBUFFER *ppBuffer', [0]),
            refused('GetFragments', 'const D3DXHANDLE *rgFragmentHandles, UINT cFragments, '
                + 'LPD3DXBUFFER *ppBuffer', [2]),
            refused('LinkShader', 'LPCSTR pProfile, DWORD Flags, const D3DXHANDLE '
                + '*rgFragmentHandles, UINT cFragments, LPD3DXBUFFER *ppBuffer, '
                + 'LPD3DXBUFFER *ppErrorMsgs', [4, 5]),
            refused('LinkVertexShader', 'LPCSTR pProfile, DWORD Flags, const D3DXHANDLE '
                + '*rgFragmentHandles, UINT cFragments, LPDIRECT3DVERTEXSHADER9 *pVShader, '
                + 'LPD3DXBUFFER *ppErrorMsgs', [4, 5]),
            refused('LinkPixelShader', 'LPCSTR pProfile, DWORD Flags, const D3DXHANDLE '
                + '*rgFragmentHandles, UINT cFragments, LPDIRECT3DPIXELSHADER9 *pPShader, '
                + 'LPD3DXBUFFER *ppErrorMsgs', [4, 5]),
            { sig: 'HRESULT ClearCache()', name: 'ClearCache', invoke: ()=>D3D_OK },
        ],
    };

    /** @param {number} device @param {number} out */
    const create = (device, out)=>objects.create(device, out, ()=>({ descriptor, state: {} }));
    return {
        D3DXCreateFragmentLinker: {
            sig: 'HRESULT D3DXCreateFragmentLinker(LPDIRECT3DDEVICE9 pDevice, '
                + 'UINT ShaderCacheSize, LPD3DXFRAGMENTLINKER *ppFragmentLinker)',
            handler: (/** @type {number[]} */ [device, , out])=>create(device, out),
        },
        D3DXCreateFragmentLinkerEx: {
            sig: 'HRESULT D3DXCreateFragmentLinkerEx(LPDIRECT3DDEVICE9 pDevice, '
                + 'UINT ShaderCacheSize, DWORD Flags, LPD3DXFRAGMENTLINKER *ppFragmentLinker)',
            handler: (/** @type {number[]} */ [device, , , out])=>create(device, out),
        },
    };
}
