/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Vulkan structures a program passes by pointer, each declared once as
 * vulkan_core.h (and vulkan_win32.h for the surface) declares it and laid
 * out by `system/layout.js` at the process's width: `structsAt(width)` is
 * every one of them as a table of offsets. The commands are stdcall traps in a
 * 32-bit process, and the x64 convention's in a 64-bit one.
 *
 * Three rules of the header produce every offset, and every one of them is a
 * trap for a reader used to the 64-bit build:
 *
 * - **A pointer and a `size_t` are a pointer's size** (`ptr`). So in a 32-bit
 *   process `pNext` is at 4 and the first real field at 8, and a structure of
 *   pointers and counts packs with no padding at all; at 64 bits `pNext` is at 8 and
 *   every count before a pointer has four bytes of padding after it.
 * - **A `VkDeviceSize`, a `uint64_t` and every non-dispatchable handle are
 *   eight bytes, aligned to eight, at either width.** Non-dispatchable
 *   handles are 64-bit even on a 32-bit build - the header says so, in a
 *   `#define` most people never read - so `VkSwapchainCreateInfoKHR.surface`
 *   sits at 16, not 12, with four bytes of padding after `flags`. A
 *   structure holding one is eight-aligned, its size a multiple of eight.
 * - **A dispatchable handle is a pointer.** `VkDevice`, `VkQueue` and
 *   `VkCommandBuffer` are four bytes in a 32-bit process, so there an array of
 *   command buffers is an array of dwords while an array of semaphores is an
 *   array of qwords.
 */

import { struct, union } from '../../../system/layout.js';
import { labelAt } from '../internal/guest-text.js';
import { wholeAddress } from '../../../system/address.js';
import { utf8 } from '../../../system/text.js';

/** @typedef {import('../../../system/layout.js').Declared} Declared */

/** A non-dispatchable handle: a 64-bit value at either width. */
const HANDLE = 'u64';
/** VkDeviceSize. */
const DEVICE_SIZE = 'u64';

/** The two fields every extensible structure begins with. */
const HEAD = /** @type {const} */ ([['sType', 'u32'], ['pNext', 'ptr']]);

/** @param {readonly string[]} names @param {'u32' | 'i32' | 'f32'} kind @returns {Declared[]} */
// cold: as the module loads.
const all = (names, kind)=>names.map(name=>[name, kind]);

// --- base types ------------------------------------------------------------

const VkExtent2D = struct(all(['width', 'height'], 'u32'));
const VkExtent3D = struct(all(['width', 'height', 'depth'], 'u32'));
const VkOffset2D = struct(all(['x', 'y'], 'i32'));
const VkRect2D = struct([['offset', VkOffset2D],
    ['extent', VkExtent2D]]);
const VkViewport = struct(all(['x', 'y', 'width', 'height', 'minDepth', 'maxDepth'],
    'f32'));

// --- instance and device creation -----------------------------------------

/** VK_MAX_EXTENSION_NAME_SIZE and VK_MAX_DESCRIPTION_SIZE. */
const MAX_NAME = 256;

const VkApplicationInfo = struct([...HEAD, ['pApplicationName', 'ptr'],
    ['applicationVersion', 'u32'], ['pEngineName', 'ptr'], ['engineVersion', 'u32'],
    ['apiVersion', 'u32']]);

const VkInstanceCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['pApplicationInfo', 'ptr'], ['enabledLayerCount', 'u32'], ['ppEnabledLayerNames', 'ptr'],
    ['enabledExtensionCount', 'u32'], ['ppEnabledExtensionNames', 'ptr']]);

const VkDeviceQueueCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['queueFamilyIndex', 'u32'], ['queueCount', 'u32'], ['pQueuePriorities', 'ptr']]);

const VkDeviceCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['queueCreateInfoCount', 'u32'], ['pQueueCreateInfos', 'ptr'],
    ['enabledLayerCount', 'u32'], ['ppEnabledLayerNames', 'ptr'],
    ['enabledExtensionCount', 'u32'], ['ppEnabledExtensionNames', 'ptr'],
    ['pEnabledFeatures', 'ptr']]);

