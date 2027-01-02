/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The method order of every interface published here.
 *
 * This file is declarations and nothing else, because the order *is* the
 * interface: a program does not call a method by name, it calls slot fourteen,
 * and if slot fourteen is the wrong method it gets called with the wrong
 * arguments and returns the wrong thing. Nothing about that reads as an error.
 * It reads as a picture that is subtly wrong, several thousand instructions
 * later, in a place with no connection to here.
 *
 * So two rules hold throughout, and both are enforced by the tests beside this:
 *
 * - **Every slot is listed, including the ones nothing implements.** A method
 *   with no implementation answers E_NOTIMPL, which is a documented reply a
 *   program handles; a method left *out* shifts every method after it up one
 *   and breaks all of them. Completeness here matters more than coverage.
 * - **A method is its signature**, from which its argument bytes and what each argument is
 *   are read (`slotsOf`). COM is stdcall, the callee popping everything: a miscount does not
 *   return a wrong value, it returns to a wrong address.
 */

import { slotsOf } from '../../../system/signature.js';

/** The methods whose promise another thread or the display's clock settles, the frame's holder:
 * the run loop looks for no answer of theirs in microtasks. */
const ANSWERED_ELSEWHERE = new Set(['Present', 'PresentEx', 'Present1']);

/** The methods that go down through the runtime into the driver on Windows, on the caller's
 * stack: what makes an object, and what asks the card about a state. None is a call a frame is
 * made of. */
const USES_STACK = /^(?:Create|ValidateDevice$)/;

/**
 * Builds a descriptor from an interface's slots, its signatures' (`slotsOf`).
 *
 * A method may answer with a promise instead of a number: a call into the
 * guest is asynchronous, and the bridge suspends the caller on the promise.
 *
 * @param {string} id
 * @param {readonly [name: string, words: number, sig: string][]} slots
 * @param {Record<string, (target: any, args: number[]) => number | Promise<number>>} [implemented]
 * @param {Record<string, (builder: { trap: number }) => number>} [guests]
 *        Methods that run in the guest, by name; each answers the address of
 *        its code, built with the method's own trap to fall back to.
 * @param {(target: any, pointers: Iterable<number>) => void} [released]
 *        Told when the program lets go of an object's last reference, before
 *        its pointers stop naming it.
 * @param {Record<string, (call: number[]) => number | undefined>} [inPlace]  What a
 *     call the host makes from driven steps is answered with in place, by method:
 *     a device's setters, their records written into its ring (`appendCommand`).
 * @returns {import('./com.js').InterfaceDescriptor}
 */
export function describe(id, slots, implemented = {}, guests = {}, released = undefined,
    inPlace = undefined)
{
    return {
        id,
        released,
        methods: slots.map(([name, , sig])=>({
            name,
            sig,
            // A method that runs in the guest: its builder is handed the
            // method's own trap to fall back to, and answers the slot.
            guest: guests[name],
            // A call the host makes to it from driven steps is answered by
            // its handler in place (`answerInPlace`).
            inPlace: inPlace?.[name],
            // The descriptor's own type says a number; a promise is what the
            // bridge suspends on, and it passes through the adapter untouched.
            invoke: /** @type {any} */ (implemented[name]),
            answeredElsewhere: ANSWERED_ELSEWHERE.has(name),
            usesStack: USES_STACK.test(name),
        })),
    };
}

/** IDirect3D7, after IUnknown's three. */
export const IDIRECT3D7_SLOTS = slotsOf([
    'HRESULT EnumDevices(LPD3DENUMDEVICESCALLBACK7 callback, void *context)',
    'HRESULT CreateDevice(REFCLSID clsid, IDirectDrawSurface7 *surface, IDirect3DDevice7 **device)',
    'HRESULT CreateVertexBuffer(D3DVERTEXBUFFERDESC *desc, IDirect3DVertexBuffer7 **buffer,'
        + ' DWORD flags)',
    'HRESULT EnumZBufferFormats(REFCLSID clsid, LPD3DENUMPIXELFORMATSCALLBACK callback, void'
        + ' *context)',
    'HRESULT EvictManagedTextures(void)',
]);

/**
 * IDirect3DDevice7, after IUnknown's three.
 *
 * Forty-six slots. The two that read wrongly when transcribed: SetViewport,
 * MultiplyTransform and GetViewport sit in that order, with the multiply
 * between the pair; and GetTexture precedes SetTexture, as it does in D3D8.
 */
