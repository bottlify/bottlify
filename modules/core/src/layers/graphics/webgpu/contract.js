/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The rendering backend's contract. Typedefs only, no runtime exports.
 *
 * Every guest-facing graphics API sits on this. The device and queue arrive
 * injected, so the whole backend runs headless in a test with a recording
 * double; nothing here reads a global, and nothing here knows what a guest
 * API is.
 *
 * The semantics decided here, which the facades above must not relitigate:
 *
 * - **One submit per frame.** All passes share the frame's draw encoder.
 *   The same submission can include copies between buffer generations
 *   ahead of the draws. Only ending the frame submits, once.
 * - **Locking a dynamic buffer.** A discard renames the backing, as does a
 *   write that could change an unsubmitted draw. NOOVERWRITE permits a
 *   write in place outside the ranges read. Uploads round outwards to
 *   whole words. A rename that preserves contents copies the gaps on
 *   the GPU, so the queue's writes into the new backing survive.
 * - **Bindings.** Bind-group layouts are explicit; a pipeline with an automatic
 *   layout is refused. Uniform blocks live in one ring buffer and are bound at
 *   a dynamic offset, so a group names a texture, a sampler and the ring and
 *   nothing that changes per draw; the bind-group cache is keyed on those
 *   identities and lives as long as the backend.
 * - **Textures.** Block-compressed uploads go through a staging buffer with rows
 *   repacked to the copy alignment; a direct write is used only for uncompressed
 *   formats, and can be forced either way.
 * - **The viewport is two halves and this backend implements both** -- see
 *   `internal/viewport.js`, which is the one place that pairing is expressed.
 * - **Presentation.** A finished frame leaves through `presentTo` and nowhere
 *   else, and `lastPresented()` hands back exactly that object, so a diagnostic
 *   read-back cannot take a shortcut past the composition the user sees.
 *
 * @typedef {Object} GpuDeviceLike
 * @property {(desc: any)=>any} createBuffer
 * @property {(desc: any)=>any} createTexture
 * @property {(desc: any)=>any} createBindGroupLayout
 * @property {(desc: any)=>any} createPipelineLayout
 * @property {(desc: any)=>any} createBindGroup
 * @property {(desc: any)=>any} createShaderModule
 * @property {(desc: any)=>any} createRenderPipeline
 * @property {(desc: any)=>Promise<any>} createRenderPipelineAsync
 * @property {(desc: any)=>any} [createComputePipeline]
 * @property {(desc: any)=>Promise<any>} [createComputePipelineAsync]
 * @property {(desc?: any)=>GpuCommandEncoderLike} createCommandEncoder
 * @property {(desc: any)=>any} createQuerySet
 * @property {{ has: (name: string) => boolean }} [features]
 *     The optional features the device was made with.
 * @property {Record<string, number>} [limits]
 *     The limits it was made with (`maxTextureArrayLayers`, ...).
 * @property {PromiseLike<{ reason?: string, message?: string }>} [lost]
 */

/**
 * @typedef {Object} GpuQueueLike
 * @property {(buffer: any, bufferOffset: number, data: any, dataOffset?: number,
 *            size?: number)=>void} writeBuffer
 * @property {(destination: any, data: any, layout: any, size: any)=>void} writeTexture
 * @property {(buffers: any[])=>void} submit
 * @property {()=>Promise<void>} [onSubmittedWorkDone]
 */

/**
 * @typedef {Object} GpuCommandEncoderLike
 * @property {(desc: any)=>any} beginRenderPass
 * @property {(desc?: any)=>any} [beginComputePass]
 * @property {(source: any, destination: any, size: any)=>void} copyBufferToTexture
 * @property {(source: any, destination: any, size: any)=>void} copyTextureToBuffer
 * @property {(source: any, sourceOffset: number, destination: any, destinationOffset: number,
 *            size: number)=>void} copyBufferToBuffer
 * @property {(source: any, destination: any, size: any)=>void} copyTextureToTexture
 * @property {(querySet: any, firstQuery: number, queryCount: number, destination: any,
 *            destinationOffset: number)=>void} resolveQuerySet
 * @property {(desc?: any)=>any} finish
 */