const VkExtensionProperties = struct([['extensionName', 'u8', MAX_NAME],
    ['specVersion', 'u32']]);

const VkLayerProperties = struct([['layerName', 'u8', MAX_NAME], ['specVersion', 'u32'],
    ['implementationVersion', 'u32'], ['description', 'u8', MAX_NAME]]);

// --- the physical device ---------------------------------------------------

/**
 * The limits. Three `VkDeviceSize` fields in the middle and three at the end
 * are what make this structure's layout differ from a list of dwords: the
 * first of each run is preceded by four bytes of padding, and everything after
 * it moves. `minMemoryMapAlignment` is the one `size_t`, which is why the
 * 32-bit structure is eight bytes shorter than the 64-bit one.
 */
const VkPhysicalDeviceLimits = struct([
    ...all(['maxImageDimension1D', 'maxImageDimension2D', 'maxImageDimension3D',
        'maxImageDimensionCube', 'maxImageArrayLayers', 'maxTexelBufferElements',
        'maxUniformBufferRange', 'maxStorageBufferRange', 'maxPushConstantsSize',
        'maxMemoryAllocationCount', 'maxSamplerAllocationCount'], 'u32'),
    ['bufferImageGranularity', DEVICE_SIZE], ['sparseAddressSpaceSize', DEVICE_SIZE],
    ...all(['maxBoundDescriptorSets', 'maxPerStageDescriptorSamplers',
        'maxPerStageDescriptorUniformBuffers', 'maxPerStageDescriptorStorageBuffers',
        'maxPerStageDescriptorSampledImages', 'maxPerStageDescriptorStorageImages',
        'maxPerStageDescriptorInputAttachments', 'maxPerStageResources',
        'maxDescriptorSetSamplers', 'maxDescriptorSetUniformBuffers',
        'maxDescriptorSetUniformBuffersDynamic', 'maxDescriptorSetStorageBuffers',
        'maxDescriptorSetStorageBuffersDynamic', 'maxDescriptorSetSampledImages',
        'maxDescriptorSetStorageImages', 'maxDescriptorSetInputAttachments',
        'maxVertexInputAttributes', 'maxVertexInputBindings', 'maxVertexInputAttributeOffset',
        'maxVertexInputBindingStride', 'maxVertexOutputComponents',
        'maxTessellationGenerationLevel', 'maxTessellationPatchSize',
        'maxTessellationControlPerVertexInputComponents',
        'maxTessellationControlPerVertexOutputComponents',
        'maxTessellationControlPerPatchOutputComponents',
        'maxTessellationControlTotalOutputComponents',
        'maxTessellationEvaluationInputComponents', 'maxTessellationEvaluationOutputComponents',
        'maxGeometryShaderInvocations', 'maxGeometryInputComponents',
        'maxGeometryOutputComponents', 'maxGeometryOutputVertices',
        'maxGeometryTotalOutputComponents', 'maxFragmentInputComponents',
        'maxFragmentOutputAttachments', 'maxFragmentDualSrcAttachments',
        'maxFragmentCombinedOutputResources', 'maxComputeSharedMemorySize'], 'u32'),
    ['maxComputeWorkGroupCount', 'u32', 3], ['maxComputeWorkGroupInvocations', 'u32'],
    ['maxComputeWorkGroupSize', 'u32', 3],
    ...all(['subPixelPrecisionBits', 'subTexelPrecisionBits', 'mipmapPrecisionBits',
        'maxDrawIndexedIndexValue', 'maxDrawIndirectCount'], 'u32'),
    ['maxSamplerLodBias', 'f32'], ['maxSamplerAnisotropy', 'f32'], ['maxViewports', 'u32'],
    ['maxViewportDimensions', 'u32', 2], ['viewportBoundsRange', 'f32', 2],
    ['viewportSubPixelBits', 'u32'], ['minMemoryMapAlignment', 'ptr'],
    ['minTexelBufferOffsetAlignment', DEVICE_SIZE],
    ['minUniformBufferOffsetAlignment', DEVICE_SIZE],
    ['minStorageBufferOffsetAlignment', DEVICE_SIZE], ['minTexelOffset', 'i32'],
    ['maxTexelOffset', 'u32'], ['minTexelGatherOffset', 'i32'], ['maxTexelGatherOffset', 'u32'],
    ['minInterpolationOffset', 'f32'], ['maxInterpolationOffset', 'f32'],
    ...all(['subPixelInterpolationOffsetBits', 'maxFramebufferWidth', 'maxFramebufferHeight',
        'maxFramebufferLayers', 'framebufferColorSampleCounts', 'framebufferDepthSampleCounts',
        'framebufferStencilSampleCounts', 'framebufferNoAttachmentsSampleCounts',
        'maxColorAttachments', 'sampledImageColorSampleCounts',
        'sampledImageIntegerSampleCounts', 'sampledImageDepthSampleCounts',
        'sampledImageStencilSampleCounts', 'storageImageSampleCounts', 'maxSampleMaskWords',
        'timestampComputeAndGraphics'], 'u32'),
    ['timestampPeriod', 'f32'],
    ...all(['maxClipDistances', 'maxCullDistances', 'maxCombinedClipAndCullDistances',
        'discreteQueuePriorities'], 'u32'),
    ['pointSizeRange', 'f32', 2], ['lineWidthRange', 'f32', 2], ['pointSizeGranularity', 'f32'],
    ['lineWidthGranularity', 'f32'], ['strictLines', 'u32'], ['standardSampleLocations', 'u32'],
    ['optimalBufferCopyOffsetAlignment', DEVICE_SIZE],
    ['optimalBufferCopyRowPitchAlignment', DEVICE_SIZE], ['nonCoherentAtomSize', DEVICE_SIZE],
]);

