/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The method order and identifier of every Direct3D 9 interface published to a
 * guest.
 *
 * Declarations only, for the reason the shared vtable file gives: the order
 * *is* the interface. A program calls slot fourteen, and a list with one
 * method missing puts every later method one slot early, where it is called
 * with the wrong arguments and answers something plausible.
 *
 * So every slot is listed, implemented or not, by its signature without `this`
 * (`slotsOf`): what the bridge has to know of a call - its bytes, its floats,
 * which arguments are addresses - is read from that and written nowhere else.
 *
 * The identifiers are facts about somebody else's ABI. IDirect3D9 and
 * IDirect3DDevice9 are the two a program is certain to query for and are
 * declared with the shared identifiers; the resource interfaces are reached
 * through the out-parameter of the call that made them far more often than by
 * GUID, so a wrong one here costs a query that should have succeeded rather
 * than a device that never appears.
 */

import { slotsOf } from '../../../system/signature.js';

export { IID_IDirect3D9, IID_IDirect3DDevice9 } from '../seam/iids.js';

export const IID_IDirect3DResource9 = '{05EEC05D-8F7D-4362-B999-D1BAF357C704}';
export const IID_IDirect3DBaseTexture9 = '{580CA87E-1D3C-4D54-991D-B7D3E3C298CE}';
export const IID_IDirect3DTexture9 = '{85C31227-3DE5-4F00-9B3A-F11AC38C18B5}';
export const IID_IDirect3DCubeTexture9 = '{FFF32F81-D953-473A-9223-93D652ABA93F}';
export const IID_IDirect3DVolumeTexture9 = '{2518526C-E789-4111-A7B9-47EF328D13E6}';
export const IID_IDirect3DVolume9 = '{24F416E6-1F67-4AA7-B88E-D33F6F3128A1}';
export const IID_IDirect3DVertexBuffer9 = '{B64BB1B5-FD70-4DF6-BF91-19D0A12455E3}';
export const IID_IDirect3DIndexBuffer9 = '{7C9DD65E-D3F7-4529-ACEE-785830ACDE35}';
export const IID_IDirect3DSurface9 = '{0CFBAF3A-9FF6-429A-99B3-A2796AF8B89B}';
export const IID_IDirect3DSwapChain9 = '{794950F2-ADFC-458A-905E-10A10B0B503B}';
export const IID_IDirect3DVertexDeclaration9 = '{DD13C59C-36FA-4098-A8FB-C7ED39DC8546}';
export const IID_IDirect3DVertexShader9 = '{EFC5557E-6265-4613-8A94-43857889EB36}';
export const IID_IDirect3DPixelShader9 = '{6D3BDBDC-5B02-4415-B852-CE5E8BCCB289}';
export const IID_IDirect3DStateBlock9 = '{B07C4FE5-310D-4BA8-A23C-4F0F206F218B}';
export const IID_IDirect3DQuery9 = '{D9771460-A695-4F26-BBD3-27B840B541CC}';
export const IID_IDirect3D9Ex = '{02177241-69FC-400C-8FF1-93A44DF6861D}';
export const IID_IDirect3DDevice9Ex = '{B18B10CE-2649-405A-870F-95F777D4313A}';
export const IID_IDirect3DSwapChain9Ex = '{91886CAF-1C3D-4D2E-A0AB-3E4C7D8D3303}';

/**
 * IDirect3D9, after IUnknown's three.
 *
 * Nearly IDirect3D8's list: RegisterSoftwareDevice keeps its place, and the
 * differences are that GetAdapterModeCount and EnumAdapterModes gained a format
 * argument, CheckDeviceFormatConversion is new, and CreateDevice's signature is
 * unchanged.
 */