/**
 * A colour target the backend owns: a texture plus the view passes attach.
 *
 * @typedef {Object} Surface
 * @property {any} texture
 * @property {any} view
 * @property {any} [srgbView]  The same texels through the format's sRGB twin, for a
 *           surface made with that twin among its `viewFormats`.
 * @property {number} width
 * @property {number} height
 * @property {string} format
 * @property {number} [mipLevelCount]  One unless the surface carries a chain.
 * @property {number} [layers]         Array layers; six for a cube map.
 * @property {number} [mipLevel]       The level of `texture` this is a view of; zero unless said.
 * @property {number} [layer]          The array layer -- a cube's face -- this is a view of.
 * @property {string} label
 */

/**
 * What `presentTo` receives, and what `lastPresented()` returns: one record, filled again by
 * the next frame. Its surface's texels stand until the microtasks queued in `presentTo` have
 * run; who needs them later copies them.
 *
 * @typedef {Object} PresentedFrame
 * @property {Surface} surface
 * @property {number} frameIndex
 * @property {number} at  when it was cut (`markPresent`), 0 where nobody said
 */

/**
 * A viewport rectangle in target pixels. Depth defaults to the full range.
 *
 * @typedef {Object} ViewportRect
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 * @property {number} [minDepth]
 * @property {number} [maxDepth]
 */

/**
 * Both halves of the viewport contract, produced together and never apart.
 *
 * @typedef {Object} ViewportState
 * @property {Required<ViewportRect>} rect      what the hardware viewport is set to
 * @property {[number, number]} offset          the vertex stage's inverse offset
 * @property {[number, number]} scale           the vertex stage's inverse extent
 * @property {[number, number]} [depthWords]   the depth range's words as the program gave them
 */

/**
 * A lease over part of a dynamic buffer, the buffer's one, filled again by its next lock.
 * `data` is a view on the host copy, `bytes` the whole copy with the range at `offset`.
 *
 * @typedef {Object} BufferLock
 * @property {Uint8Array} data @property {Uint8Array} bytes
 * @property {number} offset
 * @property {number} length
 * @property {number} flags
 */

/**
 * @typedef {Object} BackendOptions
 * @property {GpuDeviceLike} device
 * @property {GpuQueueLike} queue
 * @property {(frame: PresentedFrame)=>void} presentTo
 * @property {{ wrote: (texture: any) => void, submitting: (presents: boolean) => void,
 *     finishing?: (encoder: any, surface: any, at: number) => void,
 *     overwriting: (texture?: any) => void }} [onScreen]  told of a texture a frame writes into,
 *     of its submit, and of a texture about to be written or destroyed at once (undefined: any):
 *     the screen shows a surface presented where it lies, and may put one on the canvas by the
 *     commands of the frame that drew it (`finishing`, before they are whole)
 * @property {()=>number} [now]            clock for the frame profiler
 * @property {(detail: string) => void} [late]  told once of an answer the device owes for long
 * @property {number} [answersLateAfter]   how long that is, in milliseconds
 * @property {number} [frameHistory]       how many frame records to keep
 * @property {number} [shortPass]          the most draws by index of a pass with a stencil
 *     reference, until the device has shown it keeps one through more (`internal/long-pass.js`)
 * @property {Pick<import('@bottlify/cellar').MemoryHandle, 'memory' | 'place' | 'give'>} [run]
 *     the run the device opens in. Pass timing places its history here at open, before a
 *     cache is attached. Without a run or room for the history, the device draws without timing.
 * @property {(name: string) => import('../../cache/scratch.js').Scratch} [scratches]
 *     memory held in the run's cache for staging. The uniform pool requires it.
 * @property {number} [uploadsAtMost]      bytes of texture uploads under way before
 *     `uploadRoom` asks to wait (`internal/uploads.js`)
 */

// Intentionally no runtime exports: types are used through JSDoc-import.
