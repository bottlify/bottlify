/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The methods of Direct3D 8 and 9 that neither read nor change anything the device's command ring
 * does, so that a call of one before the ring is played is the same call: what the device is, what
 * a resource was made as, what the program keeps on it. Playing the ring for one breaks a frame's
 * run of records in two and costs what the run does, for an answer nothing in it moves.
 *
 * What every other method the guest has no routine for needs the ring played for is said in
 * `getters-contract.itest.js`, which fails on one in neither list.
 */
export const APART = new Set([
    // Of a device.
    'GetDirect3D', 'GetDeviceCaps', 'GetDisplayMode', 'GetCreationParameters', 'GetSwapChain',
    'GetNumberOfSwapChains', 'GetBackBuffer', 'GetRasterStatus', 'GetGammaRamp', 'GetNPatchMode',
    'SetCursorPosition', 'ShowCursor',
    // Of a resource; its level of detail is read by the draws before, so setting it is not here.
    'GetDevice', 'GetType', 'GetDesc', 'GetLevelDesc', 'GetLevelCount', 'GetSurfaceLevel',
    'GetCubeMapSurface', 'GetVolumeLevel', 'GetContainer', 'GetLOD', 'GetPriority', 'SetPriority',
    'GetAutoGenFilterType', 'GetPrivateData', 'SetPrivateData', 'FreePrivateData', 'PreLoad',
    // Of a declaration, a shader and a swap chain.
    'GetDeclaration', 'GetFunction', 'GetPresentParameters',
]);
