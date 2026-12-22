/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ID3D10Device's methods in vtable order, here rather than beside the rest
 * of the seam's tables: the device's command ring (`commands.js`) is read by
 * slot, on whichever side of a recording the device is.
 */

import { slotsOf } from '../../../system/signature.js';

/**
 * ID3D10Device, after IUnknown's three: ninety-five slots, transcribed from
 * the header in its order. The `Set` family comes first, the `Get` family
 * mirrors it, and the creates come last -- the opposite of how a program
 * uses them.
 */
export const ID3D10DEVICE_SLOTS = slotsOf([
    'void VSSetConstantBuffers(UINT start, UINT count, ID3D10Buffer *const *buffers)',
    'void PSSetShaderResources(UINT start, UINT count, ID3D10ShaderResourceView *const *views)',
    'void PSSetShader(ID3D10PixelShader *shader)',
    'void PSSetSamplers(UINT start, UINT count, ID3D10SamplerState *const *samplers)',
    'void VSSetShader(ID3D10VertexShader *shader)',
    'void DrawIndexed(UINT count, UINT start, INT base)',
    'void Draw(UINT count, UINT start)',
    'void PSSetConstantBuffers(UINT start, UINT count, ID3D10Buffer *const *buffers)',
    'void IASetInputLayout(ID3D10InputLayout *layout)',
    'void IASetVertexBuffers(UINT start, UINT count, ID3D10Buffer *const *buffers, const UINT'
        + ' *strides, const UINT *offsets)',
    'void IASetIndexBuffer(ID3D10Buffer *buffer, DXGI_FORMAT format, UINT offset)',
    'void DrawIndexedInstanced(UINT count, UINT instances, UINT start, INT base, UINT'
        + ' startInstance)',
    'void DrawInstanced(UINT count, UINT instances, UINT start, UINT startInstance)',
    'void GSSetConstantBuffers(UINT start, UINT count, ID3D10Buffer *const *buffers)',
    'void GSSetShader(ID3D10GeometryShader *shader)',
    'void IASetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY topology)',
    'void VSSetShaderResources(UINT start, UINT count, ID3D10ShaderResourceView *const *views)',
    'void VSSetSamplers(UINT start, UINT count, ID3D10SamplerState *const *samplers)',
    'void SetPredication(ID3D10Predicate *predicate, BOOL value)',
    'void GSSetShaderResources(UINT start, UINT count, ID3D10ShaderResourceView *const *views)',
    'void GSSetSamplers(UINT start, UINT count, ID3D10SamplerState *const *samplers)',
    'void OMSetRenderTargets(UINT count, ID3D10RenderTargetView *const *targets,'
        + ' ID3D10DepthStencilView *depth)',
    'void OMSetBlendState(ID3D10BlendState *state, const FLOAT *factor, UINT mask)',
    'void OMSetDepthStencilState(ID3D10DepthStencilState *state, UINT reference)',
    'void SOSetTargets(UINT count, ID3D10Buffer *const *targets, const UINT *offsets)',
    'void DrawAuto(void)',
    'void RSSetState(ID3D10RasterizerState *state)',
    'void RSSetViewports(UINT count, const D3D10_VIEWPORT *viewports)',
    'void RSSetScissorRects(UINT count, const D3D10_RECT *rects)',
    'void CopySubresourceRegion(ID3D10Resource *target, UINT targetIndex, UINT x, UINT y, UINT'
        + ' z, ID3D10Resource *source, UINT sourceIndex, const D3D10_BOX *box)',
    'void CopyResource(ID3D10Resource *target, ID3D10Resource *source)',
    'void UpdateSubresource(ID3D10Resource *target, UINT index, const D3D10_BOX *box, const'
        + ' void *data, UINT rowPitch, UINT depthPitch)',
    'void ClearRenderTargetView(ID3D10RenderTargetView *view, const FLOAT *colour)',
    'void ClearDepthStencilView(ID3D10DepthStencilView *view, UINT flags, FLOAT depth, UINT8'
        + ' stencil)',
    'void GenerateMips(ID3D10ShaderResourceView *view)',
    'void ResolveSubresource(ID3D10Resource *target, UINT targetIndex, ID3D10Resource *source,'
        + ' UINT sourceIndex, DXGI_FORMAT format)',
    'void VSGetConstantBuffers(UINT start, UINT count, ID3D10Buffer **buffers)',
    'void PSGetShaderResources(UINT start, UINT count, ID3D10ShaderResourceView **views)',
    'void PSGetShader(ID3D10PixelShader **shader)',
    'void PSGetSamplers(UINT start, UINT count, ID3D10SamplerState **samplers)',
    'void VSGetShader(ID3D10VertexShader **shader)',
    'void PSGetConstantBuffers(UINT start, UINT count, ID3D10Buffer **buffers)',
    'void IAGetInputLayout(ID3D10InputLayout **layout)',
    'void IAGetVertexBuffers(UINT start, UINT count, ID3D10Buffer **buffers, UINT *strides,'
        + ' UINT *offsets)',
    'void IAGetIndexBuffer(ID3D10Buffer **buffer, DXGI_FORMAT *format, UINT *offset)',
    'void GSGetConstantBuffers(UINT start, UINT count, ID3D10Buffer **buffers)',
    'void GSGetShader(ID3D10GeometryShader **shader)',
    'void IAGetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY *topology)',
    'void VSGetShaderResources(UINT start, UINT count, ID3D10ShaderResourceView **views)',
    'void VSGetSamplers(UINT start, UINT count, ID3D10SamplerState **samplers)',
    'void GetPredication(ID3D10Predicate **predicate, BOOL *value)',
    'void GSGetShaderResources(UINT start, UINT count, ID3D10ShaderResourceView **views)',
    'void GSGetSamplers(UINT start, UINT count, ID3D10SamplerState **samplers)',
    'void OMGetRenderTargets(UINT count, ID3D10RenderTargetView **targets,'
        + ' ID3D10DepthStencilView **depth)',
    'void OMGetBlendState(ID3D10BlendState **state, FLOAT *factor, UINT *mask)',
    'void OMGetDepthStencilState(ID3D10DepthStencilState **state, UINT *reference)',
    'void SOGetTargets(UINT count, ID3D10Buffer **targets, UINT *offsets)',
    'void RSGetState(ID3D10RasterizerState **state)',
    'void RSGetViewports(UINT *count, D3D10_VIEWPORT *viewports)',
    'void RSGetScissorRects(UINT *count, D3D10_RECT *rects)',
    'HRESULT GetDeviceRemovedReason(void)',
    'HRESULT SetExceptionMode(UINT flags)',
    'UINT GetExceptionMode(void)',
    'HRESULT GetPrivateData(REFGUID guid, UINT *size, void *data)',
    'HRESULT SetPrivateData(REFGUID guid, UINT size, const void *data)',
    'HRESULT SetPrivateDataInterface(REFGUID guid, const IUnknown *object)',
    'void ClearState(void)',
    'void Flush(void)',
    'HRESULT CreateBuffer(const D3D10_BUFFER_DESC *desc, const D3D10_SUBRESOURCE_DATA *data,'
        + ' ID3D10Buffer **buffer)',
    'HRESULT CreateTexture1D(const D3D10_TEXTURE1D_DESC *desc, const D3D10_SUBRESOURCE_DATA'
        + ' *data, ID3D10Texture1D **texture)',
    'HRESULT CreateTexture2D(const D3D10_TEXTURE2D_DESC *desc, const D3D10_SUBRESOURCE_DATA'
        + ' *data, ID3D10Texture2D **texture)',
    'HRESULT CreateTexture3D(const D3D10_TEXTURE3D_DESC *desc, const D3D10_SUBRESOURCE_DATA'
        + ' *data, ID3D10Texture3D **texture)',
    'HRESULT CreateShaderResourceView(ID3D10Resource *resource, const'
        + ' D3D10_SHADER_RESOURCE_VIEW_DESC *desc, ID3D10ShaderResourceView **view)',
    'HRESULT CreateRenderTargetView(ID3D10Resource *resource, const'
        + ' D3D10_RENDER_TARGET_VIEW_DESC *desc, ID3D10RenderTargetView **view)',
    'HRESULT CreateDepthStencilView(ID3D10Resource *resource, const'
        + ' D3D10_DEPTH_STENCIL_VIEW_DESC *desc, ID3D10DepthStencilView **view)',
    'HRESULT CreateInputLayout(const D3D10_INPUT_ELEMENT_DESC *elements, UINT count, const void'
        + ' *code, SIZE_T length, ID3D10InputLayout **layout)',
    'HRESULT CreateVertexShader(const void *code, SIZE_T length, ID3D10VertexShader **shader)',
    'HRESULT CreateGeometryShader(const void *code, SIZE_T length, ID3D10GeometryShader **shader)',
    'HRESULT CreateGeometryShaderWithStreamOutput(const void *code, SIZE_T length, const'
        + ' D3D10_SO_DECLARATION_ENTRY *entries, UINT count, UINT stride, ID3D10GeometryShader'
        + ' **shader)',
    'HRESULT CreatePixelShader(const void *code, SIZE_T length, ID3D10PixelShader **shader)',
    'HRESULT CreateBlendState(const D3D10_BLEND_DESC *desc, ID3D10BlendState **state)',
    'HRESULT CreateDepthStencilState(const D3D10_DEPTH_STENCIL_DESC *desc,'
        + ' ID3D10DepthStencilState **state)',
    'HRESULT CreateRasterizerState(const D3D10_RASTERIZER_DESC *desc, ID3D10RasterizerState'
        + ' **state)',
    'HRESULT CreateSamplerState(const D3D10_SAMPLER_DESC *desc, ID3D10SamplerState **state)',
    'HRESULT CreateQuery(const D3D10_QUERY_DESC *desc, ID3D10Query **query)',
    'HRESULT CreatePredicate(const D3D10_QUERY_DESC *desc, ID3D10Predicate **predicate)',
    'HRESULT CreateCounter(const D3D10_COUNTER_DESC *desc, ID3D10Counter **counter)',
    'HRESULT CheckFormatSupport(DXGI_FORMAT format, UINT *support)',
    'HRESULT CheckMultisampleQualityLevels(DXGI_FORMAT format, UINT samples, UINT *levels)',
    'void CheckCounterInfo(D3D10_COUNTER_INFO *information)',
    'HRESULT CheckCounter(const D3D10_COUNTER_DESC *desc, D3D10_COUNTER_TYPE *type, UINT'
        + ' *active, char *name, UINT *nameLength, char *units, UINT *unitsLength, char'
        + ' *description, UINT *descriptionLength)',
    'UINT GetCreationFlags(void)',
    'HRESULT OpenSharedResource(HANDLE handle, REFIID riid, void **resource)',
    'void SetTextFilterSize(UINT width, UINT height)',
    'void GetTextFilterSize(UINT *width, UINT *height)',
]);