export const IDIRECT3DDEVICE7_SLOTS = slotsOf([
    'HRESULT GetCaps(D3DDEVICEDESC7 *desc)',
    'HRESULT EnumTextureFormats(LPD3DENUMPIXELFORMATSCALLBACK callback, void *context)',
    'HRESULT BeginScene(void)',
    'HRESULT EndScene(void)',
    'HRESULT GetDirect3D(IDirect3D7 **direct3d)',
    'HRESULT SetRenderTarget(IDirectDrawSurface7 *target, DWORD flags)',
    'HRESULT GetRenderTarget(IDirectDrawSurface7 **target)',
    'HRESULT Clear(DWORD count, D3DRECT *rects, DWORD flags, D3DCOLOR colour, D3DVALUE depth,'
        + ' DWORD stencil)',
    'HRESULT SetTransform(D3DTRANSFORMSTATETYPE state, D3DMATRIX *matrix)',
    'HRESULT GetTransform(D3DTRANSFORMSTATETYPE state, D3DMATRIX *matrix)',
    'HRESULT SetViewport(D3DVIEWPORT7 *viewport)',
    'HRESULT MultiplyTransform(D3DTRANSFORMSTATETYPE state, D3DMATRIX *matrix)',
    'HRESULT GetViewport(D3DVIEWPORT7 *viewport)',
    'HRESULT SetMaterial(D3DMATERIAL7 *material)',
    'HRESULT GetMaterial(D3DMATERIAL7 *material)',
    'HRESULT SetLight(DWORD index, D3DLIGHT7 *light)',
    'HRESULT GetLight(DWORD index, D3DLIGHT7 *light)',
    'HRESULT SetRenderState(D3DRENDERSTATETYPE state, DWORD value)',
    'HRESULT GetRenderState(D3DRENDERSTATETYPE state, DWORD *value)',
    'HRESULT BeginStateBlock(void)',
    'HRESULT EndStateBlock(DWORD *token)',
    'HRESULT PreLoad(IDirectDrawSurface7 *texture)',
    'HRESULT DrawPrimitive(D3DPRIMITIVETYPE type, DWORD fvf, void *vertices, DWORD count, DWORD'
        + ' flags)',
    'HRESULT DrawIndexedPrimitive(D3DPRIMITIVETYPE type, DWORD fvf, void *vertices, DWORD'
        + ' count, WORD *indices, DWORD indexCount, DWORD flags)',
    'HRESULT SetClipStatus(D3DCLIPSTATUS *status)',
    'HRESULT GetClipStatus(D3DCLIPSTATUS *status)',
    'HRESULT DrawPrimitiveStrided(D3DPRIMITIVETYPE type, DWORD fvf, D3DDRAWPRIMITIVESTRIDEDDATA'
        + ' *data, DWORD count, DWORD flags)',
    'HRESULT DrawIndexedPrimitiveStrided(D3DPRIMITIVETYPE type, DWORD fvf,'
        + ' D3DDRAWPRIMITIVESTRIDEDDATA *data, DWORD count, WORD *indices, DWORD indexCount, DWORD'
        + ' flags)',
    'HRESULT DrawPrimitiveVB(D3DPRIMITIVETYPE type, IDirect3DVertexBuffer7 *buffer, DWORD'
        + ' start, DWORD count, DWORD flags)',
    'HRESULT DrawIndexedPrimitiveVB(D3DPRIMITIVETYPE type, IDirect3DVertexBuffer7 *buffer,'
        + ' DWORD start, DWORD count, WORD *indices, DWORD indexCount, DWORD flags)',
    'HRESULT ComputeSphereVisibility(D3DVECTOR *centres, D3DVALUE *radii, DWORD count, DWORD'
        + ' flags, DWORD *answers)',
    'HRESULT GetTexture(DWORD stage, IDirectDrawSurface7 **texture)',
    'HRESULT SetTexture(DWORD stage, IDirectDrawSurface7 *texture)',
    'HRESULT GetTextureStageState(DWORD stage, D3DTEXTURESTAGESTATETYPE type, DWORD *value)',
    'HRESULT SetTextureStageState(DWORD stage, D3DTEXTURESTAGESTATETYPE type, DWORD value)',
    'HRESULT ValidateDevice(DWORD *passes)',
    'HRESULT ApplyStateBlock(DWORD token)',
    'HRESULT CaptureStateBlock(DWORD token)',
    'HRESULT DeleteStateBlock(DWORD token)',
    'HRESULT CreateStateBlock(D3DSTATEBLOCKTYPE type, DWORD *token)',
    'HRESULT Load(IDirectDrawSurface7 *target, POINT *point, IDirectDrawSurface7 *source, RECT'
        + ' *rect, DWORD flags)',
    'HRESULT LightEnable(DWORD index, BOOL enable)',
    'HRESULT GetLightEnable(DWORD index, BOOL *enable)',
    'HRESULT SetClipPlane(DWORD index, D3DVALUE *plane)',
    'HRESULT GetClipPlane(DWORD index, D3DVALUE *plane)',
    'HRESULT GetInfo(DWORD id, void *information, DWORD size)',
]);

