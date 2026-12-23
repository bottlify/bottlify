/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The method order of the interfaces a DirectDraw object leads to beyond the
 * ones `vtables.js` lists: the gamma control a surface answers for, and the
 * Direct3D of DirectX 3, 5 and 6 -- the object, its devices, viewports,
 * lights, materials, texture handles, execute buffers and vertex buffers.
 *
 * The rules are that file's: every slot is listed whether anything
 * implements it or not, by its signature, in the header's order after IUnknown's three.
 *
 * Unlike DirectDraw's, these generations are not all prefixes of one list.
 * IDirect3D2 drops the first generation's Initialize, IDirect3DDevice2 drops
 * everything execute-buffer and matrix shaped, and IDirect3DDevice3 drops the
 * texture-handle swap -- so each device is written out in full.
 */

import { slotsOf } from '../../../system/signature.js';

/** IDirectDrawGammaControl: one ramp per surface, read and written whole. */
export const IDIRECTDRAWGAMMACONTROL_SLOTS = slotsOf([
    'HRESULT GetGammaRamp(DWORD flags, DDGAMMARAMP *ramp)',
    'HRESULT SetGammaRamp(DWORD flags, DDGAMMARAMP *ramp)',
]);

/** IDirect3D3. */
export const IDIRECT3D3_SLOTS = slotsOf([
    'HRESULT EnumDevices(LPD3DENUMDEVICESCALLBACK callback, void *context)',
    'HRESULT CreateLight(IDirect3DLight **light, IUnknown *outer)',
    'HRESULT CreateMaterial(IDirect3DMaterial3 **material, IUnknown *outer)',
    'HRESULT CreateViewport(IDirect3DViewport3 **viewport, IUnknown *outer)',
    'HRESULT FindDevice(D3DFINDDEVICESEARCH *search, D3DFINDDEVICERESULT *result)',
    'HRESULT CreateDevice(REFCLSID clsid, IDirectDrawSurface4 *surface, IDirect3DDevice3'
        + ' **device, IUnknown *outer)',
    'HRESULT CreateVertexBuffer(D3DVERTEXBUFFERDESC *desc, IDirect3DVertexBuffer **buffer,'
        + ' DWORD flags, IUnknown *outer)',
    'HRESULT EnumZBufferFormats(REFCLSID clsid, LPD3DENUMPIXELFORMATSCALLBACK callback, void'
        + ' *context)',
    'HRESULT EvictManagedTextures(void)',
]);

/** IDirect3D2: the third without its last three, and CreateDevice takes no outer unknown. */
export const IDIRECT3D2_SLOTS = [
    ...IDIRECT3D3_SLOTS.slice(0, 5),
    ...slotsOf([
        'HRESULT CreateDevice(REFCLSID clsid, IDirectDrawSurface *surface,'
            + ' IDirect3DDevice2 **device)',
    ]),
];

/** IDirect3D: an Initialize first, and no CreateDevice -- a device is a surface's. */
export const IDIRECT3D_SLOTS = [
    ...slotsOf(['HRESULT Initialize(REFCLSID clsid)']),
    ...IDIRECT3D3_SLOTS.slice(0, 5),
];