const VkPhysicalDeviceSparseProperties = struct(all(['residencyStandard2DBlockShape',
    'residencyStandard2DMultisampleBlockShape', 'residencyStandard3DBlockShape',
    'residencyAlignedMipSize', 'residencyNonResidentStrict'], 'u32'));

/** VK_UUID_SIZE. */
const UUID_SIZE = 16;

const VkPhysicalDeviceProperties = struct([
    ...all(['apiVersion', 'driverVersion', 'vendorID', 'deviceID', 'deviceType'], 'u32'),
    ['deviceName', 'u8', MAX_NAME], ['pipelineCacheUUID', 'u8', UUID_SIZE],
    ['limits', VkPhysicalDeviceLimits],
    ['sparseProperties', VkPhysicalDeviceSparseProperties],
]);

/**
 * Fifty-five `VkBool32`s, in registry order. The order is the layout, so it
 * is listed rather than described.
 */
export const PHYSICAL_DEVICE_FEATURES = Object.freeze([
    'robustBufferAccess', 'fullDrawIndexUint32', 'imageCubeArray', 'independentBlend',
    'geometryShader', 'tessellationShader', 'sampleRateShading', 'dualSrcBlend', 'logicOp',
    'multiDrawIndirect', 'drawIndirectFirstInstance', 'depthClamp', 'depthBiasClamp',
    'fillModeNonSolid', 'depthBounds', 'wideLines', 'largePoints', 'alphaToOne',
    'multiViewport', 'samplerAnisotropy', 'textureCompressionETC2',
    'textureCompressionASTC_LDR', 'textureCompressionBC', 'occlusionQueryPrecise',
    'pipelineStatisticsQuery', 'vertexPipelineStoresAndAtomics', 'fragmentStoresAndAtomics',
    'shaderTessellationAndGeometryPointSize', 'shaderImageGatherExtended',
    'shaderStorageImageExtendedFormats', 'shaderStorageImageMultisample',
    'shaderStorageImageReadWithoutFormat', 'shaderStorageImageWriteWithoutFormat',
    'shaderUniformBufferArrayDynamicIndexing', 'shaderSampledImageArrayDynamicIndexing',
    'shaderStorageBufferArrayDynamicIndexing', 'shaderStorageImageArrayDynamicIndexing',
    'shaderClipDistance', 'shaderCullDistance', 'shaderFloat64', 'shaderInt64', 'shaderInt16',
    'shaderResourceResidency', 'shaderResourceMinLod', 'sparseBinding',
    'sparseResidencyBuffer', 'sparseResidencyImage2D', 'sparseResidencyImage3D',
    'sparseResidency2Samples', 'sparseResidency4Samples', 'sparseResidency8Samples',
    'sparseResidency16Samples', 'sparseResidencyAliased', 'variableMultisampleRate',
    'inheritedQueries',
]);