/** IDirect3DVertexBuffer7, after IUnknown's three. */
export const IDIRECT3DVERTEXBUFFER7_SLOTS = slotsOf([
    'HRESULT Lock(DWORD flags, void **data, DWORD *size)',
    'HRESULT Unlock(void)',
    'HRESULT ProcessVertices(DWORD operation, DWORD target, DWORD count, IDirect3DVertexBuffer7'
        + ' *source, DWORD start, IDirect3DDevice7 *device, DWORD flags)',
    'HRESULT GetVertexBufferDesc(D3DVERTEXBUFFERDESC *desc)',
    'HRESULT Optimize(IDirect3DDevice7 *device, DWORD flags)',
    'HRESULT ProcessVerticesStrided(DWORD operation, DWORD target, DWORD count,'
        + ' D3DDRAWPRIMITIVESTRIDEDDATA *data, DWORD fvf, IDirect3DDevice7 *device, DWORD flags)',
]);

/**
 * IDirect3D8, after IUnknown's three.
 *
 * The last of these is the one that matters: CreateDevice is how a program
 * gets everything else.
 */
export const IDIRECT3D8_SLOTS = slotsOf([
    'HRESULT RegisterSoftwareDevice(void *initialize)',
    'UINT GetAdapterCount(void)',
    'HRESULT GetAdapterIdentifier(UINT adapter, DWORD flags, D3DADAPTER_IDENTIFIER8 *identifier)',
    'UINT GetAdapterModeCount(UINT adapter)',
    'HRESULT EnumAdapterModes(UINT adapter, UINT index, D3DDISPLAYMODE *mode)',
    'HRESULT GetAdapterDisplayMode(UINT adapter, D3DDISPLAYMODE *mode)',
    'HRESULT CheckDeviceType(UINT adapter, D3DDEVTYPE type, D3DFORMAT display, D3DFORMAT'
        + ' backBuffer, BOOL windowed)',
    'HRESULT CheckDeviceFormat(UINT adapter, D3DDEVTYPE type, D3DFORMAT display, DWORD usage,'
        + ' D3DRESOURCETYPE resource, D3DFORMAT format)',
    'HRESULT CheckDeviceMultiSampleType(UINT adapter, D3DDEVTYPE type, D3DFORMAT format, BOOL'
        + ' windowed, D3DMULTISAMPLE_TYPE samples)',
    'HRESULT CheckDepthStencilMatch(UINT adapter, D3DDEVTYPE type, D3DFORMAT display, D3DFORMAT'
        + ' target, D3DFORMAT depth)',
    'HRESULT GetDeviceCaps(UINT adapter, D3DDEVTYPE type, D3DCAPS8 *caps)',
    'HMONITOR GetAdapterMonitor(UINT adapter)',
    'HRESULT CreateDevice(UINT adapter, D3DDEVTYPE type, HWND focus, DWORD behaviour,'
        + ' D3DPRESENT_PARAMETERS *parameters, IDirect3DDevice8 **device)',
]);

/**
 * IDirect3DDevice8, after IUnknown's three.
 *
 * Ninety-four slots, and the two worth watching when checking this against a
 * header are that GetTexture precedes SetTexture -- the opposite way round from
 * every other pair here -- and that the state-block calls sit between the
 * render states and the texture stages rather than at the end.
 */