/** IDirect3DDevice, the execute-buffer device. */
export const IDIRECT3DDEVICE_SLOTS = slotsOf([
    'HRESULT Initialize(IDirect3D *direct3d, GUID *guid, D3DDEVICEDESC *desc)',
    'HRESULT GetCaps(D3DDEVICEDESC *hardware, D3DDEVICEDESC *software)',
    'HRESULT SwapTextureHandles(IDirect3DTexture2 *first, IDirect3DTexture2 *second)',
    'HRESULT CreateExecuteBuffer(D3DEXECUTEBUFFERDESC *desc, IDirect3DExecuteBuffer **buffer,'
        + ' IUnknown *outer)',
    'HRESULT GetStats(D3DSTATS *stats)',
    'HRESULT Execute(IDirect3DExecuteBuffer *buffer, IDirect3DViewport *viewport, DWORD flags)',
    'HRESULT AddViewport(IDirect3DViewport3 *viewport)',
    'HRESULT DeleteViewport(IDirect3DViewport3 *viewport)',
    'HRESULT NextViewport(IDirect3DViewport3 *viewport, IDirect3DViewport3 **next, DWORD flags)',
    'HRESULT Pick(IDirect3DExecuteBuffer *buffer, IDirect3DViewport *viewport, DWORD flags,'
        + ' D3DRECT *rect)',
    'HRESULT GetPickRecords(DWORD *count, D3DPICKRECORD *records)',
    'HRESULT EnumTextureFormats(LPD3DENUMPIXELFORMATSCALLBACK callback, void *context)',
    'HRESULT CreateMatrix(DWORD *handle)',
    'HRESULT SetMatrix(DWORD handle, D3DMATRIX *matrix)',
    'HRESULT GetMatrix(DWORD handle, D3DMATRIX *matrix)',
    'HRESULT DeleteMatrix(DWORD handle)',
    'HRESULT BeginScene(void)',
    'HRESULT EndScene(void)',
    'HRESULT GetDirect3D(IDirect3D3 **direct3d)',
]);

/** The DrawPrimitive half IDirect3DDevice2 and 3 share, after GetDirect3D. */
const DRAWPRIMITIVE_SLOTS = slotsOf([
    'HRESULT SetCurrentViewport(IDirect3DViewport3 *viewport)',
    'HRESULT GetCurrentViewport(IDirect3DViewport3 **viewport)',
    'HRESULT SetRenderTarget(IDirectDrawSurface4 *target, DWORD flags)',
    'HRESULT GetRenderTarget(IDirectDrawSurface4 **target)',
    'HRESULT Begin(D3DPRIMITIVETYPE type, DWORD fvf, DWORD flags)',
    'HRESULT BeginIndexed(D3DPRIMITIVETYPE type, DWORD fvf, void *vertices, DWORD count, DWORD'
        + ' flags)',
    'HRESULT Vertex(void *vertex)',
    'HRESULT Index(WORD index)',
    'HRESULT End(DWORD flags)',
    'HRESULT GetRenderState(D3DRENDERSTATETYPE state, DWORD *value)',
    'HRESULT SetRenderState(D3DRENDERSTATETYPE state, DWORD value)',
    'HRESULT GetLightState(D3DLIGHTSTATETYPE state, DWORD *value)',
    'HRESULT SetLightState(D3DLIGHTSTATETYPE state, DWORD value)',
    'HRESULT SetTransform(D3DTRANSFORMSTATETYPE state, D3DMATRIX *matrix)',
    'HRESULT GetTransform(D3DTRANSFORMSTATETYPE state, D3DMATRIX *matrix)',
    'HRESULT MultiplyTransform(D3DTRANSFORMSTATETYPE state, D3DMATRIX *matrix)',
    'HRESULT DrawPrimitive(D3DPRIMITIVETYPE type, DWORD fvf, void *vertices, DWORD count, DWORD'
        + ' flags)',
    'HRESULT DrawIndexedPrimitive(D3DPRIMITIVETYPE type, DWORD fvf, void *vertices, DWORD'
        + ' count, WORD *indices, DWORD indexCount, DWORD flags)',
    'HRESULT SetClipStatus(D3DCLIPSTATUS *status)',
    'HRESULT GetClipStatus(D3DCLIPSTATUS *status)',
]);

/** IDirect3DDevice2. */
export const IDIRECT3DDEVICE2_SLOTS = [
    ...slotsOf([
        'HRESULT GetCaps(D3DDEVICEDESC *hardware, D3DDEVICEDESC *software)',
        'HRESULT SwapTextureHandles(IDirect3DTexture2 *first, IDirect3DTexture2 *second)',
        'HRESULT GetStats(D3DSTATS *stats)',
        'HRESULT AddViewport(IDirect3DViewport3 *viewport)',
        'HRESULT DeleteViewport(IDirect3DViewport3 *viewport)',
        'HRESULT NextViewport(IDirect3DViewport3 *viewport, IDirect3DViewport3 **next, DWORD'
            + ' flags)',
        'HRESULT EnumTextureFormats(LPD3DENUMPIXELFORMATSCALLBACK callback, void *context)',
        'HRESULT BeginScene(void)',
        'HRESULT EndScene(void)',
        'HRESULT GetDirect3D(IDirect3D3 **direct3d)',
    ]),
    ...DRAWPRIMITIVE_SLOTS,
];