export const IDIRECT3D9_SLOTS = slotsOf([
    'HRESULT RegisterSoftwareDevice(void *initialize)',
    'UINT GetAdapterCount(void)',
    'HRESULT GetAdapterIdentifier(UINT adapter, DWORD flags, D3DADAPTER_IDENTIFIER9 *identifier)',
    'UINT GetAdapterModeCount(UINT adapter, D3DFORMAT format)',
    'HRESULT EnumAdapterModes(UINT adapter, D3DFORMAT format, UINT index, D3DDISPLAYMODE *mode)',
    'HRESULT GetAdapterDisplayMode(UINT adapter, D3DDISPLAYMODE *mode)',
    'HRESULT CheckDeviceType(UINT adapter, D3DDEVTYPE type, D3DFORMAT display, D3DFORMAT'
        + ' backBuffer, BOOL windowed)',
    'HRESULT CheckDeviceFormat(UINT adapter, D3DDEVTYPE type, D3DFORMAT display, DWORD usage,'
        + ' D3DRESOURCETYPE resource, D3DFORMAT format)',
    'HRESULT CheckDeviceMultiSampleType(UINT adapter, D3DDEVTYPE type, D3DFORMAT format, BOOL'
        + ' windowed, D3DMULTISAMPLE_TYPE samples, DWORD *levels)',
    'HRESULT CheckDepthStencilMatch(UINT adapter, D3DDEVTYPE type, D3DFORMAT display, D3DFORMAT'
        + ' target, D3DFORMAT depth)',
    'HRESULT CheckDeviceFormatConversion(UINT adapter, D3DDEVTYPE type, D3DFORMAT source,'
        + ' D3DFORMAT target)',
    'HRESULT GetDeviceCaps(UINT adapter, D3DDEVTYPE type, D3DCAPS9 *caps)',
    'HMONITOR GetAdapterMonitor(UINT adapter)',
    'HRESULT CreateDevice(UINT adapter, D3DDEVTYPE type, HWND focus, DWORD behaviour,'
        + ' D3DPRESENT_PARAMETERS *parameters, IDirect3DDevice9 **device)',
]);

/** IDirect3D9Ex's own slots, after IDirect3D9's fourteen. */
export const IDIRECT3D9EX_SLOTS = slotsOf([
    'UINT GetAdapterModeCountEx(UINT adapter, const D3DDISPLAYMODEFILTER *filter)',
    'HRESULT EnumAdapterModesEx(UINT adapter, const D3DDISPLAYMODEFILTER *filter, UINT index,'
        + ' D3DDISPLAYMODEEX *mode)',
    'HRESULT GetAdapterDisplayModeEx(UINT adapter, D3DDISPLAYMODEEX *mode, D3DDISPLAYROTATION'
        + ' *rotation)',
    'HRESULT CreateDeviceEx(UINT adapter, D3DDEVTYPE type, HWND focus, DWORD behaviour,'
        + ' D3DPRESENT_PARAMETERS *parameters, D3DDISPLAYMODEEX *mode,'
        + ' IDirect3DDevice9Ex **device)',
    'HRESULT GetAdapterLUID(UINT adapter, LUID *luid)',
]);

/** IDirect3DDevice9Ex's own slots, after IDirect3DDevice9's. */
export const IDIRECT3DDEVICE9EX_SLOTS = slotsOf([
    'HRESULT SetConvolutionMonoKernel(UINT width, UINT height, float *rows, float *columns)',
    'HRESULT ComposeRects(IDirect3DSurface9 *source, IDirect3DSurface9 *target,'
        + ' IDirect3DVertexBuffer9 *sourceRects, UINT count, IDirect3DVertexBuffer9 *targetRects,'
        + ' D3DCOMPOSERECTSOP operation, INT x, INT y)',
    'HRESULT PresentEx(const RECT *source, const RECT *target, HWND window, const RGNDATA *dirty,'
        + ' DWORD flags)',
    'HRESULT GetGPUThreadPriority(INT *priority)',
    'HRESULT SetGPUThreadPriority(INT priority)',
    'HRESULT WaitForVBlank(UINT chain)',
    'HRESULT CheckResourceResidency(IDirect3DResource9 **resources, UINT32 count)',
    'HRESULT SetMaximumFrameLatency(UINT latency)',
    'HRESULT GetMaximumFrameLatency(UINT *latency)',
    'HRESULT CheckDeviceState(HWND window)',
    'HRESULT CreateRenderTargetEx(UINT width, UINT height, D3DFORMAT format, D3DMULTISAMPLE_TYPE'
        + ' samples, DWORD quality, BOOL lockable, IDirect3DSurface9 **surface, HANDLE *shared,'
        + ' DWORD usage)',
    'HRESULT CreateOffscreenPlainSurfaceEx(UINT width, UINT height, D3DFORMAT format, D3DPOOL'
        + ' pool, IDirect3DSurface9 **surface, HANDLE *shared, DWORD usage)',
    'HRESULT CreateDepthStencilSurfaceEx(UINT width, UINT height, D3DFORMAT format,'
        + ' D3DMULTISAMPLE_TYPE samples, DWORD quality, BOOL discard, IDirect3DSurface9 **surface,'
        + ' HANDLE *shared, DWORD usage)',
    'HRESULT ResetEx(D3DPRESENT_PARAMETERS *parameters, D3DDISPLAYMODEEX *mode)',
    'HRESULT GetDisplayModeEx(UINT chain, D3DDISPLAYMODEEX *mode, D3DDISPLAYROTATION *rotation)',
]);

