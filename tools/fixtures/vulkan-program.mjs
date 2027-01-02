/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Vulkan program that shows a frame of each colour, cleared by a render pass, and stays with
 * the last. A call that fails ends it, its exit code not 0.
 */

import { structsAt } from '../../modules/core/src/layers/graphics/vulkan/structs.js';
import { VkFormat, VkImageLayout } from '../../modules/core/src/layers/graphics/vulkan/constants.js';
import { at, held, u32, widthProgram } from './width-program.mjs';

/** The program is a 32-bit one. */
const V = structsAt(4);

const WS_POPUP_VISIBLE = 0x90000000;
/** The images of the swapchain, taken in turn. */
const IMAGES = 2;

/** @param {number} value */
const bits = value=>new Uint32Array(new Float32Array([value]).buffer)[0];

/**
 * @param {{ width: number, height: number, colours: number[] }} shape  each 0xRRGGBB
 * @returns {Uint8Array}
 */
export function vulkanProgram({ width, height, colours }){
    /** @param {Record<string, number>} layout @param {Record<string, number>} fields */
    const filled = (layout, fields)=>{
        const bytes = new Array(layout.SIZE).fill(0);
        for (const [name, value] of Object.entries(fields))
        {
            u32(value).forEach((byte, i)=>{
                bytes[/** @type {number} */ (layout[name]) + i] = byte;
            });
        }
        return bytes;
    };
    const images = Array.from({ length: IMAGES }, (_, i)=>i);
    const layouts = /** @type {Record<string, any>} */ (V);
    /** @type {Record<string, [string, Record<string, number>, Record<string, string>?]>} */
    const structures = {
        instanceInfo: ['VkInstanceCreateInfo', { enabledExtensionCount: 2 },
            { ppEnabledExtensionNames: 'instanceNames' }],
        queueInfo: ['VkDeviceQueueCreateInfo', { queueCount: 1 },
            { pQueuePriorities: 'priority' }],
        deviceInfo: ['VkDeviceCreateInfo', { queueCreateInfoCount: 1, enabledExtensionCount: 1 },
            { pQueueCreateInfos: 'queueInfo', ppEnabledExtensionNames: 'deviceNames' }],
        surfaceInfo: ['VkWin32SurfaceCreateInfoKHR', {}],
        chainInfo: ['VkSwapchainCreateInfoKHR', { minImageCount: IMAGES,
            imageFormat: VkFormat.B8G8R8A8_UNORM, imageArrayLayers: 1, imageUsage: 0x10,
            clipped: 1 }],
        attachment: ['VkAttachmentDescription', { format: VkFormat.B8G8R8A8_UNORM, samples: 1,
            loadOp: 1, stencilLoadOp: 2, stencilStoreOp: 1,
            finalLayout: VkImageLayout.PRESENT_SRC_KHR }],
        reference: ['VkAttachmentReference', { layout: VkImageLayout.COLOR_ATTACHMENT_OPTIMAL }],
        subpass: ['VkSubpassDescription', { colorAttachmentCount: 1 },
            { pColorAttachments: 'reference' }],
        passInfo: ['VkRenderPassCreateInfo', { attachmentCount: 1, subpassCount: 1 },
            { pAttachments: 'attachment', pSubpasses: 'subpass' }],
        poolInfo: ['VkCommandPoolCreateInfo', { flags: 2 }],
        buffersInfo: ['VkCommandBufferAllocateInfo', { commandBufferCount: 1 }],
        beginInfo: ['VkCommandBufferBeginInfo', { flags: 1 }],
        passBegin: ['VkRenderPassBeginInfo', { clearValueCount: 1 }, { pClearValues: 'clear' }],
        submitInfo: ['VkSubmitInfo', { commandBufferCount: 1 }, { pCommandBuffers: 'buffer' }],
        presentInfo: ['VkPresentInfoKHR', { swapchainCount: 1 },
            { pSwapchains: 'chain', pImageIndices: 'index' }],
        ...Object.fromEntries(images.flatMap(i=>[
            [`viewInfo${i}`, ['VkImageViewCreateInfo', { viewType: 1,
                format: VkFormat.B8G8R8A8_UNORM }]],
            [`frameInfo${i}`, ['VkFramebufferCreateInfo', { attachmentCount: 1, width, height,
                layers: 1 }, { pAttachments: `view${i}` }]]])),
    };
    const handles = ['instance', 'physical', 'device', 'queue', 'surface', 'chain', 'pass', 'pool',
        'buffer', 'window', 'index', 'count', ...images.flatMap(i=>[`view${i}`, `frame${i}`])];
    return widthProgram(32, {
        imports: {
            'KERNEL32.dll': ['Sleep', 'ExitProcess'],
            'USER32.dll': ['CreateWindowExA', 'InvalidateRect', 'UpdateWindow'],
            'vulkan-1.dll': ['vkCreateInstance', 'vkEnumeratePhysicalDevices', 'vkCreateDevice',
                'vkGetDeviceQueue', 'vkCreateWin32SurfaceKHR', 'vkCreateSwapchainKHR',
                'vkGetSwapchainImagesKHR', 'vkCreateImageView', 'vkCreateRenderPass',
                'vkCreateFramebuffer', 'vkCreateCommandPool', 'vkAllocateCommandBuffers',
                'vkAcquireNextImageKHR', 'vkBeginCommandBuffer', 'vkCmdBeginRenderPass',
                'vkCmdEndRenderPass', 'vkEndCommandBuffer', 'vkQueueSubmit', 'vkQueuePresentKHR'],
        },
        text: { className: 'STATIC', surfaceName: 'VK_KHR_surface',
            win32Name: 'VK_KHR_win32_surface', chainName: 'VK_KHR_swapchain' },
        data: {
            ...Object.fromEntries(handles.map(name=>[name, 8])),
            instanceNames: 8, deviceNames: 4, priority: u32(bits(1)), clear: 16,
            images: 8 * IMAGES,
            ...Object.fromEntries(Object.entries(structures).map(([name, [layout, fields]])=>
                [name, filled(layouts[layout], fields)])),
        },
    }, w=>{
        /** @param {string} name @param {any[]} args */
        const call = (name, ...args)=>{
            w.call(name, args);
            w.test();
            w.jump('jnz', 'failed');
        };
        /** What a handle holds, into a field. @param {string} name @param {string} field @param {string} from */
        const put = (name, field, from)=>{
            w.load(from);
            w.keep(name, layouts[structures[name][0]][field]);
        };
        /** A handle of 64 bits as an argument. @param {string} name */
        const wide = name=>[held(name), 0];
        for (const [i, name] of ['surfaceName', 'win32Name'].entries())
        {
            w.address(name);
            w.keep('instanceNames', 4 * i);
        }
        w.address('chainName');
        w.keep('deviceNames');
        for (const [name, [layout, , pointers = {}]] of Object.entries(structures))
        {
            for (const [field, to] of Object.entries(pointers))
            {
                w.address(to);
                w.keep(name, layouts[layout][field]);
            }
        }
        w.call('CreateWindowExA', [0, at('className'), at('className'), WS_POPUP_VISIBLE, 0, 0,
            width, height, 0, 0, 0, 0]);
        w.keep('window');
        call('vkCreateInstance', at('instanceInfo'), 0, at('instance'));
        w.store('count', 0, 1);
        call('vkEnumeratePhysicalDevices', held('instance'), at('count'), at('physical'));
        call('vkCreateDevice', held('physical'), at('deviceInfo'), 0, at('device'));
        w.call('vkGetDeviceQueue', [held('device'), 0, 0, at('queue')]);
        put('surfaceInfo', 'hwnd', 'window');
        call('vkCreateWin32SurfaceKHR', held('instance'), at('surfaceInfo'), 0, at('surface'));
        put('chainInfo', 'surface', 'surface');
        w.store('chainInfo', V.VkSwapchainCreateInfoKHR.imageExtent, width);
        w.store('chainInfo', V.VkSwapchainCreateInfoKHR.imageExtent + 4, height);
        call('vkCreateSwapchainKHR', held('device'), at('chainInfo'), 0, at('chain'));
        w.store('count', 0, IMAGES);
        call('vkGetSwapchainImagesKHR', held('device'), ...wide('chain'), at('count'),
            at('images'));
        call('vkCreateRenderPass', held('device'), at('passInfo'), 0, at('pass'));
        for (const i of images)
        {
            const view = `viewInfo${i}`;
            w.copy('images', 8 * i, 'index');
            put(view, 'image', 'index');
            w.store(view, V.VkImageViewCreateInfo.subresourceRange, 1);
            w.store(view, V.VkImageViewCreateInfo.subresourceRange + 8, 1);
            w.store(view, V.VkImageViewCreateInfo.subresourceRange + 16, 1);
            call('vkCreateImageView', held('device'), at(view), 0, at(`view${i}`));
            put(`frameInfo${i}`, 'renderPass', 'pass');
            call('vkCreateFramebuffer', held('device'), at(`frameInfo${i}`), 0, at(`frame${i}`));
        }
        call('vkCreateCommandPool', held('device'), at('poolInfo'), 0, at('pool'));
        put('buffersInfo', 'commandPool', 'pool');
        call('vkAllocateCommandBuffers', held('device'), at('buffersInfo'), at('buffer'));
        put('passBegin', 'renderPass', 'pass');
        w.store('passBegin', V.VkRenderPassBeginInfo.renderArea + 8, width);
        w.store('passBegin', V.VkRenderPassBeginInfo.renderArea + 12, height);
        for (const [i, colour] of colours.entries())
        {
            [colour >>> 16, colour >>> 8 & 0xff, colour & 0xff, 255].forEach((value, k)=>
                w.store('clear', 4 * k, bits(value / 255)));
            call('vkAcquireNextImageKHR', held('device'), ...wide('chain'), 0xffffffff, 0xffffffff,
                0, 0, 0, 0, at('index'));
            put('passBegin', 'framebuffer', `frame${i % IMAGES}`);
            call('vkBeginCommandBuffer', held('buffer'), at('beginInfo'));
            w.call('vkCmdBeginRenderPass', [held('buffer'), at('passBegin'), 0]);
            w.call('vkCmdEndRenderPass', [held('buffer')]);
            call('vkEndCommandBuffer', held('buffer'));
            call('vkQueueSubmit', held('queue'), 1, at('submitInfo'), 0, 0);
            call('vkQueuePresentKHR', held('queue'), at('presentInfo'));
        }
        // Painted once more: its picture is the swapchain's, whatever GDI has of it.
        w.call('InvalidateRect', [held('window'), 0, 1]);
        w.call('UpdateWindow', [held('window')]);
        w.call('Sleep', [0x7fffffff]);
        w.label('failed');
        w.fold();
        w.exit();
    });
}