export const IDIRECT3DDEVICE8_SLOTS = slotsOf([
    'HRESULT TestCooperativeLevel(void)',
    'UINT GetAvailableTextureMem(void)',
    'HRESULT ResourceManagerDiscardBytes(DWORD bytes)',
    'HRESULT GetDirect3D(IDirect3D8 **direct3d)',
    'HRESULT GetDeviceCaps(D3DCAPS8 *caps)',
    'HRESULT GetDisplayMode(D3DDISPLAYMODE *mode)',
    'HRESULT GetCreationParameters(D3DDEVICE_CREATION_PARAMETERS *parameters)',
    'HRESULT SetCursorProperties(UINT x, UINT y, IDirect3DSurface8 *bitmap)',
    'void SetCursorPosition(UINT x, UINT y, DWORD flags)',
    'BOOL ShowCursor(BOOL show)',
    'HRESULT CreateAdditionalSwapChain(D3DPRESENT_PARAMETERS *parameters, IDirect3DSwapChain8'
        + ' **chain)',
    'HRESULT Reset(D3DPRESENT_PARAMETERS *parameters)',
    'HRESULT Present(const RECT *source, const RECT *target, HWND window, const RGNDATA *dirty)',
    'HRESULT GetBackBuffer(UINT index, D3DBACKBUFFER_TYPE type, IDirect3DSurface8 **surface)',
    'HRESULT GetRasterStatus(D3DRASTER_STATUS *status)',
    'void SetGammaRamp(DWORD flags, const D3DGAMMARAMP *ramp)',
    'void GetGammaRamp(D3DGAMMARAMP *ramp)',
    'HRESULT CreateTexture(UINT width, UINT height, UINT levels, DWORD usage, D3DFORMAT format,'
        + ' D3DPOOL pool, IDirect3DTexture8 **texture)',
    'HRESULT CreateVolumeTexture(UINT width, UINT height, UINT depth, UINT levels, DWORD usage,'
        + ' D3DFORMAT format, D3DPOOL pool, IDirect3DVolumeTexture8 **texture)',
    'HRESULT CreateCubeTexture(UINT edge, UINT levels, DWORD usage, D3DFORMAT format, D3DPOOL'
        + ' pool, IDirect3DCubeTexture8 **texture)',
    'HRESULT CreateVertexBuffer(UINT length, DWORD usage, DWORD fvf, D3DPOOL pool,'
        + ' IDirect3DVertexBuffer8 **buffer)',
    'HRESULT CreateIndexBuffer(UINT length, DWORD usage, D3DFORMAT format, D3DPOOL pool,'
        + ' IDirect3DIndexBuffer8 **buffer)',
    'HRESULT CreateRenderTarget(UINT width, UINT height, D3DFORMAT format, D3DMULTISAMPLE_TYPE'
        + ' samples, BOOL lockable, IDirect3DSurface8 **surface)',
    'HRESULT CreateDepthStencilSurface(UINT width, UINT height, D3DFORMAT format,'
        + ' D3DMULTISAMPLE_TYPE samples, IDirect3DSurface8 **surface)',
    'HRESULT CreateImageSurface(UINT width, UINT height, D3DFORMAT format, IDirect3DSurface8'
        + ' **surface)',
    'HRESULT CopyRects(IDirect3DSurface8 *source, const RECT *rects, UINT count,'
        + ' IDirect3DSurface8 *target, const POINT *points)',
    'HRESULT UpdateTexture(IDirect3DBaseTexture8 *source, IDirect3DBaseTexture8 *target)',
    'HRESULT GetFrontBuffer(IDirect3DSurface8 *target)',
    'HRESULT SetRenderTarget(IDirect3DSurface8 *target, IDirect3DSurface8 *depth)',
    'HRESULT GetRenderTarget(IDirect3DSurface8 **target)',
    'HRESULT GetDepthStencilSurface(IDirect3DSurface8 **depth)',
    'HRESULT BeginScene(void)',
    'HRESULT EndScene(void)',
    'HRESULT Clear(DWORD count, const D3DRECT *rects, DWORD flags, D3DCOLOR colour, float'
        + ' depth, DWORD stencil)',
    'HRESULT SetTransform(D3DTRANSFORMSTATETYPE state, const D3DMATRIX *matrix)',
    'HRESULT GetTransform(D3DTRANSFORMSTATETYPE state, D3DMATRIX *matrix)',
    'HRESULT MultiplyTransform(D3DTRANSFORMSTATETYPE state, const D3DMATRIX *matrix)',
    'HRESULT SetViewport(const D3DVIEWPORT8 *viewport)',
    'HRESULT GetViewport(D3DVIEWPORT8 *viewport)',
    'HRESULT SetMaterial(const D3DMATERIAL8 *material)',
    'HRESULT GetMaterial(D3DMATERIAL8 *material)',
    'HRESULT SetLight(DWORD index, const D3DLIGHT8 *light)',
    'HRESULT GetLight(DWORD index, D3DLIGHT8 *light)',
    'HRESULT LightEnable(DWORD index, BOOL enable)',
    'HRESULT GetLightEnable(DWORD index, BOOL *enable)',
    'HRESULT SetClipPlane(DWORD index, const float *plane)',
    'HRESULT GetClipPlane(DWORD index, float *plane)',
    'HRESULT SetRenderState(D3DRENDERSTATETYPE state, DWORD value)',
    'HRESULT GetRenderState(D3DRENDERSTATETYPE state, DWORD *value)',
    'HRESULT BeginStateBlock(void)',
    'HRESULT EndStateBlock(DWORD *token)',
    'HRESULT ApplyStateBlock(DWORD token)',
    'HRESULT CaptureStateBlock(DWORD token)',
    'HRESULT DeleteStateBlock(DWORD token)',
    'HRESULT CreateStateBlock(D3DSTATEBLOCKTYPE type, DWORD *token)',
    'HRESULT SetClipStatus(const D3DCLIPSTATUS8 *status)',
    'HRESULT GetClipStatus(D3DCLIPSTATUS8 *status)',
    'HRESULT GetTexture(DWORD stage, IDirect3DBaseTexture8 **texture)',
    'HRESULT SetTexture(DWORD stage, IDirect3DBaseTexture8 *texture)',
    'HRESULT GetTextureStageState(DWORD stage, D3DTEXTURESTAGESTATETYPE type, DWORD *value)',
    'HRESULT SetTextureStageState(DWORD stage, D3DTEXTURESTAGESTATETYPE type, DWORD value)',
    'HRESULT ValidateDevice(DWORD *passes)',
    'HRESULT GetInfo(DWORD id, void *information, DWORD size)',
    'HRESULT SetPaletteEntries(UINT number, const PALETTEENTRY *entries)',
    'HRESULT GetPaletteEntries(UINT number, PALETTEENTRY *entries)',
    'HRESULT SetCurrentTexturePalette(UINT number)',
    'HRESULT GetCurrentTexturePalette(UINT *number)',
    'HRESULT DrawPrimitive(D3DPRIMITIVETYPE type, UINT start, UINT count)',
    'HRESULT DrawIndexedPrimitive(D3DPRIMITIVETYPE type, UINT lowest, UINT vertices, UINT'
        + ' start, UINT count)',
    'HRESULT DrawPrimitiveUP(D3DPRIMITIVETYPE type, UINT count, const void *vertices, UINT stride)',
    'HRESULT DrawIndexedPrimitiveUP(D3DPRIMITIVETYPE type, UINT lowest, UINT range, UINT count,'
        + ' const void *indices, D3DFORMAT format, const void *vertices, UINT stride)',
    'HRESULT ProcessVertices(UINT start, UINT target, UINT count, IDirect3DVertexBuffer8'
        + ' *buffer, DWORD flags)',
    'HRESULT CreateVertexShader(const DWORD *declaration, const DWORD *code, DWORD *shader,'
        + ' DWORD usage)',
    'HRESULT SetVertexShader(DWORD shader)',
    'HRESULT GetVertexShader(DWORD *shader)',
    'HRESULT DeleteVertexShader(DWORD shader)',
    'HRESULT SetVertexShaderConstant(DWORD start, const void *data, DWORD count)',
    'HRESULT GetVertexShaderConstant(DWORD start, void *data, DWORD count)',
    'HRESULT GetVertexShaderDeclaration(DWORD shader, void *data, DWORD *size)',
    'HRESULT GetVertexShaderFunction(DWORD shader, void *data, DWORD *size)',
    'HRESULT SetStreamSource(UINT stream, IDirect3DVertexBuffer8 *buffer, UINT stride)',
    'HRESULT GetStreamSource(UINT stream, IDirect3DVertexBuffer8 **buffer, UINT *stride)',
    'HRESULT SetIndices(IDirect3DIndexBuffer8 *buffer, UINT base)',
    'HRESULT GetIndices(IDirect3DIndexBuffer8 **buffer, UINT *base)',
    'HRESULT CreatePixelShader(const DWORD *code, DWORD *shader)',
    'HRESULT SetPixelShader(DWORD shader)',
    'HRESULT GetPixelShader(DWORD *shader)',
    'HRESULT DeletePixelShader(DWORD shader)',
    'HRESULT SetPixelShaderConstant(DWORD start, const void *data, DWORD count)',
    'HRESULT GetPixelShaderConstant(DWORD start, void *data, DWORD count)',
    'HRESULT GetPixelShaderFunction(DWORD shader, void *data, DWORD *size)',
    'HRESULT DrawRectPatch(UINT handle, const float *segments, const D3DRECTPATCH_INFO *info)',
    'HRESULT DrawTriPatch(UINT handle, const float *segments, const D3DTRIPATCH_INFO *info)',
    'HRESULT DeletePatch(UINT handle)',
]);