/** IDirect3DSwapChain9Ex's own slots, after IDirect3DSwapChain9's. */
export const IDIRECT3DSWAPCHAIN9EX_SLOTS = slotsOf([
    'HRESULT GetLastPresentCount(UINT *count)',
    'HRESULT GetPresentStats(D3DPRESENTSTATS *stats)',
    'HRESULT GetDisplayModeEx(D3DDISPLAYMODEEX *mode, D3DDISPLAYROTATION *rotation)',
]);

/**
 * IDirect3DDevice9, after IUnknown's three: one hundred and sixteen slots.
 *
 * The places a transcription goes wrong, checked against the header: the swap
 * chain pair sits between the cursor and Reset; the five surface-to-surface
 * calls (UpdateSurface through ColorFill) come straight after the creates and
 * before the offscreen plain surface; CreateStateBlock precedes Begin and End;
 * GetTexture precedes SetTexture, and the sampler pair likewise Get first; the
 * declaration and FVF calls sit between ProcessVertices and the vertex shader;
 * the stream-frequency pair sits between the stream source and the indices.
 */
export const IDIRECT3DDEVICE9_SLOTS = slotsOf([
    'HRESULT TestCooperativeLevel(void)',
    'UINT GetAvailableTextureMem(void)',
    'HRESULT EvictManagedResources(void)',
    'HRESULT GetDirect3D(IDirect3D9 **direct3d)',
    'HRESULT GetDeviceCaps(D3DCAPS9 *caps)',
    'HRESULT GetDisplayMode(UINT chain, D3DDISPLAYMODE *mode)',
    'HRESULT GetCreationParameters(D3DDEVICE_CREATION_PARAMETERS *parameters)',
    'HRESULT SetCursorProperties(UINT x, UINT y, IDirect3DSurface9 *bitmap)',
    'void SetCursorPosition(INT x, INT y, DWORD flags)',
    'BOOL ShowCursor(BOOL show)',
    'HRESULT CreateAdditionalSwapChain(D3DPRESENT_PARAMETERS *parameters, IDirect3DSwapChain9'
        + ' **chain)',
    'HRESULT GetSwapChain(UINT index, IDirect3DSwapChain9 **chain)',
    'UINT GetNumberOfSwapChains(void)',
    'HRESULT Reset(D3DPRESENT_PARAMETERS *parameters)',
    'HRESULT Present(const RECT *source, const RECT *target, HWND window, const RGNDATA *dirty)',
    'HRESULT GetBackBuffer(UINT chain, UINT index, D3DBACKBUFFER_TYPE type, IDirect3DSurface9'
        + ' **surface)',
    'HRESULT GetRasterStatus(UINT chain, D3DRASTER_STATUS *status)',
    'HRESULT SetDialogBoxMode(BOOL enable)',
    'void SetGammaRamp(UINT chain, DWORD flags, const D3DGAMMARAMP *ramp)',
    'void GetGammaRamp(UINT chain, D3DGAMMARAMP *ramp)',
    'HRESULT CreateTexture(UINT width, UINT height, UINT levels, DWORD usage, D3DFORMAT format,'
        + ' D3DPOOL pool, IDirect3DTexture9 **texture, HANDLE *shared)',
    'HRESULT CreateVolumeTexture(UINT width, UINT height, UINT depth, UINT levels, DWORD usage,'
        + ' D3DFORMAT format, D3DPOOL pool, IDirect3DVolumeTexture9 **texture, HANDLE *shared)',
    'HRESULT CreateCubeTexture(UINT edge, UINT levels, DWORD usage, D3DFORMAT format, D3DPOOL'
        + ' pool, IDirect3DCubeTexture9 **texture, HANDLE *shared)',
    'HRESULT CreateVertexBuffer(UINT length, DWORD usage, DWORD fvf, D3DPOOL pool,'
        + ' IDirect3DVertexBuffer9 **buffer, HANDLE *shared)',
    'HRESULT CreateIndexBuffer(UINT length, DWORD usage, D3DFORMAT format, D3DPOOL pool,'
        + ' IDirect3DIndexBuffer9 **buffer, HANDLE *shared)',
    'HRESULT CreateRenderTarget(UINT width, UINT height, D3DFORMAT format, D3DMULTISAMPLE_TYPE'
        + ' samples, DWORD quality, BOOL lockable, IDirect3DSurface9 **surface, HANDLE *shared)',
    'HRESULT CreateDepthStencilSurface(UINT width, UINT height, D3DFORMAT format,'
        + ' D3DMULTISAMPLE_TYPE samples, DWORD quality, BOOL discard, IDirect3DSurface9 **surface,'
        + ' HANDLE *shared)',
    'HRESULT UpdateSurface(IDirect3DSurface9 *source, const RECT *rect, IDirect3DSurface9'
        + ' *target, const POINT *point)',
    'HRESULT UpdateTexture(IDirect3DBaseTexture9 *source, IDirect3DBaseTexture9 *target)',
    'HRESULT GetRenderTargetData(IDirect3DSurface9 *target, IDirect3DSurface9 *into)',
    'HRESULT GetFrontBufferData(UINT chain, IDirect3DSurface9 *into)',
    'HRESULT StretchRect(IDirect3DSurface9 *source, const RECT *sourceRect, IDirect3DSurface9'
        + ' *target, const RECT *targetRect, D3DTEXTUREFILTERTYPE filter)',
    'HRESULT ColorFill(IDirect3DSurface9 *surface, const RECT *rect, D3DCOLOR colour)',
    'HRESULT CreateOffscreenPlainSurface(UINT width, UINT height, D3DFORMAT format, D3DPOOL pool,'
        + ' IDirect3DSurface9 **surface, HANDLE *shared)',
    'HRESULT SetRenderTarget(DWORD index, IDirect3DSurface9 *target)',
    'HRESULT GetRenderTarget(DWORD index, IDirect3DSurface9 **target)',
    'HRESULT SetDepthStencilSurface(IDirect3DSurface9 *surface)',
    'HRESULT GetDepthStencilSurface(IDirect3DSurface9 **surface)',
    'HRESULT BeginScene(void)',
    'HRESULT EndScene(void)',
    'HRESULT Clear(DWORD count, const D3DRECT *rects, DWORD flags, D3DCOLOR colour, float z,'
        + ' DWORD stencil)',
    'HRESULT SetTransform(D3DTRANSFORMSTATETYPE state, const D3DMATRIX *matrix)',
    'HRESULT GetTransform(D3DTRANSFORMSTATETYPE state, D3DMATRIX *matrix)',
    'HRESULT MultiplyTransform(D3DTRANSFORMSTATETYPE state, const D3DMATRIX *matrix)',
    'HRESULT SetViewport(const D3DVIEWPORT9 *viewport)',
    'HRESULT GetViewport(D3DVIEWPORT9 *viewport)',
    'HRESULT SetMaterial(const D3DMATERIAL9 *material)',
    'HRESULT GetMaterial(D3DMATERIAL9 *material)',
    'HRESULT SetLight(DWORD index, const D3DLIGHT9 *light)',
    'HRESULT GetLight(DWORD index, D3DLIGHT9 *light)',
    'HRESULT LightEnable(DWORD index, BOOL enable)',
    'HRESULT GetLightEnable(DWORD index, BOOL *enable)',
    'HRESULT SetClipPlane(DWORD index, const float *plane)',
    'HRESULT GetClipPlane(DWORD index, float *plane)',
    'HRESULT SetRenderState(D3DRENDERSTATETYPE state, DWORD value)',
    'HRESULT GetRenderState(D3DRENDERSTATETYPE state, DWORD *value)',
    'HRESULT CreateStateBlock(D3DSTATEBLOCKTYPE type, IDirect3DStateBlock9 **block)',
    'HRESULT BeginStateBlock(void)',
    'HRESULT EndStateBlock(IDirect3DStateBlock9 **block)',
    'HRESULT SetClipStatus(const D3DCLIPSTATUS9 *status)',
    'HRESULT GetClipStatus(D3DCLIPSTATUS9 *status)',
    'HRESULT GetTexture(DWORD stage, IDirect3DBaseTexture9 **texture)',
    'HRESULT SetTexture(DWORD stage, IDirect3DBaseTexture9 *texture)',
    'HRESULT GetTextureStageState(DWORD stage, D3DTEXTURESTAGESTATETYPE type, DWORD *value)',
    'HRESULT SetTextureStageState(DWORD stage, D3DTEXTURESTAGESTATETYPE type, DWORD value)',
    'HRESULT GetSamplerState(DWORD sampler, D3DSAMPLERSTATETYPE type, DWORD *value)',
    'HRESULT SetSamplerState(DWORD sampler, D3DSAMPLERSTATETYPE type, DWORD value)',
    'HRESULT ValidateDevice(DWORD *passes)',
    'HRESULT SetPaletteEntries(UINT number, const PALETTEENTRY *entries)',
    'HRESULT GetPaletteEntries(UINT number, PALETTEENTRY *entries)',
    'HRESULT SetCurrentTexturePalette(UINT number)',
    'HRESULT GetCurrentTexturePalette(UINT *number)',
    'HRESULT SetScissorRect(const RECT *rect)',
    'HRESULT GetScissorRect(RECT *rect)',
    'HRESULT SetSoftwareVertexProcessing(BOOL software)',
    'BOOL GetSoftwareVertexProcessing(void)',
    'HRESULT SetNPatchMode(float segments)',
    'float GetNPatchMode(void)',
    'HRESULT DrawPrimitive(D3DPRIMITIVETYPE type, UINT start, UINT count)',
    'HRESULT DrawIndexedPrimitive(D3DPRIMITIVETYPE type, INT base, UINT minIndex, UINT vertices,'
        + ' UINT start, UINT count)',
    'HRESULT DrawPrimitiveUP(D3DPRIMITIVETYPE type, UINT count, const void *vertices, UINT stride)',
    'HRESULT DrawIndexedPrimitiveUP(D3DPRIMITIVETYPE type, UINT minIndex, UINT vertexCount, UINT'
        + ' count, const void *indices, D3DFORMAT format, const void *vertices, UINT stride)',
    'HRESULT ProcessVertices(UINT start, UINT target, UINT count, IDirect3DVertexBuffer9 *buffer,'
        + ' IDirect3DVertexDeclaration9 *declaration, DWORD flags)',
    'HRESULT CreateVertexDeclaration(const D3DVERTEXELEMENT9 *elements,'
        + ' IDirect3DVertexDeclaration9 **declaration)',
    'HRESULT SetVertexDeclaration(IDirect3DVertexDeclaration9 *declaration)',
    'HRESULT GetVertexDeclaration(IDirect3DVertexDeclaration9 **declaration)',
    'HRESULT SetFVF(DWORD fvf)',
    'HRESULT GetFVF(DWORD *fvf)',
    'HRESULT CreateVertexShader(const DWORD *code, IDirect3DVertexShader9 **shader)',
    'HRESULT SetVertexShader(IDirect3DVertexShader9 *shader)',
    'HRESULT GetVertexShader(IDirect3DVertexShader9 **shader)',
    'HRESULT SetVertexShaderConstantF(UINT start, const float *values, UINT count)',
    'HRESULT GetVertexShaderConstantF(UINT start, float *values, UINT count)',
    'HRESULT SetVertexShaderConstantI(UINT start, const int *values, UINT count)',
    'HRESULT GetVertexShaderConstantI(UINT start, int *values, UINT count)',
    'HRESULT SetVertexShaderConstantB(UINT start, const BOOL *values, UINT count)',
    'HRESULT GetVertexShaderConstantB(UINT start, BOOL *values, UINT count)',
    'HRESULT SetStreamSource(UINT stream, IDirect3DVertexBuffer9 *buffer, UINT offset, UINT'
        + ' stride)',
    'HRESULT GetStreamSource(UINT stream, IDirect3DVertexBuffer9 **buffer, UINT *offset, UINT'
        + ' *stride)',
    'HRESULT SetStreamSourceFreq(UINT stream, UINT frequency)',
    'HRESULT GetStreamSourceFreq(UINT stream, UINT *frequency)',
    'HRESULT SetIndices(IDirect3DIndexBuffer9 *indices)',
    'HRESULT GetIndices(IDirect3DIndexBuffer9 **indices)',
    'HRESULT CreatePixelShader(const DWORD *code, IDirect3DPixelShader9 **shader)',
    'HRESULT SetPixelShader(IDirect3DPixelShader9 *shader)',
    'HRESULT GetPixelShader(IDirect3DPixelShader9 **shader)',
    'HRESULT SetPixelShaderConstantF(UINT start, const float *values, UINT count)',
    'HRESULT GetPixelShaderConstantF(UINT start, float *values, UINT count)',
    'HRESULT SetPixelShaderConstantI(UINT start, const int *values, UINT count)',
    'HRESULT GetPixelShaderConstantI(UINT start, int *values, UINT count)',
    'HRESULT SetPixelShaderConstantB(UINT start, const BOOL *values, UINT count)',
    'HRESULT GetPixelShaderConstantB(UINT start, BOOL *values, UINT count)',
    'HRESULT DrawRectPatch(UINT handle, const float *segments, const D3DRECTPATCH_INFO *info)',
    'HRESULT DrawTriPatch(UINT handle, const float *segments, const D3DTRIPATCH_INFO *info)',
    'HRESULT DeletePatch(UINT handle)',
    'HRESULT CreateQuery(D3DQUERYTYPE type, IDirect3DQuery9 **query)',
]);