const VkPhysicalDeviceFeatures = struct(all(PHYSICAL_DEVICE_FEATURES, 'u32'));

const VkFormatProperties = struct(all(['linearTilingFeatures', 'optimalTilingFeatures',
    'bufferFeatures'], 'u32'));

const VkQueueFamilyProperties = struct([
    ...all(['queueFlags', 'queueCount', 'timestampValidBits'], 'u32'),
    ['minImageTransferGranularity', VkExtent3D],
]);

const VkMemoryType = struct(all(['propertyFlags', 'heapIndex'], 'u32'));
/** A `VkDeviceSize` then a dword: sixteen bytes, four of them padding. */
const VkMemoryHeap = struct([['size', DEVICE_SIZE], ['flags', 'u32']]);

/** VK_MAX_MEMORY_TYPES and VK_MAX_MEMORY_HEAPS. */
const MAX_MEMORY_TYPES = 32;
const MAX_MEMORY_HEAPS = 16;

const VkPhysicalDeviceMemoryProperties = struct([['memoryTypeCount', 'u32'],
    ['memoryTypes', VkMemoryType, MAX_MEMORY_TYPES], ['memoryHeapCount', 'u32'],
    ['memoryHeaps', VkMemoryHeap, MAX_MEMORY_HEAPS]]);

// --- surface and swapchain -------------------------------------------------

/** vulkan_win32.h's: the module and the window are a HINSTANCE and an HWND. */
const VkWin32SurfaceCreateInfoKHR = struct([...HEAD, ['flags', 'u32'],
    ['hinstance', 'handle'], ['hwnd', 'handle']]);

const VkSurfaceCapabilitiesKHR = struct([['minImageCount', 'u32'],
    ['maxImageCount', 'u32'], ['currentExtent', VkExtent2D],
    ['minImageExtent', VkExtent2D], ['maxImageExtent', VkExtent2D],
    ...all(['maxImageArrayLayers', 'supportedTransforms', 'currentTransform',
        'supportedCompositeAlpha', 'supportedUsageFlags'], 'u32')]);

const VkSurfaceFormatKHR = struct(all(['format', 'colorSpace'], 'u32'));

const VkSwapchainCreateInfoKHR = struct([...HEAD, ['flags', 'u32'], ['surface', HANDLE],
    ...all(['minImageCount', 'imageFormat', 'imageColorSpace'], 'u32'),
    ['imageExtent', VkExtent2D],
    ...all(['imageArrayLayers', 'imageUsage', 'imageSharingMode', 'queueFamilyIndexCount'],
        'u32'),
    ['pQueueFamilyIndices', 'ptr'],
    ...all(['preTransform', 'compositeAlpha', 'presentMode', 'clipped'], 'u32'),
    ['oldSwapchain', HANDLE]]);

const VkPresentInfoKHR = struct([...HEAD, ['waitSemaphoreCount', 'u32'],
    ['pWaitSemaphores', 'ptr'], ['swapchainCount', 'u32'], ['pSwapchains', 'ptr'],
    ['pImageIndices', 'ptr'], ['pResults', 'ptr']]);

// --- images ----------------------------------------------------------------

const VkImageCreateInfo = struct([...HEAD,
    ...all(['flags', 'imageType', 'format'], 'u32'), ['extent', VkExtent3D],
    ...all(['mipLevels', 'arrayLayers', 'samples', 'tiling', 'usage', 'sharingMode',
        'queueFamilyIndexCount'], 'u32'),
    ['pQueueFamilyIndices', 'ptr'], ['initialLayout', 'u32']]);

const VkComponentMapping = struct(all(['r', 'g', 'b', 'a'], 'u32'));