/**
 * IDirect3DResource8's own slots, which every resource interface repeats at the
 * front of its own list. A derived interface names its base's methods again
 * because that is what the guest compiled against.
 */
export const IDIRECT3DRESOURCE8_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice8 **device)',
    'HRESULT SetPrivateData(REFGUID guid, const void *data, DWORD size, DWORD flags)',
    'HRESULT GetPrivateData(REFGUID guid, void *data, DWORD *size)',
    'HRESULT FreePrivateData(REFGUID guid)',
    'DWORD SetPriority(DWORD priority)',
    'DWORD GetPriority(void)',
    'void PreLoad(void)',
    'D3DRESOURCETYPE GetType(void)',
]);

/** IDirect3DBaseTexture8: a resource, then the three every texture kind shares. */
export const IDIRECT3DBASETEXTURE8_SLOTS = [
    ...IDIRECT3DRESOURCE8_SLOTS,
    ...slotsOf([
        'DWORD SetLOD(DWORD level)',
        'DWORD GetLOD(void)',
        'DWORD GetLevelCount(void)',
    ]),
];

/** IDirect3DSurface8. Not a resource: it has its own short list. */
export const IDIRECT3DSURFACE8_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice8 **device)',
    'HRESULT SetPrivateData(REFGUID guid, const void *data, DWORD size, DWORD flags)',
    'HRESULT GetPrivateData(REFGUID guid, void *data, DWORD *size)',
    'HRESULT FreePrivateData(REFGUID guid)',
    'HRESULT GetContainer(REFIID riid, void **container)',
    'HRESULT GetDesc(D3DSURFACE_DESC *desc)',
    'HRESULT LockRect(D3DLOCKED_RECT *locked, const RECT *rect, DWORD flags)',
    'HRESULT UnlockRect(void)',
]);