/**
 * IDirect3DResource9's own slots, repeated at the front of every resource
 * interface because that is what the guest compiled against.
 */
export const IDIRECT3DRESOURCE9_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice9 **device)',
    'HRESULT SetPrivateData(REFGUID guid, const void *data, DWORD size, DWORD flags)',
    'HRESULT GetPrivateData(REFGUID guid, void *data, DWORD *size)',
    'HRESULT FreePrivateData(REFGUID guid)',
    'DWORD SetPriority(DWORD priority)',
    'DWORD GetPriority(void)',
    'void PreLoad(void)',
    'D3DRESOURCETYPE GetType(void)',
]);

/** IDirect3DBaseTexture9: a resource, then the six every texture kind shares. */
export const IDIRECT3DBASETEXTURE9_SLOTS = [
    ...IDIRECT3DRESOURCE9_SLOTS,
    ...slotsOf([
        'DWORD SetLOD(DWORD lod)',
        'DWORD GetLOD(void)',
        'DWORD GetLevelCount(void)',
        'HRESULT SetAutoGenFilterType(D3DTEXTUREFILTERTYPE filter)',
        'D3DTEXTUREFILTERTYPE GetAutoGenFilterType(void)',
        'void GenerateMipSubLevels(void)',
    ]),
];

/** IDirect3DSurface9: a resource in this version, unlike 8's, then a device context pair. */
export const IDIRECT3DSURFACE9_SLOTS = [
    ...IDIRECT3DRESOURCE9_SLOTS,
    ...slotsOf([
        'HRESULT GetContainer(REFIID riid, void **container)',
        'HRESULT GetDesc(D3DSURFACE_DESC *desc)',
        'HRESULT LockRect(D3DLOCKED_RECT *locked, const RECT *rect, DWORD flags)',
        'HRESULT UnlockRect(void)',
        'HRESULT GetDC(HDC *dc)',
        'HRESULT ReleaseDC(HDC dc)',
    ]),
];

