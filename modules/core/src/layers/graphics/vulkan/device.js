/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The device level: what a program does with a `VkDevice`, mapped onto the
 * one frame the backend draws.
 *
 * Vulkan records commands into a buffer now and submits it later; the backend
 * has one command encoder per frame and reaches the queue once, when the
 * frame ends. The two meet like this:
 *
 * - A command buffer records into a list on this side. Nothing touches the
 *   GPU while recording.
 * - `vkQueueSubmit` replays each buffer into the open frame, opening one if
 *   there is none. A render pass becomes a backend pass; a clear is the
 *   pass's load operation.
 * - `vkQueuePresentKHR` is where the frame ends: the acquired image is what
 *   the frame presents, and ending it is the one submission to the queue.
 * - Fences and semaphores are signalled at submit, because by the time the
 *   replay has returned the work is ordered on the queue and nothing can
 *   overtake it; a wait therefore never blocks. This is the specification's
 *   observable behaviour on a queue that never runs ahead of the host.
 *
 * What this cut refuses, visibly: more than one subpass, more than one
 * colour attachment, and a render area smaller than the framebuffer (the
 * clear covers the whole attachment either way). Every draw command is
 * refused too, because a draw needs a pipeline and a pipeline needs SPIR-V
 * translated -- that is the next piece of work, and its absence is reported
 * by name rather than drawn as nothing.
 */

import { GuestSpan } from '../internal/guest-span.js';
import {
    DEVICE_EXTENSIONS, GPU_FORMAT, VK_UNUSED, VkAttachmentLoadOp, VkAttachmentStoreOp,
    VkCommandBufferLevel, VkFenceCreateFlagBits, VkFormat, VkImageType, VkResult,
    VkSampleCountFlagBits, formatName,
} from './constants.js';
import {
    joinU64, readF32Array, readPointers, readRect2D, readU32Array, readU64Array, structsAt,
} from './structs.js';
import { wholeAddress } from '../../../system/address.js';
import { COMMANDS } from './commands.js';
import { SURFACE_FORMATS, enumerate } from './physical.js';
import { EXECUTION_MODELS, decodeSpirv, unsupportedCapabilities, versionString } from './spirv.js';

/** `GPUTextureUsage.RENDER_ATTACHMENT`, spelled out so nothing here reads a global. */
const RENDER_ATTACHMENT = 0x10;

/**
 * @typedef {Object} Device
 * @property {'device'} kind
 * @property {number} handle
 * @property {number} physicalDevice
 * @property {Set<string>} extensions
 * @property {number} queue   the handle
 * @property {import('./physical.js').Frame | null} frame
 *           the open frame, between the first submit and the present
 * @property {JournalEntry[]} journal   what the open frame has been given
 * @property {JournalEntry[]} lastFrame   what the last presented frame was given
 */

/**
 * One thing a frame was given, as a diagnostic and as what the byte-exact
 * tests evaluate.
 *
 * @typedef {Object} JournalEntry
 * @property {'pass' | 'present'} kind
 * @property {string} target
 * @property {{ r: number, g: number, b: number, a: number }} [clearColor]
 * @property {number} [clearDepth]
 * @property {number} [clearStencil]
 * @property {{ x: number, y: number, width: number, height: number }} [renderArea]
 */

/**
 * @typedef {Object} Image
 * @property {'image'} kind
 * @property {import('../webgpu/contract.js').Surface} surface
 * @property {number} width
 * @property {number} height
 * @property {number} format   VkFormat
 * @property {number | null} swapchain   the handle, for a presentable image
 */

/**
 * @typedef {Object} Swapchain
 * @property {'swapchain'} kind
 * @property {number} surface
 * @property {number[]} images   handles
 * @property {number} next
 * @property {boolean} retired
 * @property {boolean} [destroyed]
 */

/**
 * @typedef {Object} RenderPass
 * @property {'renderPass'} kind
 * @property {{ format: number, loadOp: number, storeOp: number, stencilLoadOp: number,
 *             stencilStoreOp: number }[]} attachments
 * @property {{ color: number[], depth: number | null }[]} subpasses   attachment indices
 */

/**
 * @typedef {Object} Framebuffer
 * @property {'framebuffer'} kind
 * @property {number} renderPass
 * @property {number[]} attachments   image view handles
 * @property {number} width
 * @property {number} height
 */

/**
 * @typedef {Object} RecordedCommand
 * @property {string} kind
 * @property {number} [renderPass]
 * @property {number} [framebuffer]
 * @property {{ x: number, y: number, width: number, height: number }} [renderArea]
 * @property {{ floats: number[], depth: number, stencil: number }[]} [clearValues]
 * @property {{ x: number, y: number, width: number, height: number,
 *             minDepth: number, maxDepth: number }} [viewport]
 * @property {{ x: number, y: number, width: number, height: number }} [scissor]
 */

/**
 * @typedef {Object} CommandBuffer
 * @property {'commandBuffer'} kind
 * @property {number} pool
 * @property {'initial' | 'recording' | 'executable'} state
 * @property {RecordedCommand[]} commands
 */

/** Which formats carry a stencil aspect, which decides what WebGPU is told. */
/** @type {Set<number>} */
const STENCIL_FORMATS = new Set([VkFormat.D24_UNORM_S8_UINT, VkFormat.D32_SFLOAT_S8_UINT]);
/** @type {Set<number>} */
const DEPTH_FORMATS = new Set([
    VkFormat.D16_UNORM, VkFormat.D32_SFLOAT, ...STENCIL_FORMATS,
]);

/** Bytes per texel, for the size a memory requirement reports. */
const BYTES_PER_TEXEL = 4;

/** @param {number} loadOp @returns {'load' | 'clear'} */
const loadOpOf = loadOp=>(loadOp === VkAttachmentLoadOp.LOAD ? 'load' : 'clear');
/** @param {number} storeOp @returns {'store' | 'discard'} */
const storeOpOf = storeOp=>(storeOp === VkAttachmentStoreOp.STORE ? 'store' : 'discard');

/**
 * Makes a device and its queue.
 *
 * @param {import('./physical.js').VulkanContext} context
 * @param {{ physicalDevice: number, extensions: Set<string> }} options
 * @returns {Device}
 */