/** IDirect3DDevice3: no handle swap, and the vertex-buffer and texture-stage calls after. */
export const IDIRECT3DDEVICE3_SLOTS = [
    ...slotsOf([
        'HRESULT GetCaps(D3DDEVICEDESC *hardware, D3DDEVICEDESC *software)',
        'HRESULT GetStats(D3DSTATS *stats)',
        'HRESULT AddViewport(IDirect3DViewport3 *viewport)',
        'HRESULT DeleteViewport(IDirect3DViewport3 *viewport)',
        'HRESULT NextViewport(IDirect3DViewport3 *viewport, IDirect3DViewport3 **next, DWORD'
            + ' flags)',
        'HRESULT EnumTextureFormats(LPD3DENUMPIXELFORMATSCALLBACK callback, void *context)',
        'HRESULT BeginScene(void)',
        'HRESULT EndScene(void)',
        'HRESULT GetDirect3D(IDirect3D3 **direct3d)',
    ]),
    ...DRAWPRIMITIVE_SLOTS,
    ...slotsOf([
        'HRESULT DrawPrimitiveStrided(D3DPRIMITIVETYPE type, DWORD fvf,'
            + ' D3DDRAWPRIMITIVESTRIDEDDATA *data, DWORD count, DWORD flags)',
        'HRESULT DrawIndexedPrimitiveStrided(D3DPRIMITIVETYPE type, DWORD fvf,'
            + ' D3DDRAWPRIMITIVESTRIDEDDATA *data, DWORD count, WORD *indices, DWORD indexCount,'
            + ' DWORD flags)',
        'HRESULT DrawPrimitiveVB(D3DPRIMITIVETYPE type, IDirect3DVertexBuffer *buffer, DWORD'
            + ' start, DWORD count, DWORD flags)',
        'HRESULT DrawIndexedPrimitiveVB(D3DPRIMITIVETYPE type, IDirect3DVertexBuffer *buffer,'
            + ' WORD *indices, DWORD indexCount, DWORD flags)',
        'HRESULT ComputeSphereVisibility(D3DVECTOR *centres, D3DVALUE *radii, DWORD count,'
            + ' DWORD flags, DWORD *answers)',
        'HRESULT GetTexture(DWORD stage, IDirect3DTexture2 **texture)',
        'HRESULT SetTexture(DWORD stage, IDirect3DTexture2 *texture)',
        'HRESULT GetTextureStageState(DWORD stage, D3DTEXTURESTAGESTATETYPE type, DWORD *value)',
        'HRESULT SetTextureStageState(DWORD stage, D3DTEXTURESTAGESTATETYPE type, DWORD value)',
        'HRESULT ValidateDevice(DWORD *passes)',
    ]),
];

/** IDirect3DViewport3; the second generation is its first sixteen, the first its thirteen. */
export const IDIRECT3DVIEWPORT3_SLOTS = slotsOf([
    'HRESULT Initialize(IDirect3D *direct3d)',
    'HRESULT GetViewport(D3DVIEWPORT *viewport)',
    'HRESULT SetViewport(D3DVIEWPORT *viewport)',
    'HRESULT TransformVertices(DWORD count, D3DTRANSFORMDATA *data, DWORD flags, DWORD *offscreen)',
    'HRESULT LightElements(DWORD count, D3DLIGHTDATA *data)',
    'HRESULT SetBackground(DWORD material)',
    'HRESULT GetBackground(DWORD *material, BOOL *valid)',
    'HRESULT SetBackgroundDepth(IDirectDrawSurface *surface)',
    'HRESULT GetBackgroundDepth(IDirectDrawSurface **surface, BOOL *valid)',
    'HRESULT Clear(DWORD count, D3DRECT *rects, DWORD flags)',
    'HRESULT AddLight(IDirect3DLight *light)',
    'HRESULT DeleteLight(IDirect3DLight *light)',
    'HRESULT NextLight(IDirect3DLight *light, IDirect3DLight **next, DWORD flags)',
    'HRESULT GetViewport2(D3DVIEWPORT2 *viewport)',
    'HRESULT SetViewport2(D3DVIEWPORT2 *viewport)',
    'HRESULT SetBackgroundDepth2(IDirectDrawSurface4 *surface)',
    'HRESULT GetBackgroundDepth2(IDirectDrawSurface4 **surface, BOOL *valid)',
    'HRESULT Clear2(DWORD count, D3DRECT *rects, DWORD flags, D3DCOLOR colour, D3DVALUE depth,'
        + ' DWORD stencil)',
]);
export const IDIRECT3DVIEWPORT2_SLOTS = IDIRECT3DVIEWPORT3_SLOTS.slice(0, 15);
export const IDIRECT3DVIEWPORT_SLOTS = IDIRECT3DVIEWPORT3_SLOTS.slice(0, 13);