const VkImageSubresourceRange = struct(all(['aspectMask', 'baseMipLevel', 'levelCount',
    'baseArrayLayer', 'layerCount'], 'u32'));

const VkImageViewCreateInfo = struct([...HEAD, ['flags', 'u32'], ['image', HANDLE],
    ['viewType', 'u32'], ['format', 'u32'], ['components', VkComponentMapping],
    ['subresourceRange', VkImageSubresourceRange]]);

const VkMemoryRequirements = struct([['size', DEVICE_SIZE], ['alignment', DEVICE_SIZE],
    ['memoryTypeBits', 'u32']]);

const VkMemoryAllocateInfo = struct([...HEAD, ['allocationSize', DEVICE_SIZE],
    ['memoryTypeIndex', 'u32']]);

const VkBufferCreateInfo = struct([...HEAD, ['flags', 'u32'], ['size', DEVICE_SIZE],
    ...all(['usage', 'sharingMode', 'queueFamilyIndexCount'], 'u32'),
    ['pQueueFamilyIndices', 'ptr']]);

// --- render passes and framebuffers ---------------------------------------

const VkAttachmentDescription = struct(all(['flags', 'format', 'samples', 'loadOp',
    'storeOp', 'stencilLoadOp', 'stencilStoreOp', 'initialLayout', 'finalLayout'], 'u32'));

const VkAttachmentReference = struct(all(['attachment', 'layout'], 'u32'));

const VkSubpassDescription = struct([
    ...all(['flags', 'pipelineBindPoint', 'inputAttachmentCount'], 'u32'),
    ['pInputAttachments', 'ptr'], ['colorAttachmentCount', 'u32'], ['pColorAttachments', 'ptr'],
    ['pResolveAttachments', 'ptr'], ['pDepthStencilAttachment', 'ptr'],
    ['preserveAttachmentCount', 'u32'], ['pPreserveAttachments', 'ptr'],
]);

const VkSubpassDependency = struct(all(['srcSubpass', 'dstSubpass', 'srcStageMask',
    'dstStageMask', 'srcAccessMask', 'dstAccessMask', 'dependencyFlags'], 'u32'));

const VkRenderPassCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['attachmentCount', 'u32'], ['pAttachments', 'ptr'], ['subpassCount', 'u32'],
    ['pSubpasses', 'ptr'], ['dependencyCount', 'u32'], ['pDependencies', 'ptr']]);

const VkFramebufferCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['renderPass', HANDLE], ['attachmentCount', 'u32'], ['pAttachments', 'ptr'],
    ...all(['width', 'height', 'layers'], 'u32')]);

// --- command buffers -------------------------------------------------------

const VkCommandPoolCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['queueFamilyIndex', 'u32']]);

const VkCommandBufferAllocateInfo = struct([...HEAD, ['commandPool', HANDLE],
    ['level', 'u32'], ['commandBufferCount', 'u32']]);

const VkCommandBufferInheritanceInfo = struct([...HEAD, ['renderPass', HANDLE],
    ['subpass', 'u32'], ['framebuffer', HANDLE],
    ...all(['occlusionQueryEnable', 'queryFlags', 'pipelineStatistics'], 'u32')]);

const VkCommandBufferBeginInfo = struct([...HEAD, ['flags', 'u32'],
    ['pInheritanceInfo', 'ptr']]);

/** A union of four floats, four ints or four uints: sixteen bytes either way. */
const VkClearColorValue = union([['float32', 'f32', 4], ['int32', 'i32', 4], ['uint32', 'u32', 4]]);
const VkClearDepthStencilValue = struct([['depth', 'f32'], ['stencil', 'u32']]);
/** The larger of the two members, which is the colour. */
const VkClearValue = union([['color', VkClearColorValue],
    ['depthStencil', VkClearDepthStencilValue]]);

const VkRenderPassBeginInfo = struct([...HEAD, ['renderPass', HANDLE],
    ['framebuffer', HANDLE], ['renderArea', VkRect2D], ['clearValueCount', 'u32'],
    ['pClearValues', 'ptr']]);

