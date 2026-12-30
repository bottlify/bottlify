/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The indexed buffer binding points (OpenGL 3.0 section 2.15 and 3.1
 * section 2.11.4): glBindBufferBase and glBindBufferRange bind a buffer
 * object, or a range of one, to a numbered point of a target, from which a
 * program's uniform blocks read (UNIFORM_BUFFER, GL_ARB_uniform_buffer_object)
 * and into which transform feedback writes. A target is a row of its own
 * here (`INDEXED_BUFFER_TARGETS`): its number of points, its offset alignment and the
 * queries that answer it; adding one is adding a row.
 *
 * The rules, as the specification states them:
 *
 * - **A point holds a buffer and a range**: glBindBufferBase the whole
 *   buffer (start and size answer 0), glBindBufferRange from an offset that
 *   is a multiple of the target's alignment, of a positive size. Both also
 *   bind the buffer to the target's general binding, which glBindBuffer,
 *   glBufferData and the rest address.
 * - **A deleted buffer leaves the points that held it**, in the context that
 *   deleted it; a name made again later is another buffer.
 * - **The points are the context's**, not the share group's, and neither
 *   call is compiled into a display list.
 *
 * The indexed queries (glGetIntegeri_v and the rest) answer through
 * `kernel.side.indexed`, by the query's enum.
 */

import { GL } from './constants.js';
import { BLOCK_LIMITS, FEEDBACK_LIMITS } from './glsl-link.js';
import { COUNTER_LIMITS, STORAGE_BUFFER_OFFSET_ALIGNMENT, STORAGE_LIMITS }
    from './glsl-storage.js';

/** UNIFORM_BUFFER_OFFSET_ALIGNMENT: WebGPU's alignment of a uniform binding's offset. */
const UNIFORM_BUFFER_OFFSET_ALIGNMENT = 256;

/** The calls of this file a display list does not record. */
export const UNIFORM_BUFFER_CALLS_NOT_COMPILED = Object.freeze([
    'glBindBufferBase', 'glBindBufferRange',
]);

/**
 * The indexed targets: how many points each has, the alignment of a range's
 * offset, the general binding glBindBufferBase sets too, and the indexed
 * queries of a point's buffer, start and size.
 *
 * @type {ReadonlyMap<number, { points: number, limit: number, alignment: number,
 *     alignmentQuery?: number, sizeAlignment?: number, binding: number, start: number,
 *     size: number }>}
 */
export const INDEXED_BUFFER_TARGETS = new Map([
    [GL.UNIFORM_BUFFER, { points: BLOCK_LIMITS.bindings, limit: GL.MAX_UNIFORM_BUFFER_BINDINGS,
        alignment: UNIFORM_BUFFER_OFFSET_ALIGNMENT,
        alignmentQuery: GL.UNIFORM_BUFFER_OFFSET_ALIGNMENT,
        binding: GL.UNIFORM_BUFFER_BINDING, start: GL.UNIFORM_BUFFER_START,
        size: GL.UNIFORM_BUFFER_SIZE }],
    // A range's offset and size are words (OpenGL 3.0 section 2.15).
    [GL.TRANSFORM_FEEDBACK_BUFFER, { points: FEEDBACK_LIMITS.buffers,
        limit: GL.MAX_TRANSFORM_FEEDBACK_BUFFERS, alignment: 4, sizeAlignment: 4,
        binding: GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, start: GL.TRANSFORM_FEEDBACK_BUFFER_START,
        size: GL.TRANSFORM_FEEDBACK_BUFFER_SIZE }],
    [GL.SHADER_STORAGE_BUFFER, { points: STORAGE_LIMITS.bindings,
        limit: GL.MAX_SHADER_STORAGE_BUFFER_BINDINGS, alignment: STORAGE_BUFFER_OFFSET_ALIGNMENT,
        alignmentQuery: GL.SHADER_STORAGE_BUFFER_OFFSET_ALIGNMENT,
        binding: GL.SHADER_STORAGE_BUFFER_BINDING, start: GL.SHADER_STORAGE_BUFFER_START,
        size: GL.SHADER_STORAGE_BUFFER_SIZE }],
    // GL holds a counter range's offset to words (4.2 section 6.7.1).
    [GL.ATOMIC_COUNTER_BUFFER, { points: COUNTER_LIMITS.bindings,
        limit: GL.MAX_ATOMIC_COUNTER_BUFFER_BINDINGS, alignment: 4,
        binding: GL.ATOMIC_COUNTER_BUFFER_BINDING, start: GL.ATOMIC_COUNTER_BUFFER_START,
        size: GL.ATOMIC_COUNTER_BUFFER_SIZE }],
]);

