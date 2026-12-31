/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** WebGPU's flags, which a browser has on every thread; no typings of WebGPU are installed. */
declare const GPUBufferUsage: Record<'MAP_READ' | 'MAP_WRITE' | 'COPY_SRC' | 'COPY_DST' | 'INDEX'
    | 'VERTEX' | 'UNIFORM' | 'STORAGE' | 'INDIRECT' | 'QUERY_RESOLVE', number>;
declare const GPUTextureUsage: Record<'COPY_SRC' | 'COPY_DST' | 'TEXTURE_BINDING'
    | 'STORAGE_BINDING' | 'RENDER_ATTACHMENT', number>;
declare const GPUShaderStage: Record<'VERTEX' | 'FRAGMENT' | 'COMPUTE', number>;
declare const GPUMapMode: Record<'READ' | 'WRITE', number>;
interface Navigator { readonly gpu: any }
declare const GPUBuffer: any;
declare const GPUCommandEncoder: any;
declare const GPUQueue: any;
declare const GPUTexture: any;