export function createDevice(context, options){
    /** @type {Device} */
    const device = {
        kind: 'device',
        handle: 0,
        physicalDevice: options.physicalDevice,
        extensions: options.extensions,
        queue: 0,
        frame: null,
        journal: [],
        lastFrame: [],
    };
    device.handle = context.handles.mintDispatchable(device);
    device.queue = context.handles.mintDispatchable({ kind: 'queue', device: device.handle });
    return device;
}

/**
 * @param {import('./physical.js').VulkanContext} context
 */
export function createDeviceCommands(context){
    const { guest, handles } = context;
    const {
        VkAttachmentDescription, VkAttachmentReference, VkClearDepthStencilValue, VkClearValue,
        VkCommandBufferAllocateInfo, VkExtent2D, VkExtent3D, VkFenceCreateInfo,
        VkFramebufferCreateInfo, VkImageCreateInfo, VkImageViewCreateInfo, VkMemoryAllocateInfo,
        VkMemoryRequirements, VkPresentInfoKHR, VkRenderPassBeginInfo, VkRenderPassCreateInfo,
        VkShaderModuleCreateInfo, VkSubmitInfo, VkSubpassDescription, VkSwapchainCreateInfoKHR,
        VkViewport,
    } = structsAt(guest.pointerSize);

    /**
     * @template T
     * @param {number} handle @param {string} kind @param {string} command
     * @returns {T | null}
     */
    const objectOf = (handle, kind, command)=>{
        const object = handles.get(handle, kind);
        if (!object)
        {
            const actual = handles.kindOf(handle);
            context.diverge(`${command} expected a "${kind}" handle and was given `
                + (actual ? `a "${actual}" one` : 'a stale one'));
        }
        return /** @type {T | null} */ (/** @type {unknown} */ (object));
    };

    /** @param {number} handle @param {string} command @returns {Device | null} */
    const deviceOf = (handle, command)=>objectOf(handle >>> 0, 'device', command);

    /** @param {number} handle @param {string} command @returns {Device | null} */
    const deviceOfQueue = (handle, command)=>{
        /** @type {{ device: number } | null} */
        const queue = objectOf(handle >>> 0, 'queue', command);
        return queue ? deviceOf(queue.device, command) : null;
    };

    /**
     * @param {number} handle @param {string} command
     * @returns {CommandBuffer | null} only when it is recording
     */
    const recording = (handle, command)=>{
        /** @type {CommandBuffer | null} */
        const buffer = objectOf(handle >>> 0, 'commandBuffer', command);
        if (buffer && buffer.state !== 'recording')
        {
            context.diverge(`${command} was called on a command buffer that is not recording`);
            return null;
        }
        return buffer;
    };

    /** @param {Device} device */
    const openFrame = device=>{
        if (!device.frame)
        {
            device.frame = context.backend().beginFrame();
            device.journal = [];
        }
        return device.frame;
    };

    /**
     * Ends the open frame without presenting: the work reaches the queue,
     * and the surfaces keep what was drawn for a later present.
     *
     * @param {Device} device
     */
    const flushFrame = device=>{
        if (device.frame)
        {
            device.frame.end();
            device.frame = null;
            device.lastFrame = device.journal;
        }
    };

    /**
     * The backend surface behind an attachment of a framebuffer.
     *
     * @param {Framebuffer} framebuffer @param {number} index
     * @returns {Image | null}
     */
    const imageOfAttachment = (framebuffer, index)=>{
        /** @type {{ image: number } | null} */
        const view = objectOf(framebuffer.attachments[index], 'imageView', 'vkCmdBeginRenderPass');
        return view ? objectOf(view.image, 'image', 'vkCmdBeginRenderPass') : null;
    };

    /**
     * A recorded render pass, as a backend pass on the open frame.
     *
     * @param {Device} device @param {RecordedCommand} command
     */
    const replayRenderPass = (device, command)=>{
        /** @type {RenderPass | null} */
        const renderPass = objectOf(command.renderPass ?? 0, 'renderPass', 'vkQueueSubmit');
        /** @type {Framebuffer | null} */
        const framebuffer = objectOf(command.framebuffer ?? 0, 'framebuffer', 'vkQueueSubmit');
        if (!renderPass || !framebuffer)
        {
            return;
        }
        if (renderPass.subpasses.length > 1)
        {
            context.diverge(`a render pass with ${renderPass.subpasses.length} subpasses runs`
                + ' as its first subpass only');
        }
        const subpass = renderPass.subpasses[0];
        if (subpass.color.length > 1)
        {
            context.diverge(`a subpass with ${subpass.color.length} colour attachments draws`
                + ' into the first only');
        }
        const colorIndex = subpass.color[0];
        if (colorIndex === undefined)
        {
            context.diverge('a subpass with no colour attachment is not run');
            return;
        }
        const color = imageOfAttachment(framebuffer, colorIndex);
        if (!color)
        {
            return;
        }
        const clearValues = command.clearValues ?? [];
        const area = command.renderArea;
        if (area && (area.x !== 0 || area.y !== 0 || area.width !== framebuffer.width
            || area.height !== framebuffer.height))
        {
            context.diverge('a render area smaller than the framebuffer clears the whole'
                + ' attachment: WebGPU has no render area');
        }
        const attachment = renderPass.attachments[colorIndex];
        const clear = attachment.loadOp !== VkAttachmentLoadOp.LOAD;
        const floats = clearValues[colorIndex]?.floats;
        const clearValue = attachment.loadOp === VkAttachmentLoadOp.CLEAR && floats
            ? { r: floats[0], g: floats[1], b: floats[2], a: floats[3] }
            : undefined;

        /** @type {import('./physical.js').DepthAttachment | undefined} */
        let depthStencilAttachment;
        /** @type {JournalEntry} */
        const entry = { kind: 'pass', target: color.surface.label, renderArea: area };
        if (clear)
        {
            entry.clearColor = clearValue ?? { r: 0, g: 0, b: 0, a: 1 };
        }
        if (subpass.depth !== null)
        {
            const depth = imageOfAttachment(framebuffer, subpass.depth);
            const description = renderPass.attachments[subpass.depth];
            if (depth)
            {
                const value = clearValues[subpass.depth];
                depthStencilAttachment = {
                    view: depth.surface.view,
                    depthLoadOp: loadOpOf(description.loadOp),
                    depthStoreOp: storeOpOf(description.storeOp),
                    depthClearValue: value ? value.depth : 1,
                };
                if (description.loadOp !== VkAttachmentLoadOp.LOAD)
                {
                    entry.clearDepth = depthStencilAttachment.depthClearValue;
                }
                if (STENCIL_FORMATS.has(depth.format))
                {
                    depthStencilAttachment.stencilLoadOp = loadOpOf(description.stencilLoadOp);
                    depthStencilAttachment.stencilStoreOp = storeOpOf(description.stencilStoreOp);
                    depthStencilAttachment.stencilClearValue = value ? value.stencil : 0;
                    if (description.stencilLoadOp !== VkAttachmentLoadOp.LOAD)
                    {
                        entry.clearStencil = depthStencilAttachment.stencilClearValue;
                    }
                }
            }
        }
        openFrame(device).beginPass({
            target: color.surface,
            clear,
            clearValue,
            depthStencilAttachment,
        });
        device.journal.push(entry);
    };

    /**
     * @param {Device} device @param {CommandBuffer} buffer
     */
    const replay = (device, buffer)=>{
        for (const command of buffer.commands)
        {
            if (command.kind === 'beginRenderPass')
            {
                replayRenderPass(device, command);
            }
            // Viewport, scissor and the end of a pass carry nothing until
            // there is a draw for them to apply to.
        }
    };

    /** @param {number} handle @param {string} command */
    const signal = (handle, command)=>{
        if (handle === 0)
        {
            return;
        }
        const object = /** @type {{ signaled: boolean } | null} */ (/** @type {unknown} */ (
            handles.get(handle, 'fence') ?? handles.get(handle, 'semaphore')));
        if (!object)
        {
            context.diverge(`${command} was asked to signal something that is neither a fence`
                + ' nor a semaphore');
            return;
        }
        object.signaled = true;
    };

    /**
     * A create that only makes a handle: the object has no GPU side until it
     * is used, and using it is where anything can go wrong.
     *
     * @param {string} kind @param {string} command
     * @param {(info: number) => Record<string, unknown>} read
     */
    const simpleCreate = (kind, command, read)=>
        (/** @type {number[]} */ [handle, pCreateInfo, , pOut])=>{
            if (!deviceOf(handle, command))
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            guest.set64(wholeAddress(pOut),
                handles.mint({ kind, ...read(wholeAddress(pCreateInfo)) }));
            return VkResult.SUCCESS;
        };

    /** @param {string} kind @param {string} command */
    const simpleDestroy = (kind, command)=>(/** @type {number[]} */ [, low, high])=>{
        const handle = joinU64(low, high);
        if (handle !== 0 && objectOf(handle, kind, command))
        {
            handles.release(handle);
        }
        return 0;
    };

    const commands = {
        /** void vkDestroyDevice(VkDevice, const VkAllocationCallbacks*) */
        vkDestroyDevice: (/** @type {number[]} */ [handle])=>{
            const device = (handle >>> 0) === 0 ? null : deviceOf(handle, 'vkDestroyDevice');
            if (device)
            {
                flushFrame(device);
                handles.release(device.queue);
                handles.release(device.handle);
            }
            return 0;
        },

        /** void vkGetDeviceQueue(VkDevice, uint32_t family, uint32_t index, VkQueue*) */
        vkGetDeviceQueue: (/** @type {number[]} */ [handle, family, index, pQueue])=>{
            const device = deviceOf(handle, 'vkGetDeviceQueue');
            if (!device)
            {
                return 0;
            }
            if (family !== 0 || index !== 0)
            {
                context.diverge(`vkGetDeviceQueue asked for queue ${index} of family ${family}:`
                    + ' there is one queue in one family');
                guest.setPtr(wholeAddress(pQueue), 0);
                return 0;
            }
            guest.setPtr(wholeAddress(pQueue), device.queue);
            return 0;
        },

        /**
         * VkResult vkQueueSubmit(VkQueue, uint32_t, const VkSubmitInfo*, VkFence)
         *
         * Wait semaphores are not waited on: the queue never runs ahead of the
         * order it was given work in, so what a semaphore guards has happened
         * by the time the submit that waits on it arrives.
         */
        vkQueueSubmit: (/** @type {number[]} */ [handle, count, pSubmits, low, high])=>{
            const device = deviceOfQueue(handle, 'vkQueueSubmit');
            if (!device)
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            for (let index = 0; index < count; index++)
            {
                const submit = wholeAddress(pSubmits) + index * VkSubmitInfo.SIZE;
                const buffers = readPointers(guest,
                    guest.ptr(submit + VkSubmitInfo.pCommandBuffers),
                    guest.u32(submit + VkSubmitInfo.commandBufferCount));
                for (const each of buffers)
                {
                    /** @type {CommandBuffer | null} */
                    const buffer = objectOf(each, 'commandBuffer', 'vkQueueSubmit');
                    if (!buffer)
                    {
                        continue;
                    }
                    if (buffer.state !== 'executable')
                    {
                        context.diverge('vkQueueSubmit was given a command buffer that was'
                            + ' never ended');
                        continue;
                    }
                    replay(device, buffer);
                }
                const semaphores = readU64Array(guest,
                    guest.ptr(submit + VkSubmitInfo.pSignalSemaphores),
                    guest.u32(submit + VkSubmitInfo.signalSemaphoreCount));
                semaphores.forEach(each=>signal(each, 'vkQueueSubmit'));
            }
            signal(joinU64(low, high), 'vkQueueSubmit');
            return VkResult.SUCCESS;
        },

        /** VkResult vkQueueWaitIdle(VkQueue) */
        vkQueueWaitIdle: (/** @type {number[]} */ [handle])=>{
            const device = deviceOfQueue(handle, 'vkQueueWaitIdle');
            if (!device)
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            flushFrame(device);
            return VkResult.SUCCESS;
        },

        /** VkResult vkDeviceWaitIdle(VkDevice) */
        vkDeviceWaitIdle: (/** @type {number[]} */ [handle])=>{
            const device = deviceOf(handle, 'vkDeviceWaitIdle');
            if (!device)
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            flushFrame(device);
            return VkResult.SUCCESS;
        },

        // --- fences and semaphores ---

        vkCreateFence: simpleCreate('fence', 'vkCreateFence', info=>({
            signaled: (guest.u32(info + VkFenceCreateInfo.flags)
                & VkFenceCreateFlagBits.SIGNALED) !== 0,
        })),
        vkDestroyFence: simpleDestroy('fence', 'vkDestroyFence'),
        vkCreateSemaphore: simpleCreate('semaphore', 'vkCreateSemaphore', ()=>({
            signaled: false,
        })),
        vkDestroySemaphore: simpleDestroy('semaphore', 'vkDestroySemaphore'),

        /** VkResult vkResetFences(VkDevice, uint32_t, const VkFence*) */
        vkResetFences: (/** @type {number[]} */ [handle, count, pFences])=>{
            if (!deviceOf(handle, 'vkResetFences'))
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            for (const each of readU64Array(guest, wholeAddress(pFences), count))
            {
                /** @type {{ signaled: boolean } | null} */
                const fence = objectOf(each, 'fence', 'vkResetFences');
                if (fence)
                {
                    fence.signaled = false;
                }
            }
            return VkResult.SUCCESS;
        },

        /** VkResult vkGetFenceStatus(VkDevice, VkFence) */
        vkGetFenceStatus: (/** @type {number[]} */ [handle, low, high])=>{
            /** @type {{ signaled: boolean } | null} */
            const fence = deviceOf(handle, 'vkGetFenceStatus')
                ? objectOf(joinU64(low, high), 'fence', 'vkGetFenceStatus')
                : null;
            if (!fence)
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            return fence.signaled ? VkResult.SUCCESS : VkResult.NOT_READY;
        },

        /**
         * VkResult vkWaitForFences(VkDevice, uint32_t, const VkFence*, VkBool32 waitAll,
         *     uint64_t timeout)
         *
         * Nothing here is asynchronous, so a fence that is not signalled now
         * will not be signalled by waiting: the honest answer is the timeout,
         * whatever the timeout was.
         */
        vkWaitForFences: (/** @type {number[]} */ [handle, count, pFences, waitAll])=>{
            if (!deviceOf(handle, 'vkWaitForFences'))
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            const states = readU64Array(guest, wholeAddress(pFences), count).map(each=>{
                /** @type {{ signaled: boolean } | null} */
                const fence = objectOf(each, 'fence', 'vkWaitForFences');
                return fence ? fence.signaled : false;
            });
            const done = waitAll !== 0 ? states.every(Boolean) : states.some(Boolean);
            return done ? VkResult.SUCCESS : VkResult.TIMEOUT;
        },

        // --- memory ---

        /**
         * VkResult vkAllocateMemory(VkDevice, const VkMemoryAllocateInfo*,
         *     const VkAllocationCallbacks*, VkDeviceMemory*)
         *
         * An allocation is bookkeeping: the image or buffer it will be bound
         * to already has, or will make, its own GPU storage.
         */
        vkAllocateMemory: simpleCreate('deviceMemory', 'vkAllocateMemory', info=>({
            size: Number(guest.u64(info + VkMemoryAllocateInfo.allocationSize)),
            typeIndex: guest.u32(info + VkMemoryAllocateInfo.memoryTypeIndex),
        })),
        vkFreeMemory: simpleDestroy('deviceMemory', 'vkFreeMemory'),

        /** void vkGetImageMemoryRequirements(VkDevice, VkImage, VkMemoryRequirements*) */
        vkGetImageMemoryRequirements: (/** @type {number[]} */ [handle, low, high,
            pRequirements])=>{
            /** @type {Image | null} */
            const image = deviceOf(handle, 'vkGetImageMemoryRequirements')
                ? objectOf(joinU64(low, high), 'image', 'vkGetImageMemoryRequirements')
                : null;
            if (!image)
            {
                return 0;
            }
            const at = wholeAddress(pRequirements);
            guest.set64(at + VkMemoryRequirements.size,
                image.width * image.height * BYTES_PER_TEXEL);
            guest.set64(at + VkMemoryRequirements.alignment, 256);
            // Device-local types only: an image is never mapped.
            guest.set32(at + VkMemoryRequirements.memoryTypeBits, 0b101);
            return 0;
        },

        /** VkResult vkBindImageMemory(VkDevice, VkImage, VkDeviceMemory, VkDeviceSize) */
        vkBindImageMemory: (/** @type {number[]} */ [handle, low, high, memoryLow,
            memoryHigh])=>{
            if (!deviceOf(handle, 'vkBindImageMemory')
                || !objectOf(joinU64(low, high), 'image', 'vkBindImageMemory')
                || !objectOf(joinU64(memoryLow, memoryHigh), 'deviceMemory', 'vkBindImageMemory'))
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            return VkResult.SUCCESS;
        },

        // --- images and views ---

        /**
         * VkResult vkCreateImage(VkDevice, const VkImageCreateInfo*,
         *     const VkAllocationCallbacks*, VkImage*)
         *
         * A two-dimensional single-level single-sample image in a format the
         * GPU has a name for. Anything else is refused by name, because the
         * program will go on to draw with it and a wrong image is a wrong
         * picture with no trace.
         */
        vkCreateImage: (/** @type {number[]} */ [handle, pCreateInfo, , pImage])=>{
            if (!deviceOf(handle, 'vkCreateImage'))
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            const info = wholeAddress(pCreateInfo);
            const I = VkImageCreateInfo;
            const format = guest.u32(info + I.format);
            const gpuFormat = GPU_FORMAT[format];
            const width = guest.u32(info + I.extent + VkExtent3D.width);
            const height = guest.u32(info + I.extent + VkExtent3D.height);
            const refusals = [
                [guest.u32(info + I.imageType) !== VkImageType.TYPE_2D, 'is not 2D'],
                [gpuFormat === undefined, `is in ${formatName(format)}`],
                [guest.u32(info + I.mipLevels) !== 1, 'has more than one mip level'],
                [guest.u32(info + I.arrayLayers) !== 1, 'has more than one layer'],
                [guest.u32(info + I.samples) !== VkSampleCountFlagBits.COUNT_1,
                    'is multisampled'],
            ].filter(([refused])=>refused).map(([, why])=>why);
            if (refusals.length > 0)
            {
                context.diverge(`vkCreateImage refused an image that ${refusals.join(', ')}`);
                return VkResult.ERROR_FEATURE_NOT_PRESENT;
            }
            const surface = context.backend().createSurface({
                width,
                height,
                format: gpuFormat,
                usage: DEPTH_FORMATS.has(format) ? RENDER_ATTACHMENT : undefined,
                label: `image:${formatName(format)}`,
            });
            guest.set64(wholeAddress(pImage), handles.mint(/** @type {Image} */ ({
                kind: 'image', surface, width, height, format, swapchain: null,
            })));
            return VkResult.SUCCESS;
        },

        /**
         * void vkDestroyImage(VkDevice, VkImage, const VkAllocationCallbacks*)
         *
         * A swapchain's images belong to the swapchain, and destroying one
         * directly is a program error the specification leaves undefined.
         */
        vkDestroyImage: (/** @type {number[]} */ [, low, high])=>{
            const handle = joinU64(low, high);
            /** @type {Image | null} */
            const image = handle === 0 ? null : objectOf(handle, 'image', 'vkDestroyImage');
            if (image && image.swapchain !== null)
            {
                context.diverge('vkDestroyImage was given an image owned by a swapchain');
                return 0;
            }
            if (image)
            {
                handles.release(handle);
            }
            return 0;
        },

        /**
         * VkResult vkCreateImageView(VkDevice, const VkImageViewCreateInfo*,
         *     const VkAllocationCallbacks*, VkImageView*)
         */
        vkCreateImageView: (/** @type {number[]} */ [handle, pCreateInfo, , pView])=>{
            if (!deviceOf(handle, 'vkCreateImageView'))
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            const info = wholeAddress(pCreateInfo);
            const image = Number(guest.u64(info + VkImageViewCreateInfo.image));
            if (!objectOf(image, 'image', 'vkCreateImageView'))
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            guest.set64(wholeAddress(pView), handles.mint({
                kind: 'imageView',
                image,
                format: guest.u32(info + VkImageViewCreateInfo.format),
            }));
            return VkResult.SUCCESS;
        },
        vkDestroyImageView: simpleDestroy('imageView', 'vkDestroyImageView'),

        // --- shader modules ---

        /**
         * VkResult vkCreateShaderModule(VkDevice, const VkShaderModuleCreateInfo*,
         *     const VkAllocationCallbacks*, VkShaderModule*)
         *
         * The module is decoded now and kept decoded: creation is where a
         * program hands the bytes over, and what it declares -- a capability
         * with no WebGPU counterpart, an entry point for a stage that does
         * not exist -- is said here, once, where the log can tie it to the
         * pipeline that later cannot be made from it.
         */
        vkCreateShaderModule: (/** @type {number[]} */ [handle, pCreateInfo, , pModule])=>{
            if (!deviceOf(handle, 'vkCreateShaderModule'))
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            const info = wholeAddress(pCreateInfo);
            const size = guest.ptr(info + VkShaderModuleCreateInfo.codeSize);
            const code = guest.ptr(info + VkShaderModuleCreateInfo.pCode);
            const decoded = decodeSpirv(new GuestSpan(guest, code, size));
            if ('error' in decoded)
            {
                context.diverge(`vkCreateShaderModule refused ${size} bytes: ${decoded.error}`);
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            const { module } = decoded;
            const refused = unsupportedCapabilities(module);
            const stages = module.entryPoints
                .map(entry=>`${EXECUTION_MODELS[entry.model] ?? `model ${entry.model}`}`
                    + ` "${entry.name}"`);
            if (refused.length > 0)
            {
                context.diverge(`a SPIR-V ${versionString(module.version)} module`
                    + ` (${stages.join(', ')}) declares ${refused.join(', ')}: no pipeline`
                    + ' can be made from it on WebGPU');
            }
            guest.set64(wholeAddress(pModule), handles.mint({
                kind: 'shaderModule', module, refused,
            }));
            return VkResult.SUCCESS;
        },
        vkDestroyShaderModule: simpleDestroy('shaderModule', 'vkDestroyShaderModule'),

        // --- render passes and framebuffers ---

        /**
         * VkResult vkCreateRenderPass(VkDevice, const VkRenderPassCreateInfo*,
         *     const VkAllocationCallbacks*, VkRenderPass*)
         *
         * Dependencies are read and dropped: WebGPU orders passes itself.
         */
        vkCreateRenderPass: simpleCreate('renderPass', 'vkCreateRenderPass', info=>{
            const R = VkRenderPassCreateInfo;
            const attachmentCount = guest.u32(info + R.attachmentCount);
            const attachmentsAt = guest.ptr(info + R.pAttachments);
            const attachments = Array.from({ length: attachmentCount }, (unused, index)=>{
                const at = attachmentsAt + index * VkAttachmentDescription.SIZE;
                const A = VkAttachmentDescription;
                return {
                    format: guest.u32(at + A.format),
                    loadOp: guest.u32(at + A.loadOp),
                    storeOp: guest.u32(at + A.storeOp),
                    stencilLoadOp: guest.u32(at + A.stencilLoadOp),
                    stencilStoreOp: guest.u32(at + A.stencilStoreOp),
                };
            });
            const subpassCount = guest.u32(info + R.subpassCount);
            const subpassesAt = guest.ptr(info + R.pSubpasses);
            const subpasses = Array.from({ length: subpassCount }, (unused, index)=>{
                const at = subpassesAt + index * VkSubpassDescription.SIZE;
                const P = VkSubpassDescription;
                const colorCount = guest.u32(at + P.colorAttachmentCount);
                const colorsAt = guest.ptr(at + P.pColorAttachments);
                const color = Array.from({ length: colorCount }, (unused2, each)=>guest.u32(
                    colorsAt + each * VkAttachmentReference.SIZE
                        + VkAttachmentReference.attachment))
                    .filter(reference=>reference !== VK_UNUSED);
                const depthAt = guest.ptr(at + P.pDepthStencilAttachment);
                const depth = depthAt === 0
                    ? VK_UNUSED
                    : guest.u32(depthAt + VkAttachmentReference.attachment);
                return { color, depth: depth === VK_UNUSED ? null : depth };
            });
            return { attachments, subpasses };
        }),
        vkDestroyRenderPass: simpleDestroy('renderPass', 'vkDestroyRenderPass'),

        /**
         * VkResult vkCreateFramebuffer(VkDevice, const VkFramebufferCreateInfo*,
         *     const VkAllocationCallbacks*, VkFramebuffer*)
         */
        vkCreateFramebuffer: simpleCreate('framebuffer', 'vkCreateFramebuffer', info=>{
            const F = VkFramebufferCreateInfo;
            return {
                renderPass: Number(guest.u64(info + F.renderPass)),
                attachments: readU64Array(guest, guest.ptr(info + F.pAttachments),
                    guest.u32(info + F.attachmentCount)),
                width: guest.u32(info + F.width),
                height: guest.u32(info + F.height),
            };
        }),
        vkDestroyFramebuffer: simpleDestroy('framebuffer', 'vkDestroyFramebuffer'),

        // --- command pools and buffers ---

        vkCreateCommandPool: simpleCreate('commandPool', 'vkCreateCommandPool',
            ()=>({ buffers: new Set() })),

        /** void vkDestroyCommandPool(VkDevice, VkCommandPool, const VkAllocationCallbacks*) */
        vkDestroyCommandPool: (/** @type {number[]} */ [, low, high])=>{
            const handle = joinU64(low, high);
            /** @type {{ buffers: Set<number> } | null} */
            const pool = handle === 0
                ? null
                : objectOf(handle, 'commandPool', 'vkDestroyCommandPool');
            if (pool)
            {
                pool.buffers.forEach(each=>handles.release(each));
                handles.release(handle);
            }
            return 0;
        },

        /** VkResult vkResetCommandPool(VkDevice, VkCommandPool, VkCommandPoolResetFlags) */
        vkResetCommandPool: (/** @type {number[]} */ [handle, low, high])=>{
            /** @type {{ buffers: Set<number> } | null} */
            const pool = deviceOf(handle, 'vkResetCommandPool')
                ? objectOf(joinU64(low, high), 'commandPool', 'vkResetCommandPool')
                : null;
            if (!pool)
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            for (const each of pool.buffers)
            {
                /** @type {CommandBuffer | null} */
                const buffer = objectOf(each, 'commandBuffer', 'vkResetCommandPool');
                if (buffer)
                {
                    buffer.state = 'initial';
                    buffer.commands = [];
                }
            }
            return VkResult.SUCCESS;
        },

        /**
         * VkResult vkAllocateCommandBuffers(VkDevice, const VkCommandBufferAllocateInfo*,
         *     VkCommandBuffer*)
         *
         * Command buffers are dispatchable: the out-array is an array of
         * pointers, four bytes each, unlike every other handle array here.
         */
        vkAllocateCommandBuffers: (/** @type {number[]} */ [handle, pAllocateInfo, pBuffers])=>{
            if (!deviceOf(handle, 'vkAllocateCommandBuffers'))
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            const info = wholeAddress(pAllocateInfo);
            const A = VkCommandBufferAllocateInfo;
            const poolHandle = Number(guest.u64(info + A.commandPool));
            /** @type {{ buffers: Set<number> } | null} */
            const pool = objectOf(poolHandle, 'commandPool', 'vkAllocateCommandBuffers');
            if (!pool)
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            if (guest.u32(info + A.level) !== VkCommandBufferLevel.PRIMARY)
            {
                context.diverge('vkAllocateCommandBuffers refused secondary command buffers');
                return VkResult.ERROR_FEATURE_NOT_PRESENT;
            }
            const count = guest.u32(info + A.commandBufferCount);
            for (let index = 0; index < count; index++)
            {
                const buffer = handles.mintDispatchable(/** @type {CommandBuffer} */ ({
                    kind: 'commandBuffer', pool: poolHandle, state: 'initial', commands: [],
                }));
                pool.buffers.add(buffer);
                guest.setPtr(wholeAddress(pBuffers) + index * guest.pointerSize, buffer);
            }
            return VkResult.SUCCESS;
        },

        /** void vkFreeCommandBuffers(VkDevice, VkCommandPool, uint32_t, const VkCommandBuffer*) */
        vkFreeCommandBuffers: (/** @type {number[]} */ [, low, high, count, pBuffers])=>{
            /** @type {{ buffers: Set<number> } | null} */
            const pool = objectOf(joinU64(low, high), 'commandPool', 'vkFreeCommandBuffers');
            if (!pool)
            {
                return 0;
            }
            for (const each of readPointers(guest, wholeAddress(pBuffers), count))
            {
                if (each !== 0 && objectOf(each, 'commandBuffer', 'vkFreeCommandBuffers'))
                {
                    pool.buffers.delete(each);
                    handles.release(each);
                }
            }
            return 0;
        },

        /**
         * VkResult vkBeginCommandBuffer(VkCommandBuffer, const VkCommandBufferBeginInfo*)
         *
         * Beginning a buffer that was recorded before resets it. The
         * specification makes that conditional on the pool's reset flag; a
         * program that begins without it has a bug a validation layer would
         * catch, and the useful behaviour here is the one it meant.
         */
        vkBeginCommandBuffer: (/** @type {number[]} */ [handle])=>{
            /** @type {CommandBuffer | null} */
            const buffer = objectOf(handle >>> 0, 'commandBuffer', 'vkBeginCommandBuffer');
            if (!buffer)
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            buffer.state = 'recording';
            buffer.commands = [];
            return VkResult.SUCCESS;
        },

        /** VkResult vkEndCommandBuffer(VkCommandBuffer) */
        vkEndCommandBuffer: (/** @type {number[]} */ [handle])=>{
            const buffer = recording(handle, 'vkEndCommandBuffer');
            if (!buffer)
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            buffer.state = 'executable';
            return VkResult.SUCCESS;
        },

        /** VkResult vkResetCommandBuffer(VkCommandBuffer, VkCommandBufferResetFlags) */
        vkResetCommandBuffer: (/** @type {number[]} */ [handle])=>{
            /** @type {CommandBuffer | null} */
            const buffer = objectOf(handle >>> 0, 'commandBuffer', 'vkResetCommandBuffer');
            if (!buffer)
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            buffer.state = 'initial';
            buffer.commands = [];
            return VkResult.SUCCESS;
        },

        /**
         * void vkCmdBeginRenderPass(VkCommandBuffer, const VkRenderPassBeginInfo*,
         *     VkSubpassContents)
         *
         * The clear values are copied now: the structure is the program's and
         * is gone by the time the buffer is submitted.
         */
        vkCmdBeginRenderPass: (/** @type {number[]} */ [handle, pBeginInfo])=>{
            const buffer = recording(handle, 'vkCmdBeginRenderPass');
            if (!buffer)
            {
                return 0;
            }
            const info = wholeAddress(pBeginInfo);
            const B = VkRenderPassBeginInfo;
            const count = guest.u32(info + B.clearValueCount);
            const valuesAt = guest.ptr(info + B.pClearValues);
            const clearValues = Array.from({ length: count }, (unused, index)=>{
                const at = valuesAt + index * VkClearValue.SIZE;
                return {
                    floats: readF32Array(guest, at, 4),
                    depth: guest.f32(at + VkClearDepthStencilValue.depth),
                    stencil: guest.u32(at + VkClearDepthStencilValue.stencil),
                };
            });
            buffer.commands.push({
                kind: 'beginRenderPass',
                renderPass: Number(guest.u64(info + B.renderPass)),
                framebuffer: Number(guest.u64(info + B.framebuffer)),
                renderArea: readRect2D(guest, info + B.renderArea),
                clearValues,
            });
            return 0;
        },

        /** void vkCmdEndRenderPass(VkCommandBuffer) */
        vkCmdEndRenderPass: (/** @type {number[]} */ [handle])=>{
            recording(handle, 'vkCmdEndRenderPass')?.commands.push({ kind: 'endRenderPass' });
            return 0;
        },

        /** void vkCmdNextSubpass(VkCommandBuffer, VkSubpassContents) */
        vkCmdNextSubpass: (/** @type {number[]} */ [handle])=>{
            if (recording(handle, 'vkCmdNextSubpass'))
            {
                context.diverge('vkCmdNextSubpass does nothing: a render pass runs as its'
                    + ' first subpass only');
            }
            return 0;
        },

        /**
         * void vkCmdSetViewport(VkCommandBuffer, uint32_t first, uint32_t count,
         *     const VkViewport*)
         */
        vkCmdSetViewport: (/** @type {number[]} */ [handle, first, count, pViewports])=>{
            const buffer = recording(handle, 'vkCmdSetViewport');
            if (!buffer)
            {
                return 0;
            }
            if (first !== 0 || count !== 1)
            {
                context.diverge('vkCmdSetViewport set a viewport other than the first: there'
                    + ' is one viewport');
            }
            const at = wholeAddress(pViewports);
            buffer.commands.push({
                kind: 'viewport',
                viewport: {
                    x: guest.f32(at + VkViewport.x),
                    y: guest.f32(at + VkViewport.y),
                    width: guest.f32(at + VkViewport.width),
                    height: guest.f32(at + VkViewport.height),
                    minDepth: guest.f32(at + VkViewport.minDepth),
                    maxDepth: guest.f32(at + VkViewport.maxDepth),
                },
            });
            return 0;
        },

        /** void vkCmdSetScissor(VkCommandBuffer, uint32_t first, uint32_t count, const VkRect2D*) */
        vkCmdSetScissor: (/** @type {number[]} */ [handle, first, count, pScissors])=>{
            const buffer = recording(handle, 'vkCmdSetScissor');
            if (!buffer)
            {
                return 0;
            }
            if (first !== 0 || count !== 1)
            {
                context.diverge('vkCmdSetScissor set a scissor other than the first: there is'
                    + ' one viewport');
            }
            buffer.commands.push({ kind: 'scissor',
                scissor: readRect2D(guest, wholeAddress(pScissors)) });
            return 0;
        },

        /**
         * void vkCmdPipelineBarrier(...)
         *
         * Nothing to do: WebGPU tracks every hazard itself, and a layout
         * transition has no counterpart. Accepted silently because a program
         * issues these on every frame and a divergence per barrier would
         * drown the ones that matter.
         */
        vkCmdPipelineBarrier: (/** @type {number[]} */ [handle])=>{
            recording(handle, 'vkCmdPipelineBarrier');
            return 0;
        },

        // --- VK_KHR_swapchain ---

        /**
         * VkResult vkCreateSwapchainKHR(VkDevice, const VkSwapchainCreateInfoKHR*,
         *     const VkAllocationCallbacks*, VkSwapchainKHR*)
         *
         * The extent becomes the screen: a swapchain is the display, and a
         * program that asks for 1024x768 has decided the resolution the way
         * a Direct3D program decides it with its back buffer.
         */
        vkCreateSwapchainKHR: (/** @type {number[]} */ [handle, pCreateInfo, , pSwapchain])=>{
            const device = deviceOf(handle, 'vkCreateSwapchainKHR');
            if (!device)
            {
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            if (!device.extensions.has('VK_KHR_swapchain'))
            {
                context.diverge('vkCreateSwapchainKHR was called on a device that did not'
                    + ' enable VK_KHR_swapchain');
            }
            const info = wholeAddress(pCreateInfo);
            const S = VkSwapchainCreateInfoKHR;
            const surface = Number(guest.u64(info + S.surface));
            if (!objectOf(surface, 'surface', 'vkCreateSwapchainKHR'))
            {
                return VkResult.ERROR_SURFACE_LOST_KHR;
            }
            const format = guest.u32(info + S.imageFormat);
            if (!SURFACE_FORMATS.some(each=>each.format === format))
            {
                context.diverge(`vkCreateSwapchainKHR refused ${formatName(format)}: the`
                    + ' surface did not offer it');
                return VkResult.ERROR_INITIALIZATION_FAILED;
            }
            const width = guest.u32(info + S.imageExtent + VkExtent2D.width);
            const height = guest.u32(info + S.imageExtent + VkExtent2D.height);
            const count = Math.max(1, guest.u32(info + S.minImageCount));
            const old = Number(guest.u64(info + S.oldSwapchain));
            if (old !== 0)
            {
                /** @type {Swapchain | null} */
                const retired = objectOf(old, 'swapchain', 'vkCreateSwapchainKHR');
                if (retired)
                {
                    retired.retired = true;
                }
            }
            context.resolution?.(width, height);
            const chain = context.backend().createSwapChain({
                count, width, height, format: GPU_FORMAT[format], label: 'swapchain',
            });
            /** @type {Swapchain} */
            const swapchain = { kind: 'swapchain', surface, images: [], next: 0, retired: false };
            const swapchainHandle = handles.mint(swapchain);
            swapchain.images = chain.surfaces.map(each=>handles.mint(/** @type {Image} */ ({
                kind: 'image', surface: each, width, height, format, swapchain: swapchainHandle,
            })));
            guest.set64(wholeAddress(pSwapchain), swapchainHandle);
            return VkResult.SUCCESS;
        },

        /** void vkDestroySwapchainKHR(VkDevice, VkSwapchainKHR, const VkAllocationCallbacks*) */
        vkDestroySwapchainKHR: (/** @type {number[]} */ [, low, high])=>{
            const handle = joinU64(low, high);
            /** @type {Swapchain | null} */
            const swapchain = handle === 0
                ? null
                : objectOf(handle, 'swapchain', 'vkDestroySwapchainKHR');
            if (swapchain)
            {
                swapchain.images.forEach(each=>handles.release(each));
                handles.release(handle);
                swapchain.destroyed = true;
            }
            return 0;
        },

        /** VkResult vkGetSwapchainImagesKHR(VkDevice, VkSwapchainKHR, uint32_t*, VkImage*) */
        vkGetSwapchainImagesKHR: (/** @type {number[]} */ [handle, low, high, pCount,
            pImages])=>{
            /** @type {Swapchain | null} */
            const swapchain = deviceOf(handle, 'vkGetSwapchainImagesKHR')
                ? objectOf(joinU64(low, high), 'swapchain', 'vkGetSwapchainImagesKHR')
                : null;
            if (!swapchain)
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            return enumerate(context, pCount, pImages, swapchain.images, 8,
                (address, image)=>guest.set64(address, image));
        },

        /**
         * VkResult vkAcquireNextImageKHR(VkDevice, VkSwapchainKHR, uint64_t timeout,
         *     VkSemaphore, VkFence, uint32_t* pImageIndex)
         *
         * An image is always available: the backend serialises frames, so the
         * image presented last time is free again by the time this is asked.
         * The semaphore and fence are signalled here and now for the same
         * reason.
         */
        vkAcquireNextImageKHR: (/** @type {number[]} */ [handle, low, high, , , semaphoreLow,
            semaphoreHigh, fenceLow, fenceHigh, pIndex])=>{
            /** @type {Swapchain | null} */
            const swapchain = deviceOf(handle, 'vkAcquireNextImageKHR')
                ? objectOf(joinU64(low, high), 'swapchain', 'vkAcquireNextImageKHR')
                : null;
            if (!swapchain)
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            if (swapchain.retired)
            {
                return VkResult.ERROR_OUT_OF_DATE_KHR;
            }
            guest.set32(wholeAddress(pIndex), swapchain.next);
            swapchain.next = (swapchain.next + 1) % swapchain.images.length;
            signal(joinU64(semaphoreLow, semaphoreHigh), 'vkAcquireNextImageKHR');
            signal(joinU64(fenceLow, fenceHigh), 'vkAcquireNextImageKHR');
            return VkResult.SUCCESS;
        },

        /**
         * VkResult vkQueuePresentKHR(VkQueue, const VkPresentInfoKHR*)
         *
         * The one place the frame ends. There is one display, so one swapchain
         * is presented per call; a program presenting to several at once is
         * told the others were not.
         */
        vkQueuePresentKHR: (/** @type {number[]} */ [handle, pPresentInfo])=>{
            const device = deviceOfQueue(handle, 'vkQueuePresentKHR');
            if (!device)
            {
                return VkResult.ERROR_DEVICE_LOST;
            }
            const info = wholeAddress(pPresentInfo);
            const P = VkPresentInfoKHR;
            const count = guest.u32(info + P.swapchainCount);
            const swapchains = readU64Array(guest, guest.ptr(info + P.pSwapchains), count);
            const indices = readU32Array(guest, guest.ptr(info + P.pImageIndices), count);
            const pResults = guest.ptr(info + P.pResults);
            /** @type {number} */
            let result = VkResult.SUCCESS;
            swapchains.forEach((each, index)=>{
                /** @type {Swapchain | null} */
                const swapchain = objectOf(each, 'swapchain', 'vkQueuePresentKHR');
                /** @type {number} */
                let outcome = VkResult.SUCCESS;
                if (!swapchain)
                {
                    outcome = VkResult.ERROR_DEVICE_LOST;
                }
                else if (swapchain.retired)
                {
                    outcome = VkResult.ERROR_OUT_OF_DATE_KHR;
                }
                else if (index > 0)
                {
                    context.diverge('vkQueuePresentKHR presented the first swapchain only:'
                        + ' there is one display');
                    outcome = VkResult.ERROR_OUT_OF_DATE_KHR;
                }
                else
                {
                    /** @type {Image | null} */
                    const image = objectOf(swapchain.images[indices[index]] ?? 0, 'image',
                        'vkQueuePresentKHR');
                    if (!image)
                    {
                        outcome = VkResult.ERROR_OUT_OF_DATE_KHR;
                    }
                    else
                    {
                        const frame = openFrame(device);
                        frame.present(image.surface);
                        device.journal.push({ kind: 'present', target: image.surface.label });
                        flushFrame(device);
                        context.backend().markPresent();
                        /** @type {import('./physical.js').Surface | null} */
                        const into = objectOf(swapchain.surface, 'surface', 'vkQueuePresentKHR');
                        if (into)
                        {
                            context.shownIn?.(into.hwnd, false, swapchain);
                        }
                    }
                }
                if (pResults !== 0)
                {
                    guest.set32(pResults + index * 4, outcome);
                }
                if (outcome !== VkResult.SUCCESS && result === VkResult.SUCCESS)
                {
                    result = outcome;
                }
            });
            return result;
        },
    };

    return {
        commands,

        /**
         * Whether `vkGetDeviceProcAddr` answers for a name: device-level
         * commands only, and an extension's only when the device enabled it.
         *
         * @param {number} deviceHandle
         * @param {string} name
         * @returns {boolean}
         */
        deviceProcVisible(deviceHandle, name){
            const command = COMMANDS[name];
            const device = /** @type {Device | null} */ (handles.get(deviceHandle, 'device'));
            if (!command || !device || command.level !== 'device')
            {
                return false;
            }
            return !command.extension || (command.extension in DEVICE_EXTENSIONS
                && device.extensions.has(command.extension));
        },

        /**
         * The journal of the last presented frame on a device, for a report and
         * for the tests that evaluate it.
         *
         * @param {number} deviceHandle
         * @returns {JournalEntry[]}
         */
        lastFrame(deviceHandle){
            const device = /** @type {Device | null} */ (handles.get(deviceHandle, 'device'));
            return device ? device.lastFrame : [];
        },
    };
}
