/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Methods in the ID3D11Device vtable, after IUnknown. */
export const ID3D11DEVICE_SLOTS = /** @type {readonly [string, number][]} */ (Object.freeze([
    ['CreateBuffer', 3], ['CreateTexture1D', 3], ['CreateTexture2D', 3],
    ['CreateTexture3D', 3], ['CreateShaderResourceView', 3],
    ['CreateUnorderedAccessView', 3], ['CreateRenderTargetView', 3],
    ['CreateDepthStencilView', 3], ['CreateInputLayout', 5], ['CreateVertexShader', 4],
    ['CreateGeometryShader', 4], ['CreateGeometryShaderWithStreamOutput', 9],
    ['CreatePixelShader', 4], ['CreateHullShader', 4], ['CreateDomainShader', 4],
    ['CreateComputeShader', 4], ['CreateClassLinkage', 1], ['CreateBlendState', 2],
    ['CreateDepthStencilState', 2], ['CreateRasterizerState', 2], ['CreateSamplerState', 2],
    ['CreateQuery', 2], ['CreatePredicate', 2], ['CreateCounter', 2],
    ['CreateDeferredContext', 2], ['OpenSharedResource', 3], ['CheckFormatSupport', 2],
    ['CheckMultisampleQualityLevels', 3], ['CheckCounterInfo', 1], ['CheckCounter', 9],
    ['CheckFeatureSupport', 3], ['GetPrivateData', 3], ['SetPrivateData', 3],
    ['SetPrivateDataInterface', 2], ['GetFeatureLevel', 0], ['GetCreationFlags', 0],
    ['GetDeviceRemovedReason', 0], ['GetImmediateContext', 1], ['SetExceptionMode', 1],
    ['GetExceptionMode', 0],
]));

/** Methods in ID3D11DeviceContext, after IUnknown. */
export const ID3D11DEVICECONTEXT_SLOTS = /** @type {readonly [string, number][]} */ (Object.freeze([
    ['GetDevice', 1], ['GetPrivateData', 3], ['SetPrivateData', 3],
    ['SetPrivateDataInterface', 2],
    ['VSSetConstantBuffers', 3], ['PSSetShaderResources', 3], ['PSSetShader', 3],
    ['PSSetSamplers', 3], ['VSSetShader', 3], ['DrawIndexed', 3], ['Draw', 2],
    ['Map', 5], ['Unmap', 2], ['PSSetConstantBuffers', 3], ['IASetInputLayout', 1],
    ['IASetVertexBuffers', 5], ['IASetIndexBuffer', 3], ['DrawIndexedInstanced', 5],
    ['DrawInstanced', 4], ['GSSetConstantBuffers', 3], ['GSSetShader', 3],
    ['IASetPrimitiveTopology', 1], ['VSSetShaderResources', 3], ['VSSetSamplers', 3],
    ['Begin', 1], ['End', 1], ['GetData', 4], ['SetPredication', 2],
    ['GSSetShaderResources', 3], ['GSSetSamplers', 3], ['OMSetRenderTargets', 3],
    ['OMSetRenderTargetsAndUnorderedAccessViews', 7], ['OMSetBlendState', 3],
    ['OMSetDepthStencilState', 2], ['SOSetTargets', 3], ['DrawAuto', 0],
    ['DrawIndexedInstancedIndirect', 2], ['DrawInstancedIndirect', 2], ['Dispatch', 3],
    ['DispatchIndirect', 2], ['RSSetState', 1], ['RSSetViewports', 2],
    ['RSSetScissorRects', 2], ['CopySubresourceRegion', 8], ['CopyResource', 2],
    ['UpdateSubresource', 6], ['CopyStructureCount', 3], ['ClearRenderTargetView', 2],
    ['ClearUnorderedAccessViewUint', 2], ['ClearUnorderedAccessViewFloat', 2],
    ['ClearDepthStencilView', 4], ['GenerateMips', 1], ['SetResourceMinLOD', 2],
    ['GetResourceMinLOD', 1], ['ResolveSubresource', 5], ['ExecuteCommandList', 2],
    ['HSSetShaderResources', 3], ['HSSetShader', 3], ['HSSetSamplers', 3],
    ['HSSetConstantBuffers', 3], ['DSSetShaderResources', 3], ['DSSetShader', 3],
    ['DSSetSamplers', 3], ['DSSetConstantBuffers', 3], ['CSSetShaderResources', 3],
    ['CSSetUnorderedAccessViews', 4], ['CSSetShader', 3], ['CSSetSamplers', 3],
    ['CSSetConstantBuffers', 3], ['VSGetConstantBuffers', 3], ['PSGetShaderResources', 3],
    ['PSGetShader', 3], ['PSGetSamplers', 3], ['VSGetShader', 3], ['PSGetConstantBuffers', 3],
    ['IAGetInputLayout', 1], ['IAGetVertexBuffers', 5], ['IAGetIndexBuffer', 3],
    ['GSGetConstantBuffers', 3], ['GSGetShader', 3], ['IAGetPrimitiveTopology', 1],
    ['VSGetShaderResources', 3], ['VSGetSamplers', 3], ['GetPredication', 2],
    ['GSGetShaderResources', 3], ['GSGetSamplers', 3], ['OMGetRenderTargets', 3],
    ['OMGetRenderTargetsAndUnorderedAccessViews', 6], ['OMGetBlendState', 3],
    ['OMGetDepthStencilState', 2], ['SOGetTargets', 2], ['RSGetState', 1],
    ['RSGetViewports', 2], ['RSGetScissorRects', 2], ['HSGetShaderResources', 3],
    ['HSGetShader', 3], ['HSGetSamplers', 3], ['HSGetConstantBuffers', 3],
    ['DSGetShaderResources', 3], ['DSGetShader', 3], ['DSGetSamplers', 3],
    ['DSGetConstantBuffers', 3], ['CSGetShaderResources', 3], ['CSGetUnorderedAccessViews', 3],
    ['CSGetShader', 3], ['CSGetSamplers', 3], ['CSGetConstantBuffers', 3],
    ['ClearState', 0], ['Flush', 0], ['GetType', 0], ['GetContextFlags', 0],
    ['FinishCommandList', 2],
]));

/** @param {readonly [string, number][]} slots */
export function slotIndex(slots){
    return new Map(slots.map(([name], index)=>[name, index + 3]));
}

/** Methods in ID3D11DeviceChild, after IUnknown. */
export const ID3D11DEVICECHILD_SLOTS = /** @type {readonly [string, number][]} */ (Object.freeze([
    ['GetDevice', 1], ['GetPrivateData', 3], ['SetPrivateData', 3],
    ['SetPrivateDataInterface', 2],
]));

/** ID3D11Resource's own methods, after the device child's. */
export const ID3D11RESOURCE_SLOTS = /** @type {readonly [string, number][]} */ (Object.freeze([
    ...ID3D11DEVICECHILD_SLOTS,
    ['GetType', 1], ['SetEvictionPriority', 1], ['GetEvictionPriority', 0],
]));

/** A buffer or texture, after the resource's: the description is all it adds. */
export const ID3D11RESOURCE_DESC_SLOTS = /** @type {readonly [string, number][]} */ (Object.freeze([
    ...ID3D11RESOURCE_SLOTS, ['GetDesc', 1],
]));