/** The targets a shader or transform feedback writes a buffer through. */
const DEVICE_WRITES =
    new Set(/** @type {number[]} */ ([GL.TRANSFORM_FEEDBACK_BUFFER, GL.SHADER_STORAGE_BUFFER,
        GL.ATOMIC_COUNTER_BUFFER]));

/**
 * @typedef {{ name: number, buffer: import('./objects.js').BufferObject, offset: number,
 *     size: number }} BufferBinding  `size` 0 for a whole buffer (glBindBufferBase)
 */

/**
 * @param {any} context
 * @param {import('./kernel.js').ContextKernel} kernel
 */
export function installUniformBufferCalls(context, kernel){
    const { enter, setError, setValue } = kernel;
    /** @type {Map<number, (BufferBinding | null)[]>} */
    const tables = new Map([...INDEXED_BUFFER_TARGETS].map(([target, row])=>[target,
        new Array(row.points).fill(null)]));

    /**
     * A point's binding, or null where its buffer has been deleted since.
     *
     * @param {number} target @param {number} index
     * @param {(BufferBinding | null)[]} [points]  the target's in use by default
     * @returns {BufferBinding | null}
     */
    const live = (target, index, points)=>{
        points ??= /** @type {(BufferBinding | null)[]} */ (tables.get(target));
        const point = points[index];
        if (point && kernel.shareGroup().buffers.objects.get(point.name) !== point.buffer)
        {
            points[index] = null;
            return null;
        }
        return point;
    };

    /**
     * glBindBufferBase and glBindBufferRange: `size` null for the whole buffer.
     *
     * @param {string} call @param {number} target @param {number} index @param {number} name
     * @param {number} offset @param {number | null} size
     */
    const bind = (call, target, index, name, offset, size)=>{
        if (!(size === null ? enter(call, target, index, name)
            : enter(call, target, index, name, offset, size)))
        {
            return;
        }
        bindPoint(target, index, name, offset, size, true);
    };

    /**
     * Only a single bind creates objects and updates the general binding.
     * @param {number} target @param {number} index @param {number} name
     * @param {number} offset @param {number | null} size @param {boolean} single
     */
    const bindPoint = (target, index, name, offset, size, single)=>{
        const points = tables.get(target);
        if (!points)
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        // What transform feedback writes stays bound while it does.
        if (target === GL.TRANSFORM_FEEDBACK_BUFFER && kernel.side.feedbackActive?.())
        {
            if (index >= 0 && index < points.length)
            {
                setError(GL.INVALID_OPERATION);
            }
            else
            {
                setError(GL.INVALID_VALUE);
            }
            return;
        }
        if (put(target, points, index, name, offset, size, single) && single)
        {
            setValue(/** @type {any} */ (INDEXED_BUFFER_TARGETS.get(target)).binding, name);
        }
    };

    /**
     * A point of `points` given a buffer, or the error why not: `made` lets
     * a name never bound become a buffer object, as glBindBufferBase does
     * and the 4.5 transform feedback calls do not.
     *
     * @param {number} target @param {(BufferBinding | null)[]} points @param {number} index
     * @param {number} name @param {number} offset @param {number | null} size
     * @param {boolean} made @returns {boolean}
     */
    const put = (target, points, index, name, offset, size, made)=>{
        const row = /** @type {any} */ (INDEXED_BUFFER_TARGETS.get(target));
        if (index < 0 || index >= points.length)
        {
            setError(GL.INVALID_VALUE);
            return false;
        }
        if (size !== null && row.sizeAlignment && size % row.sizeAlignment !== 0)
        {
            setError(GL.INVALID_VALUE);
            return false;
        }
        if (name !== 0 && size !== null && (size <= 0 || offset < 0
            || offset % row.alignment !== 0))
        {
            setError(GL.INVALID_VALUE);
            return false;
        }
        const group = kernel.shareGroup();
        let buffer = name === 0 ? undefined : group.buffers.objects.get(name);
        if (name !== 0 && !buffer)
        {
            if (!made)
            {
                setError(GL.INVALID_VALUE);
                return false;
            }
            // A name glBindBuffer would have made an object of, as it does.
            buffer = group.buffers.make(name);
            group.used = true;
        }
        if (buffer && DEVICE_WRITES.has(target))
        {
            buffer.device = true;
        }
        if (!buffer)
        {
            points[index] = null;
            return true;
        }
        // The point's own record, filled again: a program binds a range before each draw.
        const point = points[index] ??= { name, buffer, offset: 0, size: 0 };
        point.name = name;
        point.buffer = buffer;
        point.offset = size === null ? 0 : offset;
        point.size = size ?? 0;
        return true;
    };

    // The indexed queries, through the table the context's glGet*i_v reads.
    const indexed = /** @type {Map<number, (index: number) => ({ kind: string,
     *     values: number[] } | null)>} */ (kernel.side.indexed ??= new Map());
    for (const [target, row] of INDEXED_BUFFER_TARGETS)
    {
        /** @param {(point: BufferBinding | null) => number} read */
        const query = read=>(/** @type {number} */ index)=>(index < 0 || index >= row.points
            ? null : { kind: 'int', values: [read(live(target, index))] });
        indexed.set(row.binding, query(point=>point?.name ?? 0));
        indexed.set(row.start, query(point=>point?.offset ?? 0));
        indexed.set(row.size, query(point=>point?.size ?? 0));
    }

    /** @typedef {{ buffer: import('./objects.js').BufferObject, offset: number,
     *     size: number }} BufferRange */

    /**
     * What each point of a target holds: the buffer and its range, a whole buffer's from 0.
     *
     * @param {number} target
     * @param {{ held: BufferRange[], list: (BufferRange | null)[] }} [into]  the target's own
     *     records, filled again: every GLSL draw asks
     * @returns {(BufferRange | null)[]}
     */
    const ranges = (target, into = { held: [], list: [] })=>{
        const { held, list } = into;
        const count = tables.get(target)?.length ?? 0;
        for (let k = 0; k < count; k++)
        {
            const point = live(target, k);
            if (!point)
            {
                list[k] = null;
                continue;
            }
            const range = held[k] ??= { buffer: point.buffer, offset: 0, size: 0 };
            range.buffer = point.buffer;
            range.offset = point.offset;
            range.size = point.size === 0 ? point.buffer.size - point.offset : point.size;
            list[k] = range;
        }
        return list;
    };
    /** A draw's answer for a target. @param {number} target */
    const drawnFrom = target=>{
        const into = { held: [], list: [] };
        return ()=>ranges(target, into);
    };

    Object.assign(kernel.side, {
        bindIndexedPoint: bindPoint,
        /** What each transform feedback point holds: what a capture writes into. */
        feedbackBuffers: ()=>ranges(GL.TRANSFORM_FEEDBACK_BUFFER),
        /** What each shader storage point holds (4.3). */
        storageBuffers: drawnFrom(GL.SHADER_STORAGE_BUFFER),
        /** What each atomic counter buffer point holds (4.2). */
        counterBuffers: drawnFrom(GL.ATOMIC_COUNTER_BUFFER),
        /**
         * The transform feedback points of each feedback object (OpenGL 4.0:
         * the points are the bound object's state).
         */
        feedbackPoints: {
            /** A new object's points, none holding a buffer. */
            make: ()=>/** @type {(BufferBinding | null)[]} */ (
                new Array(FEEDBACK_LIMITS.buffers).fill(null)),
            /**
             * Makes `points` the points the target's calls and captures use.
             *
             * @param {(BufferBinding | null)[]} points
             */
            use: points=>{
                tables.set(GL.TRANSFORM_FEEDBACK_BUFFER, points);
            },
            /** The points in use now, the default object's at first. */
            current: ()=>/** @type {(BufferBinding | null)[]} */ (
                tables.get(GL.TRANSFORM_FEEDBACK_BUFFER)),
            /**
             * glTransformFeedbackBufferBase and Range: a point of an object's
             * given a buffer that exists, or the error why not.
             *
             * @param {(BufferBinding | null)[]} points @param {number} index
             * @param {number} name @param {number} offset @param {number | null} size
             * @returns {boolean}
             */
            put: (points, index, name, offset, size)=>put(GL.TRANSFORM_FEEDBACK_BUFFER, points,
                index, name, offset, size, false),
            /**
             * What a point holds, as glGetTransformFeedbacki_v answers it.
             *
             * @param {(BufferBinding | null)[]} points @param {number} index
             */
            read: (points, index)=>live(GL.TRANSFORM_FEEDBACK_BUFFER, index, points),
        },
        /** A spare can be reused with the same name before live() runs. @param {number} name */
        detachIndexedBuffer(name){
            /** @param {(BufferBinding | null)[]} points */
            const detach = points=>{
                for (let i = 0; i < points.length; i++)
                {
                    if (points[i]?.name === name)
                    {
                        points[i] = null;
                    }
                }
            };
            tables.forEach(detach);
            kernel.side.detachOtherFeedbackBuffers?.(detach);
        },
        /** What each uniform buffer point holds: what a block reads from. */
        uniformBuffers: drawnFrom(GL.UNIFORM_BUFFER),
    });

    Object.assign(context, {
        /** @param {number} target @param {number} index @param {number} name */
        glBindBufferBase(target, index, name){
            bind('glBindBufferBase', target, index, name, 0, null);
        },

        /**
         * @param {number} target @param {number} index @param {number} name
         * @param {number} offset @param {number} size
         */
        glBindBufferRange(target, index, name, offset, size){
            bind('glBindBufferRange', target, index, name, offset, size);
        },
    });
}