/** IDirect3DTexture8: a resource, then the base-texture three, then its own. */
export const IDIRECT3DTEXTURE8_SLOTS = [
    ...IDIRECT3DBASETEXTURE8_SLOTS,
    ...slotsOf([
        'HRESULT GetLevelDesc(UINT level, D3DSURFACE_DESC *desc)',
        'HRESULT GetSurfaceLevel(UINT level, IDirect3DSurface8 **surface)',
        'HRESULT LockRect(UINT level, D3DLOCKED_RECT *locked, const RECT *rect, DWORD flags)',
        'HRESULT UnlockRect(UINT level)',
        'HRESULT AddDirtyRect(const RECT *rect)',
    ]),
];

/**
 * IDirect3DCubeTexture8: the base texture, then its own five, each naming the
 * face before the level.
 */
export const IDIRECT3DCUBETEXTURE8_SLOTS = [
    ...IDIRECT3DBASETEXTURE8_SLOTS,
    ...slotsOf([
        'HRESULT GetLevelDesc(UINT level, D3DSURFACE_DESC *desc)',
        'HRESULT GetCubeMapSurface(D3DCUBEMAP_FACES face, UINT level, IDirect3DSurface8 **surface)',
        'HRESULT LockRect(D3DCUBEMAP_FACES face, UINT level, D3DLOCKED_RECT *locked, const RECT'
            + ' *rect, DWORD flags)',
        'HRESULT UnlockRect(D3DCUBEMAP_FACES face, UINT level)',
        'HRESULT AddDirtyRect(D3DCUBEMAP_FACES face, const RECT *rect)',
    ]),
];

/** IDirect3DVolumeTexture8: the base texture, then its own five over boxes. */
export const IDIRECT3DVOLUMETEXTURE8_SLOTS = [
    ...IDIRECT3DBASETEXTURE8_SLOTS,
    ...slotsOf([
        'HRESULT GetLevelDesc(UINT level, D3DVOLUME_DESC *desc)',
        'HRESULT GetVolumeLevel(UINT level, IDirect3DVolume8 **volume)',
        'HRESULT LockBox(UINT level, D3DLOCKED_BOX *locked, const D3DBOX *box, DWORD flags)',
        'HRESULT UnlockBox(UINT level)',
        'HRESULT AddDirtyBox(const D3DBOX *box)',
    ]),
];

/**
 * IDirect3DSwapChain8, which after IUnknown has two methods: Present with the
 * device's four arguments, and GetBackBuffer.
 */
export const IDIRECT3DSWAPCHAIN8_SLOTS = slotsOf([
    'HRESULT Present(const RECT *source, const RECT *target, HWND window, const RGNDATA *dirty)',
    'HRESULT GetBackBuffer(UINT index, D3DBACKBUFFER_TYPE type, IDirect3DSurface8 **surface)',
]);

/**
 * IDirect3DVolume8, a level of a volume texture. Not a resource: it has no
 * priority, no preload and no type, as a surface has none.
 */
export const IDIRECT3DVOLUME8_SLOTS = slotsOf([
    'HRESULT GetDevice(IDirect3DDevice8 **device)',
    'HRESULT SetPrivateData(REFGUID guid, const void *data, DWORD size, DWORD flags)',
    'HRESULT GetPrivateData(REFGUID guid, void *data, DWORD *size)',
    'HRESULT FreePrivateData(REFGUID guid)',
    'HRESULT GetContainer(REFIID riid, void **container)',
    'HRESULT GetDesc(D3DVOLUME_DESC *desc)',
    'HRESULT LockBox(D3DLOCKED_BOX *locked, const D3DBOX *box, DWORD flags)',
    'HRESULT UnlockBox(void)',
]);

/** IDirect3DVertexBuffer8. */
export const IDIRECT3DVERTEXBUFFER8_SLOTS = [
    ...IDIRECT3DRESOURCE8_SLOTS,
    ...slotsOf([
        'HRESULT Lock(UINT offset, UINT size, BYTE **data, DWORD flags)',
        'HRESULT Unlock(void)',
        'HRESULT GetDesc(D3DVERTEXBUFFER_DESC *desc)',
    ]),
];

/** IDirect3DIndexBuffer8, which is the vertex buffer's shape exactly. */
export const IDIRECT3DINDEXBUFFER8_SLOTS = IDIRECT3DVERTEXBUFFER8_SLOTS;

/**
 * IDirectDraw7, after IUnknown's three.
 *
 * The four DirectDraw generations are prefixes of one list: each newer one
 * appends and never reorders, which is what makes the older tables slices of
 * this one. The single exception is SetDisplayMode, which the first generation
 * declares with three arguments and every later one with five -- so the first
 * generation's table is a slice with one entry replaced, not a slice.
 */
