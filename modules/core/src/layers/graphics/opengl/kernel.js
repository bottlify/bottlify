/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The kernel: what every `context-*.js` installer is handed, as a type.
 *
 * Kept in a file of its own so that an installer can name the type without
 * importing the context that builds it -- the context imports the
 * installers, and the other direction would be a cycle.
 */

/**
 * @typedef {Object} ContextMemory
 * @property {import('../../../system/port.js').Port} guest  the program's memory: a draw's arrays and
 *           indices, a buffer object's new contents read where they lie (`view`),
 *           what is kept copied (`snapshot`)
 * @property {(bytes: number) => number} [allocate]  guest memory a program
 *           can write through, for a mapped buffer; absent when there is none
 * @property {(address: number) => void} [free]  gives back what `allocate` gave
 * @property {import('../../../system/port.js').Port['setBytes']} [fillMap]
 *           The initial store goes straight to the guest, outside the recording.
 */

/**
 * What the entry points share: the state, the error flag, and the three
 * decisions `enter` makes. Passed to every `context-*.js` installer.
 *
 * @typedef {Object} ContextKernel
 * @property {boolean} core  a core profile (or a forward-compatible 3.0 or 3.1):
 *     what the compatibility profile adds is refused
 * @property {(name: string, ...args: any[]) => boolean} enter  the call's arguments one by one
 * @property {(name: string, args: any[]) => boolean} enterList  the same, given as a list
 * @property {() => boolean} listing  a display list is open: `enterList` reads its arguments
 *     then alone, so a caller makes the list of them only where it is
 * @property {(work: () => void) => void} executed  runs `work` as made outside any
 *     list being compiled: for a call a list does not hold, whose draws are made now
 * @property {(code: number) => void} setError
 * @property {(query: number) => import('./state.js').StateRecord} record
 * @property {(query: number, values: number[]) => void} setState
 * @property {(query: number, value: number) => void} setValue  `setState` of one value
 * @property {() => boolean} plain  a call goes through unrefused and unlisted: a list form
 *     asks this before it hands `enter` its fractions, each a number made
 * @property {() => boolean} taken  the same of a call taken between glBegin and glEnd
 * @property {(value: number) => number[]} scalar  the value in a list the next call fills again
 * @property {(query: number, length: number, a: number, b: number, c?: number, d?: number)
 *     => void} setNumbers  `setState` of two to four floats, written in place
 * @property {import('./state-values.js').StateValues} states  what writes the values of the
 *     state's records, and counts the changes of those a reader keeps (`counted`)
 * @property {(detail: string) => void} diverge
 * @property {(detail: string) => void} lose  what a program made that did not happen -- a draw,
 *     data -- said as a loss each time
 * @property {() => import('./objects.js').ShareGroup} shareGroup
 * @property {() => ContextMemory | null} memory
 * @property {() => import('./raster.js').Framebuffer} framebuffer
 * @property {() => boolean} inPrimitive
 * @property {(test?: number, box?: readonly number[], into?: import('./raster.js').Box) =>
 *     import('./raster.js').Box} scissorBox
 *     what the scissor test leaves, of the unindexed test and box unless given others
 * @property {import('./matrix.js').Matrices} matrices  the stacks, in the run's memory, and
 *     one version for every stack's current matrix, moved where a value of one changed: what
 *     a draw's caches of them compare
 * @property {(mode: number, vertices: any[], assembled?: string) => void} drawVertices
 * @property {((request: import('./gpu.js').DrawRequest) => boolean) | null} drawArrays
 * @property {import('./kept-ranges.js').Keep | null} keep  the client ranges the side
 *           that draws keeps (`GlContextOptions.keep`), null where none are kept
 *           A draw straight from the arrays, when a renderer takes them as
 *           they lie: true when it did, false when the vertices are to be
 *           assembled here instead. Null in a build that draws on the processor.
 * @property {((range: import('./kept-ranges.js').KeptRange, type: number, count: number)
 *     => void) | null} takeKept  a range of indices handed is copied to the device
 * @property {((texture: import('./objects.js').TextureObject, level: number, face: number,
 *             xoffset: number, yoffset: number, x: number, y: number, width: number,
 *             height: number) => void) | null} copyToTexture
 *           Copies a rectangle of the framebuffer into a texture level on the
 *           device, as a render pass into a view of that level. Null in a build
 *           that draws on the processor, where the copy reads `framebuffer()`.
 * @property {((from: import('./gpu.js').CopiedImage,
 *             into: import('./gpu.js').CopiedImage, size: { width: number, height: number,
 *             depth: number }) => boolean) | null} [copyImage]
 *           glCopyImageSubData on the device: true when the device copies the
 *           box itself (both images live there in one format), false when the
 *           copy is to be made from this side's bytes and uploaded.
 * @property {((texture: import('./objects.js').TextureObject) => void) | null} [textureGone]
 *           A deleted texture nothing refers to any more: its copy on the device
 *           goes back (`gpu.js` textureGone). Null in a build that draws on the
 *           processor.
 * @property {((renderbuffer: import('./objects.js').RenderbufferObject) => void) | null}
 *           [renderbufferGone]  The same of a deleted renderbuffer.
 * @property {((level: import('./objects.js').TextureLevel) => boolean) | null} [deviceHolds]
 *           Whether a level's content lives on the device alone (its bytes here
 *           let go once uploaded, or written there): a read-back from this
 *           side's bytes would not answer it. Null in a build that draws on the
 *           processor.
 * @property {((texture: import('./objects.js').TextureObject, key: number)
 *             => Promise<Uint8Array | null> | null) | null} [readLevel]
 *           A level's RGBA texels read back from the device once what was
 *           recorded before has run (`gpu.js` readLevel): null where the device
 *           holds no such copy of it. Null in a build that draws on the processor.
 * @property {((texture: import('./objects.js').TextureObject, key: number)
 *             => Promise<Uint8Array | null> | null) | null} [readBlocks]
 *           A level's S3TC blocks read back from the device that holds them as BC
 *           (`gpu.js` readBlocks): null where it holds no such copy.
 * @property {((texture: import('./objects.js').TextureObject, key: number)
 *             => Promise<Uint8Array | null> | null) | null} [readData]
 *           A sized level's own bytes read back from the device that holds them
 *           alone (`gpu.js` readData): null where it holds them converted.
 * @property {((texture: import('./objects.js').TextureObject,
 *             alive: (texture: import('./objects.js').TextureObject) => boolean) => void)
 *             | null} [levelsGiven]
 *           A texture's levels given or changed by the call: the device takes
 *           them once the program goes on to another texture, swaps or draws
 *           (`gpu.js` levelsGiven), so a level's bytes are not held here until a
 *           draw. `alive` answers whether the texture is still the program's.
 *           Null in a build that draws on the processor.
 * @property {((texture: import('./objects.js').TextureObject, face?: number) => void)
 *             | null} [generateMipmap]
 *           the levels below the base level made on the device from it, of
 *           one cube face where `face` names it
 * @property {((request: { srcX0: number, srcY0: number, srcX1: number, srcY1: number,
 *             dstX0: number, dstY0: number, dstX1: number, dstY1: number,
 *             linear: boolean }) => void) | null} [blit]
 *           glBlitFramebuffer's colour, from the read framebuffer to the draw one
 * @property {(() => { signalled: () => boolean, done: Promise<void>, flush: () => void }
 *             | null) | null} [fence]
 *           What a fence waits on: the commands recorded so far replayed
 *           (`gpu.js` fence); null where nothing is drawn later than it is called
 * @property {{ begin: (session: any) => void,
 *     count: (target: number, query: any) => void, ended: (query: any) => void } | null}
 *     [feedback]
 *           Transform feedback captured on the device (`context-transform-feedback.js`,
 *           `gpu.js`): a capture begun, and the queries counting its primitives;
 *           null where nothing draws later
 * @property {{ begin: (query: any) => void, end: (query: any) => void,
 *     replay: (query: any) => void,
 *     condition: (query: any, inverted: boolean) => void } | null} [queries]
 *           Occlusion counted on the device and rendering conditional on it
 *           (`context-queries.js`, `gpu.js`); null where nothing draws later
 * @property {boolean} twinCounts  what queries count is a twin's elsewhere to say
 *           (`countTold`): nothing is known here at a query's end
 * @property {((program: import('./glsl-link.js').LinkedProgram, spirv: boolean) => void)
 *     | null} programLinked  told of each GLSL program that linked
 * @property {(() => void) | null} countKnown  told of each count known, where a twin
 *           elsewhere is to be told it (`countsKnown`)
 * @property {((rect: { x: number, y: number, width: number, height: number })
 *             => Promise<Uint8Array | null> | null) | null} [readBack]
 *           The read buffer's colour on the device, RGBA, its bottom row first:
 *           null where the renderer cannot read it (`gpu.js` readPixels)
 * @property {(request: { mask: number, colour: readonly number[], depth: number,
 *             stencil: number, masks?: readonly number[] }) => void} clearWith
 *           Clears what the mask names within the scissor box: the colour draw
 *           buffers each under its own mask when `masks` is given
 *           (`context-indexed.js`), under GL_COLOR_WRITEMASK otherwise
 * @property {((buffer: import('./objects.js').BufferObject) => void) | null} bufferDeleted
 *           a buffer object deleted, for the renderer to let its copy go
 * @property {() => boolean} gpuBacked   whether the framebuffer's pixels live on
 *           a device rather than in `framebuffer()`, which then holds nothing
 * @property {() => boolean} twinDraws  whether a twin elsewhere draws what is drawn here, and
 *           a draw is made at once: no list compiled, no primitive open, no core profile
 * @property {boolean} storesElsewhere  whether a twin draws and keeps the buffer objects'
 *           bytes, this side only those asked about (`BufferObject.asked`)
 * @property {boolean} keepTexels  whether texture levels keep their texels and
 *           blocks (`GlContextOptions.keepTexels`)
 * @property {import('./processor-levels.js').ProcessorLevels | null} levels  where the
 *           processor path hands its idle levels to the texel store, null for none
 *           (`GlContextOptions.levels`)
 * @property {(length: number) => import('../../cache/scratch.js').Held} holdTexels
 *           memory for a level's RGBA the processor's rasteriser keeps, held in the run's
 *           cache (`GlContextOptions.holds`), plain memory without one
 * @property {(length: number) => import('../../cache/scratch.js').Held} holdBlocks
 *           memory for a compressed level's kept blocks, held in the run's cache
 *           (`GlContextOptions.holds`); `NoRoom` where it has none
 * @property {(length: number, whole?: boolean) => import('../../cache/scratch.js').Held} holdBuffer
 *           memory for a buffer object's store, held in the run's cache
 *           (`GlContextOptions.holds`); `NoRoom` where it has none
 * @property {(length: number) => import('../../cache/scratch.js').Held} holdUniforms
 *           memory for a linked program's uniform values, held in the run's cache
 *           (`GlContextOptions.holds`); `NoRoom` where it has none
 * @property {() => any} currentAttributes  the current attributes, shared and not to
 *           be written
 * @property {() => any} currentVertex  the current attributes, as a vertex
 * @property {Record<string, any>} side  state that is not a query: texture
 *           units, lights, arrays -- each installer adds its own
 */

export {};