const VkSubmitInfo = struct([...HEAD, ['waitSemaphoreCount', 'u32'],
    ['pWaitSemaphores', 'ptr'], ['pWaitDstStageMask', 'ptr'], ['commandBufferCount', 'u32'],
    ['pCommandBuffers', 'ptr'], ['signalSemaphoreCount', 'u32'], ['pSignalSemaphores', 'ptr']]);

const VkFenceCreateInfo = struct([...HEAD, ['flags', 'u32']]);
const VkSemaphoreCreateInfo = struct([...HEAD, ['flags', 'u32']]);

// --- pipelines ---------------------------------------------------------------

const VkShaderModuleCreateInfo = struct([...HEAD, ['flags', 'u32'], ['codeSize', 'ptr'],
    ['pCode', 'ptr']]);

const VkPipelineShaderStageCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['stage', 'u32'], ['module', HANDLE], ['pName', 'ptr'], ['pSpecializationInfo', 'ptr']]);

const VkVertexInputBindingDescription = struct(all(['binding', 'stride', 'inputRate'],
    'u32'));

const VkVertexInputAttributeDescription = struct(all(['location', 'binding', 'format',
    'offset'], 'u32'));

const VkPipelineVertexInputStateCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['vertexBindingDescriptionCount', 'u32'], ['pVertexBindingDescriptions', 'ptr'],
    ['vertexAttributeDescriptionCount', 'u32'], ['pVertexAttributeDescriptions', 'ptr']]);

const VkPipelineInputAssemblyStateCreateInfo = struct([...HEAD,
    ...all(['flags', 'topology', 'primitiveRestartEnable'], 'u32')]);

const VkPipelineTessellationStateCreateInfo = struct([...HEAD,
    ...all(['flags', 'patchControlPoints'], 'u32')]);

const VkPipelineViewportStateCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['viewportCount', 'u32'], ['pViewports', 'ptr'], ['scissorCount', 'u32'],
    ['pScissors', 'ptr']]);

const VkPipelineRasterizationStateCreateInfo = struct([...HEAD,
    ...all(['flags', 'depthClampEnable', 'rasterizerDiscardEnable', 'polygonMode', 'cullMode',
        'frontFace', 'depthBiasEnable'], 'u32'),
    ...all(['depthBiasConstantFactor', 'depthBiasClamp', 'depthBiasSlopeFactor', 'lineWidth'],
        'f32')]);

const VkPipelineMultisampleStateCreateInfo = struct([...HEAD,
    ...all(['flags', 'rasterizationSamples', 'sampleShadingEnable'], 'u32'),
    ['minSampleShading', 'f32'], ['pSampleMask', 'ptr'],
    ...all(['alphaToCoverageEnable', 'alphaToOneEnable'], 'u32')]);

const VkStencilOpState = struct(all(['failOp', 'passOp', 'depthFailOp', 'compareOp',
    'compareMask', 'writeMask', 'reference'], 'u32'));

const VkPipelineDepthStencilStateCreateInfo = struct([...HEAD,
    ...all(['flags', 'depthTestEnable', 'depthWriteEnable', 'depthCompareOp',
        'depthBoundsTestEnable', 'stencilTestEnable'], 'u32'),
    ['front', VkStencilOpState], ['back', VkStencilOpState],
    ...all(['minDepthBounds', 'maxDepthBounds'], 'f32')]);

const VkPipelineColorBlendAttachmentState = struct(all(['blendEnable',
    'srcColorBlendFactor', 'dstColorBlendFactor', 'colorBlendOp', 'srcAlphaBlendFactor',
    'dstAlphaBlendFactor', 'alphaBlendOp', 'colorWriteMask'], 'u32'));

const VkPipelineColorBlendStateCreateInfo = struct([...HEAD,
    ...all(['flags', 'logicOpEnable', 'logicOp', 'attachmentCount'], 'u32'),
    ['pAttachments', 'ptr'], ['blendConstants', 'f32', 4]]);

const VkPipelineDynamicStateCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['dynamicStateCount', 'u32'], ['pDynamicStates', 'ptr']]);

const VkPushConstantRange = struct(all(['stageFlags', 'offset', 'size'], 'u32'));

const VkPipelineLayoutCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['setLayoutCount', 'u32'], ['pSetLayouts', 'ptr'], ['pushConstantRangeCount', 'u32'],
    ['pPushConstantRanges', 'ptr']]);

const VkDescriptorSetLayoutBinding = struct([
    ...all(['binding', 'descriptorType', 'descriptorCount', 'stageFlags'], 'u32'),
    ['pImmutableSamplers', 'ptr'],
]);

const VkDescriptorSetLayoutCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['bindingCount', 'u32'], ['pBindings', 'ptr']]);

/**
 * Ten pointers to state blocks, then two handles: in a 32-bit process
 * `layout` is the first eight-byte field and sits at 56 after the pointers
 * pack with no gap.
 */
const VkGraphicsPipelineCreateInfo = struct([...HEAD, ['flags', 'u32'],
    ['stageCount', 'u32'], ['pStages', 'ptr'], ['pVertexInputState', 'ptr'],
    ['pInputAssemblyState', 'ptr'], ['pTessellationState', 'ptr'], ['pViewportState', 'ptr'],
    ['pRasterizationState', 'ptr'], ['pMultisampleState', 'ptr'],
    ['pDepthStencilState', 'ptr'], ['pColorBlendState', 'ptr'], ['pDynamicState', 'ptr'],
    ['layout', HANDLE], ['renderPass', HANDLE], ['subpass', 'u32'],
    ['basePipelineHandle', HANDLE], ['basePipelineIndex', 'i32']]);

const LAYOUTS = Object.freeze({
    VkExtent2D, VkExtent3D, VkOffset2D, VkRect2D, VkViewport, VkApplicationInfo,
    VkInstanceCreateInfo, VkDeviceQueueCreateInfo, VkDeviceCreateInfo, VkExtensionProperties,
    VkLayerProperties, VkPhysicalDeviceLimits, VkPhysicalDeviceSparseProperties,
    VkPhysicalDeviceProperties, VkPhysicalDeviceFeatures, VkFormatProperties,
    VkQueueFamilyProperties, VkMemoryType, VkMemoryHeap, VkPhysicalDeviceMemoryProperties,
    VkWin32SurfaceCreateInfoKHR, VkSurfaceCapabilitiesKHR, VkSurfaceFormatKHR,
    VkSwapchainCreateInfoKHR, VkPresentInfoKHR, VkImageCreateInfo, VkComponentMapping,
    VkImageSubresourceRange, VkImageViewCreateInfo, VkMemoryRequirements, VkMemoryAllocateInfo,
    VkBufferCreateInfo, VkAttachmentDescription, VkAttachmentReference, VkSubpassDescription,
    VkSubpassDependency, VkRenderPassCreateInfo, VkFramebufferCreateInfo, VkCommandPoolCreateInfo,
    VkCommandBufferAllocateInfo, VkCommandBufferInheritanceInfo, VkCommandBufferBeginInfo,
    VkClearColorValue, VkClearDepthStencilValue, VkClearValue, VkRenderPassBeginInfo,
    VkSubmitInfo, VkFenceCreateInfo, VkSemaphoreCreateInfo, VkShaderModuleCreateInfo,
    VkPipelineShaderStageCreateInfo, VkVertexInputBindingDescription,
    VkVertexInputAttributeDescription, VkPipelineVertexInputStateCreateInfo,
    VkPipelineInputAssemblyStateCreateInfo, VkPipelineTessellationStateCreateInfo,
    VkPipelineViewportStateCreateInfo, VkPipelineRasterizationStateCreateInfo,
    VkPipelineMultisampleStateCreateInfo, VkStencilOpState, VkPipelineDepthStencilStateCreateInfo,
    VkPipelineColorBlendAttachmentState, VkPipelineColorBlendStateCreateInfo,
    VkPipelineDynamicStateCreateInfo, VkPushConstantRange, VkPipelineLayoutCreateInfo,
    VkDescriptorSetLayoutBinding, VkDescriptorSetLayoutCreateInfo, VkGraphicsPipelineCreateInfo,
});

/** @typedef {{ readonly [name in keyof typeof LAYOUTS]:
 *     import('../../../system/layout.js').Table }} Structs */