export const IDIRECT3DTEXTURE9_SLOTS = [
    ...IDIRECT3DBASETEXTURE9_SLOTS,
    ...slotsOf([
        'HRESULT GetLevelDesc(UINT level, D3DSURFACE_DESC *desc)',
        'HRESULT GetSurfaceLevel(UINT level, IDirect3DSurface9 **surface)',
        'HRESULT LockRect(UINT level, D3DLOCKED_RECT *locked, const RECT *rect, DWORD flags)',
        'HRESULT UnlockRect(UINT level)',
        'HRESULT AddDirtyRect(const RECT *rect)',
    ]),
];

export const IDIRECT3DCUBETEXTURE9_SLOTS = [
    ...IDIRECT3DBASETEXTURE9_SLOTS,
    ...slotsOf([
        'HRESULT GetLevelDesc(UINT level, D3DSURFACE_DESC *desc)',
        'HRESULT GetCubeMapSurface(D3DCUBEMAP_FACES face, UINT level, IDirect3DSurface9 **surface)',
        'HRESULT LockRect(D3DCUBEMAP_FACES face, UINT level, D3DLOCKED_RECT *locked, const RECT'
            + ' *rect, DWORD flags)',
        'HRESULT UnlockRect(D3DCUBEMAP_FACES face, UINT level)',
        'HRESULT AddDirtyRect(D3DCUBEMAP_FACES face, const RECT *rect)',
    ]),
];