export const IDIRECTDRAW7_SLOTS = slotsOf([
    'HRESULT Compact(void)',
    'HRESULT CreateClipper(DWORD flags, IDirectDrawClipper **clipper, IUnknown *outer)',
    'HRESULT CreatePalette(DWORD flags, PALETTEENTRY *entries, IDirectDrawPalette **palette,'
        + ' IUnknown *outer)',
    'HRESULT CreateSurface(DDSURFACEDESC2 *desc, IDirectDrawSurface7 **surface, IUnknown *outer)',
    'HRESULT DuplicateSurface(IDirectDrawSurface7 *source, IDirectDrawSurface7 **surface)',
    'HRESULT EnumDisplayModes(DWORD flags, DDSURFACEDESC2 *desc, void *context,'
        + ' LPDDENUMMODESCALLBACK2 callback)',
    'HRESULT EnumSurfaces(DWORD flags, DDSURFACEDESC2 *desc, void *context,'
        + ' LPDDENUMSURFACESCALLBACK7 callback)',
    'HRESULT FlipToGDISurface(void)',
    'HRESULT GetCaps(DDCAPS *driver, DDCAPS *emulation)',
    'HRESULT GetDisplayMode(DDSURFACEDESC2 *desc)',
    'HRESULT GetFourCCCodes(DWORD *count, DWORD *codes)',
    'HRESULT GetGDISurface(IDirectDrawSurface7 **surface)',
    'HRESULT GetMonitorFrequency(DWORD *frequency)',
    'HRESULT GetScanLine(DWORD *line)',
    'HRESULT GetVerticalBlankStatus(BOOL *blank)',
    'HRESULT Initialize(GUID *guid)',
    'HRESULT RestoreDisplayMode(void)',
    'HRESULT SetCooperativeLevel(HWND window, DWORD flags)',
    'HRESULT SetDisplayMode(DWORD width, DWORD height, DWORD bits, DWORD refresh, DWORD flags)',
    'HRESULT WaitForVerticalBlank(DWORD flags, HANDLE event)',
    'HRESULT GetAvailableVidMem(DDSCAPS2 *caps, DWORD *total, DWORD *free)',
    'HRESULT GetSurfaceFromDC(HDC dc, IDirectDrawSurface7 **surface)',
    'HRESULT RestoreAllSurfaces(void)',
    'HRESULT TestCooperativeLevel(void)',
    'HRESULT GetDeviceIdentifier(DDDEVICEIDENTIFIER2 *identifier, DWORD flags)',
    'HRESULT StartModeTest(SIZE *modes, DWORD count, DWORD flags)',
    'HRESULT EvaluateMode(DWORD flags, DWORD *seconds)',
]);

/** IDirectDraw4: everything up to and including GetDeviceIdentifier. */
export const IDIRECTDRAW4_SLOTS = IDIRECTDRAW7_SLOTS.slice(0, 25);

/** IDirectDraw2: through GetAvailableVidMem. */
export const IDIRECTDRAW2_SLOTS = IDIRECTDRAW7_SLOTS.slice(0, 21);

/** IDirectDraw: through WaitForVerticalBlank, with the three-argument SetDisplayMode. */
export const IDIRECTDRAW_SLOTS = [
    ...IDIRECTDRAW7_SLOTS.slice(0, 18),
    ...slotsOf(['HRESULT SetDisplayMode(DWORD width, DWORD height, DWORD bits)']),
    ...IDIRECTDRAW7_SLOTS.slice(19, 20),
];

/**
 * IDirectDrawSurface7, after IUnknown's three.
 *
 * As with the ddraw object, the earlier surface generations are prefixes:
 * the first ends at UpdateOverlayZOrder, the second adds the three through
 * PageUnlock, the third SetSurfaceDesc, the fourth the private-data and
 * uniqueness five, and the seventh the priority and LOD four. What the
 * prefixes do not say is that the fourth generation onward takes the larger
 * surface descriptor in Lock and GetSurfaceDesc; that is the seam's to know.
 *
 * The Blt family sits in the middle and the order within it is alphabetical by
 * accident rather than design -- Blt, BltBatch, BltFast -- which is the sort of
 * thing worth noting because it looks like a transcription slip and is not.
 */