/** @type {Map<number, Structs>} */
const laid = new Map();

/** @param {number} width @returns {Structs} */
function layAt(width){
    /** @type {Record<string, import('../../../system/layout.js').Table>} */
    const tables = {};
    for (const name of /** @type {(keyof typeof LAYOUTS)[]} */ (Object.keys(LAYOUTS)))
    {
        tables[name] = LAYOUTS[name].at(width);
    }
    laid.set(width, /** @type {Structs} */ (Object.freeze(tables)));
    return /** @type {Structs} */ (tables);
}

/**
 * Every structure's offsets in a process of `width`-byte pointers, made once a width.
 *
 * @param {number} width @returns {Structs}
 */
export const structsAt = width=>laid.get(width) ?? layAt(width);

// --- reading and writing ----------------------------------------------------

/** @typedef {import('../../../system/port.js').Port} Port */

/** @param {number} low @param {number} high @returns {number} two stack words as one */
export function joinU64(low, high){
    return (low >>> 0) + (high >>> 0) * 0x100000000;
}

/**
 * A NUL-terminated string, read up to `max` bytes a window at a time, so one
 * at the end of what the program allocated is not read past. Vulkan strings
 * are UTF-8; the names that matter here are ASCII.
 *
 * @param {Port} guest @param {number} address @param {number} [max]
 * @returns {string}
 */
export function utf8Name(guest, address, max = 256){
    if (address === 0)
    {
        return '';
    }
    return labelAt(guest, address, max);
}

/**
 * A string into a fixed field, NUL-padded to the field's width so that a
 * program reading the whole field finds nothing stale after the terminator.
 *
 * @param {Port} guest @param {number} address @param {string} value
 * @param {number} width
 */
export function writeFixedString(guest, address, value, width){
    const field = new Uint8Array(width);
    field.set(utf8.encode(value).subarray(0, width - 1));
    guest.setBytes(wholeAddress(address), field);
}

/**
 * The array of string pointers behind an `enabled*Count`/`ppEnabled*Names`
 * pair.
 *
 * @param {Port} guest @param {number} count @param {number} array
 * @returns {string[]}
 */
export function readStringArray(guest, count, array){
    const names = [];
    for (let index = 0; index < count; index++)
    {
        names.push(utf8Name(guest, guest.ptr(array + index * guest.pointerSize)));
    }
    return names;
}

/** @param {Port} guest @param {number} address @param {number} count */
export function readU32Array(guest, address, count){
    return Array.from({ length: count }, (unused, index)=>guest.u32(address + index * 4));
}

/** An array of dispatchable handles. @param {Port} guest @param {number} address
 * @param {number} count */
export function dispatchablesAt(guest, address, count){
    const found = [];
    for (let index = 0; index < count; index++)
    {
        found.push(guest.ptr(address + index * guest.pointerSize));
    }
    return found;
}

/** @param {Port} guest @param {number} address @param {number} count */
export function readU64Array(guest, address, count){
    return Array.from({ length: count }, (unused, index)=>Number(guest.u64(address + index * 8)));
}

/** @param {Port} guest @param {number} address @param {number} count */
export function readF32Array(guest, address, count){
    return guest.f32s(address, count, /** @type {number[]} */ (new Array(count)));
}

/**
 * @param {Port} guest @param {number} address
 * @returns {{ x: number, y: number, width: number, height: number }}
 */
export function readRect2D(guest, address){
    const { VkRect2D: rect, VkOffset2D: offset, VkExtent2D: extent } = structsAt(guest.pointerSize);
    return {
        x: guest.i32(address + rect.offset + offset.x),
        y: guest.i32(address + rect.offset + offset.y),
        width: guest.u32(address + rect.extent + extent.width),
        height: guest.u32(address + rect.extent + extent.height),
    };
}

/**
 * @param {Port} guest @param {number} address
 * @param {{ width: number, height: number }} extent
 */
export function writeExtent2D(guest, address, extent){
    const at = structsAt(guest.pointerSize).VkExtent2D;
    guest.set32(address + at.width, extent.width);
    guest.set32(address + at.height, extent.height);
}