export const IDIRECT3DVOLUMETEXTURE9_SLOTS = [
    ...IDIRECT3DBASETEXTURE9_SLOTS,
    ...slotsOf([
        'HRESULT GetLevelDesc(UINT level, D3DVOLUME_DESC *desc)',
        'HRESULT GetVolumeLevel(UINT level, IDirect3DVolume9 **volume)',
        'HRESULT LockBox(UINT level, D3DLOCKED_BOX *locked, const D3DBOX *box, DWORD flags)',
        'HRESULT UnlockBox(UINT level)',
        'HRESULT AddDirtyBox(const D3DBOX *box)',
    ]),
];

/** A volume texture's level, which unlike a surface is not a resource. */
export const IDIRECT3DVOLUME9_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice9 **device)',
    'HRESULT SetPrivateData(REFGUID guid, const void *data, DWORD size, DWORD flags)',
    'HRESULT GetPrivateData(REFGUID guid, void *data, DWORD *size)',
    'HRESULT FreePrivateData(REFGUID guid)',
    'HRESULT GetContainer(REFIID riid, void **container)',
    'HRESULT GetDesc(D3DVOLUME_DESC *desc)',
    'HRESULT LockBox(D3DLOCKED_BOX *locked, const D3DBOX *box, DWORD flags)',
    'HRESULT UnlockBox(void)',
]);