/** IDirect3DLight: one generation. */
export const IDIRECT3DLIGHT_SLOTS = slotsOf([
    'HRESULT Initialize(IDirect3D *direct3d)',
    'HRESULT SetLight(D3DLIGHT *light)',
    'HRESULT GetLight(D3DLIGHT *light)',
]);

/** IDirect3DMaterial, with the palette reservation the later two dropped. */
export const IDIRECT3DMATERIAL_SLOTS = slotsOf([
    'HRESULT Initialize(IDirect3D *direct3d)',
    'HRESULT SetMaterial(D3DMATERIAL *material)',
    'HRESULT GetMaterial(D3DMATERIAL *material)',
    'HRESULT GetHandle(IDirect3DDevice *device, DWORD *handle)',
    'HRESULT Reserve(void)',
    'HRESULT Unreserve(void)',
]);
export const IDIRECT3DMATERIAL3_SLOTS = IDIRECT3DMATERIAL_SLOTS.slice(1, 4);
export const IDIRECT3DMATERIAL2_SLOTS = IDIRECT3DMATERIAL3_SLOTS;

/** IDirect3DTexture, on a DirectDraw surface; the second generation drops Initialize and Unload. */
export const IDIRECT3DTEXTURE_SLOTS = slotsOf([
    'HRESULT Initialize(IDirect3DDevice *device, IDirectDrawSurface *surface)',
    'HRESULT GetHandle(IDirect3DDevice *device, DWORD *handle)',
    'HRESULT PaletteChanged(DWORD start, DWORD count)',
    'HRESULT Load(IDirect3DTexture *source)',
    'HRESULT Unload(void)',
]);
export const IDIRECT3DTEXTURE2_SLOTS = IDIRECT3DTEXTURE_SLOTS.slice(1, 4);

/** IDirect3DExecuteBuffer. */
export const IDIRECT3DEXECUTEBUFFER_SLOTS = slotsOf([
    'HRESULT Initialize(IDirect3DDevice *device, D3DEXECUTEBUFFERDESC *desc)',
    'HRESULT Lock(D3DEXECUTEBUFFERDESC *desc)',
    'HRESULT Unlock(void)',
    'HRESULT SetExecuteData(D3DEXECUTEDATA *data)',
    'HRESULT GetExecuteData(D3DEXECUTEDATA *data)',
    'HRESULT Validate(DWORD *offset, LPD3DVALIDATECALLBACK callback, void *context, DWORD'
        + ' reserved)',
    'HRESULT Optimize(DWORD flags)',
]);

/** IDirect3DVertexBuffer, DirectX 6's: the seventh's without ProcessVerticesStrided. */
export const IDIRECT3DVERTEXBUFFER_SLOTS = slotsOf([
    'HRESULT Lock(DWORD flags, void **data, DWORD *size)',
    'HRESULT Unlock(void)',
    'HRESULT ProcessVertices(DWORD operation, DWORD target, DWORD count, IDirect3DVertexBuffer'
        + ' *source, DWORD start, IDirect3DDevice3 *device, DWORD flags)',
    'HRESULT GetVertexBufferDesc(D3DVERTEXBUFFERDESC *desc)',
    'HRESULT Optimize(IDirect3DDevice3 *device, DWORD flags)',
]);