export const IDIRECTDRAWSURFACE7_SLOTS = slotsOf([
    'HRESULT AddAttachedSurface(IDirectDrawSurface7 *surface)',
    'HRESULT AddOverlayDirtyRect(RECT *rect)',
    'HRESULT Blt(RECT *target, IDirectDrawSurface7 *source, RECT *rect, DWORD flags, DDBLTFX'
        + ' *effects)',
    'HRESULT BltBatch(DDBLTBATCH *batch, DWORD count, DWORD flags)',
    'HRESULT BltFast(DWORD x, DWORD y, IDirectDrawSurface7 *source, RECT *rect, DWORD flags)',
    'HRESULT DeleteAttachedSurface(DWORD flags, IDirectDrawSurface7 *surface)',
    'HRESULT EnumAttachedSurfaces(void *context, LPDDENUMSURFACESCALLBACK7 callback)',
    'HRESULT EnumOverlayZOrders(DWORD flags, void *context, LPDDENUMSURFACESCALLBACK7 callback)',
    'HRESULT Flip(IDirectDrawSurface7 *target, DWORD flags)',
    'HRESULT GetAttachedSurface(DDSCAPS2 *caps, IDirectDrawSurface7 **surface)',
    'HRESULT GetBltStatus(DWORD flags)',
    'HRESULT GetCaps(DDSCAPS2 *caps)',
    'HRESULT GetClipper(IDirectDrawClipper **clipper)',
    'HRESULT GetColorKey(DWORD flags, DDCOLORKEY *key)',
    'HRESULT GetDC(HDC *dc)',
    'HRESULT GetFlipStatus(DWORD flags)',
    'HRESULT GetOverlayPosition(LONG *x, LONG *y)',
    'HRESULT GetPalette(IDirectDrawPalette **palette)',
    'HRESULT GetPixelFormat(DDPIXELFORMAT *format)',
    'HRESULT GetSurfaceDesc(DDSURFACEDESC2 *desc)',
    'HRESULT Initialize(IDirectDraw *directDraw, DDSURFACEDESC2 *desc)',
    'HRESULT IsLost(void)',
    'HRESULT Lock(RECT *rect, DDSURFACEDESC2 *desc, DWORD flags, HANDLE event)',
    'HRESULT ReleaseDC(HDC dc)',
    'HRESULT Restore(void)',
    'HRESULT SetClipper(IDirectDrawClipper *clipper)',
    'HRESULT SetColorKey(DWORD flags, DDCOLORKEY *key)',
    'HRESULT SetOverlayPosition(LONG x, LONG y)',
    'HRESULT SetPalette(IDirectDrawPalette *palette)',
    'HRESULT Unlock(void *rect)',
    'HRESULT UpdateOverlay(RECT *source, IDirectDrawSurface7 *surface, RECT *target, DWORD'
        + ' flags, DDOVERLAYFX *effects)',
    'HRESULT UpdateOverlayDisplay(DWORD flags)',
    'HRESULT UpdateOverlayZOrder(DWORD flags, IDirectDrawSurface7 *reference)',
    'HRESULT GetDDInterface(void **directDraw)',
    'HRESULT PageLock(DWORD flags)',
    'HRESULT PageUnlock(DWORD flags)',
    'HRESULT SetSurfaceDesc(DDSURFACEDESC2 *desc, DWORD flags)',
    'HRESULT SetPrivateData(REFGUID guid, void *data, DWORD size, DWORD flags)',
    'HRESULT GetPrivateData(REFGUID guid, void *data, DWORD *size)',
    'HRESULT FreePrivateData(REFGUID guid)',
    'HRESULT GetUniquenessValue(DWORD *value)',
    'HRESULT ChangeUniquenessValue(void)',
    'HRESULT SetPriority(DWORD priority)',
    'HRESULT GetPriority(DWORD *priority)',
    'HRESULT SetLOD(DWORD level)',
    'HRESULT GetLOD(DWORD *level)',
]);

export const IDIRECTDRAWSURFACE4_SLOTS = IDIRECTDRAWSURFACE7_SLOTS.slice(0, 42);
export const IDIRECTDRAWSURFACE3_SLOTS = IDIRECTDRAWSURFACE7_SLOTS.slice(0, 37);
export const IDIRECTDRAWSURFACE2_SLOTS = IDIRECTDRAWSURFACE7_SLOTS.slice(0, 36);
export const IDIRECTDRAWSURFACE_SLOTS = IDIRECTDRAWSURFACE7_SLOTS.slice(0, 33);

/** IDirectDrawPalette, after IUnknown's three. One shape for every generation. */
export const IDIRECTDRAWPALETTE_SLOTS = slotsOf([
    'HRESULT GetCaps(DWORD *caps)',
    'HRESULT GetEntries(DWORD flags, DWORD base, DWORD count, PALETTEENTRY *entries)',
    'HRESULT Initialize(IDirectDraw *directDraw, DWORD flags, PALETTEENTRY *entries)',
    'HRESULT SetEntries(DWORD flags, DWORD start, DWORD count, PALETTEENTRY *entries)',
]);

/** IDirectDrawClipper, after IUnknown's three. */
export const IDIRECTDRAWCLIPPER_SLOTS = slotsOf([
    'HRESULT GetClipList(RECT *rect, RGNDATA *list, DWORD *size)',
    'HRESULT GetHWnd(HWND *window)',
    'HRESULT Initialize(IDirectDraw *directDraw, DWORD flags)',
    'HRESULT IsClipListChanged(BOOL *changed)',
    'HRESULT SetClipList(RGNDATA *list, DWORD flags)',
    'HRESULT SetHWnd(DWORD flags, HWND window)',
]);