export const IDIRECT3DVERTEXBUFFER9_SLOTS = [
    ...IDIRECT3DRESOURCE9_SLOTS,
    ...slotsOf([
        'HRESULT Lock(UINT offset, UINT size, void **data, DWORD flags)',
        'HRESULT Unlock(void)',
        'HRESULT GetDesc(D3DVERTEXBUFFER_DESC *desc)',
    ]),
];

export const IDIRECT3DINDEXBUFFER9_SLOTS = IDIRECT3DVERTEXBUFFER9_SLOTS;

export const IDIRECT3DSWAPCHAIN9_SLOTS = slotsOf([
    'HRESULT Present(const RECT *source, const RECT *target, HWND window, const RGNDATA *dirty,'
        + ' DWORD flags)',
    'HRESULT GetFrontBufferData(IDirect3DSurface9 *into)',
    'HRESULT GetBackBuffer(UINT index, D3DBACKBUFFER_TYPE type, IDirect3DSurface9 **surface)',
    'HRESULT GetRasterStatus(D3DRASTER_STATUS *status)',
    'HRESULT GetDisplayMode(D3DDISPLAYMODE *mode)',
    'HRESULT GetDevice(IDirect3DDevice9 **device)',
    'HRESULT GetPresentParameters(D3DPRESENT_PARAMETERS *parameters)',
]);

export const IDIRECT3DVERTEXDECLARATION9_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice9 **device)',
    'HRESULT GetDeclaration(D3DVERTEXELEMENT9 *elements, UINT *count)',
]);

/** Both shader interfaces have this shape. */
export const IDIRECT3DSHADER9_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice9 **device)',
    'HRESULT GetFunction(void *code, UINT *size)',
]);

export const IDIRECT3DSTATEBLOCK9_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice9 **device)',
    'HRESULT Capture(void)',
    'HRESULT Apply(void)',
]);

export const IDIRECT3DQUERY9_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice9 **device)',
    'D3DQUERYTYPE GetType(void)',
    'DWORD GetDataSize(void)',
    'HRESULT Issue(DWORD flags)',
    'HRESULT GetData(void *data, DWORD size, DWORD flags)',
]);
