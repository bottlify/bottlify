/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The extensions this implementation reports, and the entry points each one
 * adds.
 *
 * The list is the contract with a program in two directions at once. A name
 * in `glGetString(GL_EXTENSIONS)` is a promise that every function the
 * extension defines is obtainable through wglGetProcAddress; a program that
 * finds the name and then a null pointer crashes on the first call. And a
 * name absent from the string is a promise that the pointer is null, which
 * a program uses to choose a slower path. So what is listed here is exactly
 * what `context.js` implements and `exports.js` marshals, no more, and the
 * test checks all three agree.
 *
 * Extension functions are exported from the same synthesised module as the
 * core ones -- a module is the only thing that has addresses -- so their
 * stack sizes are written down here in the same form as the core table, and
 * for the same reason: a wrong count is a process lost far from the call.
 *
 * A suffixed name is its extension's and an unsuffixed one its version's:
 * `glActiveTextureARB` is answered because GL_ARB_multitexture is reported,
 * `glActiveTexture` because the version (2.1) includes OpenGL 1.3. A
 * version's functions past 1.1 are obtained the same way an extension's are,
 * since OPENGL32.dll exports 1.1 alone, and are listed here under
 * `GL_VERSIONS`, which the extension string does not name.
 */

import { GL_EXTENSION_COMMANDS, GL_FEATURE_COMMANDS, GL_SIGNATURES } from './registry.js';

/**
 * An extension's commands as the registry lists them: for the extensions
 * reported whole, whose every command answers here, each spelt as the
 * extension spells it (an ARB name is the core function's handler,
 * `exports.js`).
 *
 * @param {string} name
 * @returns {string[]}
 */
const registryCommands = name=>(GL_EXTENSION_COMMANDS[name] ?? '').split(' ').filter(Boolean);

/**
 * A command's arguments as the registry declares them (`registry.js`), a
 * letter each, or undefined for a name it does not have: an extension's
 * command no table here sizes takes its size from it (`EXTENSION_WORDS`).
 * `registry.test.js` holds the tables to it for every name both have.
 *
 * @param {string} name
 * @returns {string | undefined}
 */
const registryArguments = name=>GL_SIGNATURES[name]?.split(':')[1];

/**
 * The stack words a command takes on a 32-bit caller's stack: a double and a
 * 64-bit integer two, anything else one.
 *
 * @param {string} name
 * @returns {number | undefined}
 */
export function registryWords(name){
    const letters = registryArguments(name);
    return letters === undefined ? undefined
        : [...letters].reduce((sum, letter)=>sum + (letter === 'd' || letter === 'l' ? 2 : 1), 0);
}

/** GL_ARB_shader_objects' functions and their stack words. */
/** @type {readonly [string, number][]} */
const SHADER_OBJECT_WORDS = [
    ['glDeleteObjectARB', 1], ['glGetHandleARB', 1], ['glDetachObjectARB', 2],
    ['glCreateShaderObjectARB', 1], ['glShaderSourceARB', 4], ['glCompileShaderARB', 1],
    ['glCreateProgramObjectARB', 0], ['glAttachObjectARB', 2], ['glLinkProgramARB', 1],
    ['glUseProgramObjectARB', 1], ['glValidateProgramARB', 1],
    ...[1, 2, 3, 4].flatMap(n=>/** @type {[string, number][]} */ ([
        [`glUniform${n}fARB`, 1 + n], [`glUniform${n}iARB`, 1 + n], [`glUniform${n}fvARB`, 3],
        [`glUniform${n}ivARB`, 3]])),
    ['glUniformMatrix2fvARB', 4], ['glUniformMatrix3fvARB', 4], ['glUniformMatrix4fvARB', 4],
    ['glGetObjectParameterfvARB', 3], ['glGetObjectParameterivARB', 3], ['glGetInfoLogARB', 4],
    ['glGetAttachedObjectsARB', 4], ['glGetUniformLocationARB', 2], ['glGetActiveUniformARB', 7],
    ['glGetUniformfvARB', 3], ['glGetUniformivARB', 3], ['glGetShaderSourceARB', 4],
];

/**
 * GL_ARB_vertex_shader's generic attribute calls, which GL_ARB_vertex_program
 * defines under the same names: a program that finds the one finds them all.
 */
const VERTEX_ATTRIB_ARB = [
    'glVertexAttrib1sARB', 'glVertexAttrib1fARB', 'glVertexAttrib1dARB',
    'glVertexAttrib2sARB', 'glVertexAttrib2fARB', 'glVertexAttrib2dARB',
    'glVertexAttrib3sARB', 'glVertexAttrib3fARB', 'glVertexAttrib3dARB',
    'glVertexAttrib4sARB', 'glVertexAttrib4fARB', 'glVertexAttrib4dARB',
    'glVertexAttrib4NubARB',
    'glVertexAttrib1svARB', 'glVertexAttrib1fvARB', 'glVertexAttrib1dvARB',
    'glVertexAttrib2svARB', 'glVertexAttrib2fvARB', 'glVertexAttrib2dvARB',
    'glVertexAttrib3svARB', 'glVertexAttrib3fvARB', 'glVertexAttrib3dvARB',
    'glVertexAttrib4bvARB', 'glVertexAttrib4svARB', 'glVertexAttrib4ivARB',
    'glVertexAttrib4ubvARB', 'glVertexAttrib4usvARB', 'glVertexAttrib4uivARB',
    'glVertexAttrib4fvARB', 'glVertexAttrib4dvARB',
    'glVertexAttrib4NbvARB', 'glVertexAttrib4NsvARB', 'glVertexAttrib4NivARB',
    'glVertexAttrib4NubvARB', 'glVertexAttrib4NusvARB', 'glVertexAttrib4NuivARB',
    'glVertexAttribPointerARB', 'glEnableVertexAttribArrayARB',
    'glDisableVertexAttribArrayARB',
    'glGetVertexAttribdvARB', 'glGetVertexAttribfvARB', 'glGetVertexAttribivARB',
    'glGetVertexAttribPointervARB',
];

/** GL extensions: name -> the functions it defines. */
export const GL_EXTENSIONS = Object.freeze({
    GL_ARB_multitexture: [
        'glActiveTextureARB', 'glClientActiveTextureARB',
        'glMultiTexCoord1dARB', 'glMultiTexCoord1dvARB', 'glMultiTexCoord1fARB',
        'glMultiTexCoord1fvARB', 'glMultiTexCoord1iARB', 'glMultiTexCoord1ivARB',
        'glMultiTexCoord1sARB', 'glMultiTexCoord1svARB',
        'glMultiTexCoord2dARB', 'glMultiTexCoord2dvARB', 'glMultiTexCoord2fARB',
        'glMultiTexCoord2fvARB', 'glMultiTexCoord2iARB', 'glMultiTexCoord2ivARB',
        'glMultiTexCoord2sARB', 'glMultiTexCoord2svARB',
        'glMultiTexCoord3dARB', 'glMultiTexCoord3dvARB', 'glMultiTexCoord3fARB',
        'glMultiTexCoord3fvARB', 'glMultiTexCoord3iARB', 'glMultiTexCoord3ivARB',
        'glMultiTexCoord3sARB', 'glMultiTexCoord3svARB',
        'glMultiTexCoord4dARB', 'glMultiTexCoord4dvARB', 'glMultiTexCoord4fARB',
        'glMultiTexCoord4fvARB', 'glMultiTexCoord4iARB', 'glMultiTexCoord4ivARB',
        'glMultiTexCoord4sARB', 'glMultiTexCoord4svARB',
    ],
    GL_ARB_texture_env_add: [],
    GL_EXT_texture_env_add: [],
    GL_ARB_texture_env_combine: [],
    GL_EXT_texture_env_combine: [],
    GL_ARB_texture_env_dot3: [],
    GL_ARB_texture_compression: [
        'glCompressedTexImage1DARB', 'glCompressedTexImage2DARB', 'glCompressedTexImage3DARB',
        'glCompressedTexSubImage1DARB', 'glCompressedTexSubImage2DARB',
        'glCompressedTexSubImage3DARB', 'glGetCompressedTexImageARB',
    ],
    GL_EXT_texture_compression_s3tc: [],
    // Formats kept as their own bytes (`formats.js`), each whole: its images,
    // its client layouts both ways, its sampling.
    GL_EXT_texture_shared_exponent: [],
    GL_ARB_texture_compression_rgtc: [],
    GL_EXT_texture_compression_rgtc: [],
    GL_ARB_texture_compression_bptc: [],
    GL_ARB_vertex_buffer_object: [
        'glBindBufferARB', 'glDeleteBuffersARB', 'glGenBuffersARB', 'glIsBufferARB',
        'glBufferDataARB', 'glBufferSubDataARB', 'glGetBufferSubDataARB', 'glMapBufferARB',
        'glUnmapBufferARB', 'glGetBufferParameterivARB', 'glGetBufferPointervARB',
    ],
    GL_EXT_compiled_vertex_array: ['glLockArraysEXT', 'glUnlockArraysEXT'],
    GL_ARB_texture_cube_map: [],
    GL_EXT_texture_cube_map: [],
    GL_EXT_secondary_color: [
        'glSecondaryColor3bEXT', 'glSecondaryColor3bvEXT', 'glSecondaryColor3dEXT',
        'glSecondaryColor3dvEXT', 'glSecondaryColor3fEXT', 'glSecondaryColor3fvEXT',
        'glSecondaryColor3iEXT', 'glSecondaryColor3ivEXT', 'glSecondaryColor3sEXT',
        'glSecondaryColor3svEXT', 'glSecondaryColor3ubEXT', 'glSecondaryColor3ubvEXT',
        'glSecondaryColor3uiEXT', 'glSecondaryColor3uivEXT', 'glSecondaryColor3usEXT',
        'glSecondaryColor3usvEXT', 'glSecondaryColorPointerEXT',
    ],
    GL_EXT_fog_coord: [
        'glFogCoordfEXT', 'glFogCoordfvEXT', 'glFogCoorddEXT', 'glFogCoorddvEXT',
        'glFogCoordPointerEXT',
    ],
    GL_EXT_draw_range_elements: ['glDrawRangeElementsEXT'],
    // The copies of 1.1 and 1.2 under their first names, which programs of
    // the era ask for by them (Wine's opengl32 test_getprocaddress: RuneScape).
    GL_EXT_copy_texture: [
        'glCopyTexImage1DEXT', 'glCopyTexImage2DEXT', 'glCopyTexSubImage1DEXT',
        'glCopyTexSubImage2DEXT', 'glCopyTexSubImage3DEXT',
    ],
    GL_EXT_blend_color: ['glBlendColorEXT'],
    GL_EXT_blend_minmax: ['glBlendEquationEXT'],
    GL_EXT_blend_subtract: [],
    GL_EXT_blend_func_separate: ['glBlendFuncSeparateEXT'],
    GL_ARB_texture_non_power_of_two: [],
    GL_ARB_framebuffer_object: [
        'glIsRenderbuffer', 'glBindRenderbuffer', 'glDeleteRenderbuffers', 'glGenRenderbuffers',
        'glRenderbufferStorage', 'glGetRenderbufferParameteriv', 'glIsFramebuffer',
        'glBindFramebuffer', 'glDeleteFramebuffers', 'glGenFramebuffers',
        'glCheckFramebufferStatus', 'glFramebufferTexture1D', 'glFramebufferTexture2D',
        'glFramebufferTexture3D', 'glFramebufferRenderbuffer',
        'glGetFramebufferAttachmentParameteriv', 'glGenerateMipmap', 'glBlitFramebuffer',
        'glRenderbufferStorageMultisample', 'glFramebufferTextureLayer',
    ],
    GL_EXT_framebuffer_object: [
        'glIsRenderbufferEXT', 'glBindRenderbufferEXT', 'glDeleteRenderbuffersEXT',
        'glGenRenderbuffersEXT', 'glRenderbufferStorageEXT', 'glGetRenderbufferParameterivEXT',
        'glIsFramebufferEXT', 'glBindFramebufferEXT', 'glDeleteFramebuffersEXT',
        'glGenFramebuffersEXT', 'glCheckFramebufferStatusEXT', 'glFramebufferTexture1DEXT',
        'glFramebufferTexture2DEXT', 'glFramebufferTexture3DEXT', 'glFramebufferRenderbufferEXT',
        'glGetFramebufferAttachmentParameterivEXT', 'glGenerateMipmapEXT',
    ],
    GL_EXT_framebuffer_blit: ['glBlitFramebufferEXT'],
    GL_EXT_framebuffer_multisample: ['glRenderbufferStorageMultisampleEXT'],
    GL_EXT_bgra: [],
    GL_EXT_packed_pixels: [],
    GL_EXT_texture_edge_clamp: [],
    GL_EXT_texture_filter_anisotropic: [],
    GL_ARB_texture_swizzle: [],
    GL_ARB_texture_rectangle: [],
    GL_EXT_texture_rectangle: [],
    GL_NV_texture_rectangle: [],
    GL_ARB_texture_buffer_object: ['glTexBufferARB'],
    GL_EXT_texture_buffer_object: ['glTexBufferEXT'],
    GL_ARB_texture_buffer_range: ['glTexBufferRange'],
    GL_ARB_texture_multisample: ['glTexImage2DMultisample', 'glTexImage3DMultisample',
        'glGetMultisamplefv', 'glSampleMaski'],
    GL_ARB_texture_storage_multisample: ['glTexStorage2DMultisample',
        'glTexStorage3DMultisample'],
    GL_EXT_texture_swizzle: [],
    GL_ARB_texture_filter_anisotropic: [],
    GL_SGIS_texture_edge_clamp: [],
    GL_ARB_texture_mirrored_repeat: [],
    GL_EXT_rescale_normal: [],
    GL_EXT_separate_specular_color: [],
    // The program-object entry points are defined by both program extensions,
    // and a program that finds either name must find every one of them.
    GL_ARB_vertex_program: [
        'glGenProgramsARB', 'glDeleteProgramsARB', 'glIsProgramARB', 'glBindProgramARB',
        'glProgramStringARB',
        'glProgramEnvParameter4dARB', 'glProgramEnvParameter4dvARB',
        'glProgramEnvParameter4fARB', 'glProgramEnvParameter4fvARB',
        'glProgramLocalParameter4dARB', 'glProgramLocalParameter4dvARB',
        'glProgramLocalParameter4fARB', 'glProgramLocalParameter4fvARB',
        'glGetProgramEnvParameterdvARB', 'glGetProgramEnvParameterfvARB',
        'glGetProgramLocalParameterdvARB', 'glGetProgramLocalParameterfvARB',
        'glGetProgramivARB', 'glGetProgramStringARB',
        ...VERTEX_ATTRIB_ARB,
    ],
    GL_EXT_stencil_two_side: ['glActiveStencilFaceEXT'],
    // GLSL through handles, the objects of 2.0 under their first names: a
    // driver of the era reported them beside 2.0 (Wine's test_sharelists
    // asks a handle's type through glGetObjectParameterivARB).
    GL_ARB_shader_objects: SHADER_OBJECT_WORDS.map(([name])=>name),
    GL_ARB_vertex_shader: [
        'glBindAttribLocationARB', 'glGetActiveAttribARB', 'glGetAttribLocationARB',
        ...VERTEX_ATTRIB_ARB,
    ],
    GL_ARB_fragment_shader: [],
    GL_ARB_map_buffer_range: ['glMapBufferRange', 'glFlushMappedBufferRange'],
    GL_ARB_draw_elements_base_vertex: [
        'glDrawElementsBaseVertex', 'glDrawRangeElementsBaseVertex',
        'glDrawElementsInstancedBaseVertex', 'glMultiDrawElementsBaseVertex',
    ],
    // Per-instance arrays read without the shader's instance number, which
    // GL_ARB_draw_instanced brings with the GLSL that has it.
    GL_ARB_instanced_arrays: [
        'glVertexAttribDivisorARB', 'glDrawArraysInstancedARB', 'glDrawElementsInstancedARB',
    ],
    GL_ARB_base_instance: [
        'glDrawArraysInstancedBaseInstance', 'glDrawElementsInstancedBaseInstance',
        'glDrawElementsInstancedBaseVertexBaseInstance',
    ],
    GL_ARB_copy_buffer: ['glCopyBufferSubData'],
    GL_ARB_buffer_storage: ['glBufferStorage'],
    GL_ARB_invalidate_subdata: ['glInvalidateTexSubImage', 'glInvalidateTexImage',
        'glInvalidateBufferSubData', 'glInvalidateBufferData', 'glInvalidateFramebuffer',
        'glInvalidateSubFramebuffer'],
    GL_ARB_texture_barrier: ['glTextureBarrier'],
    GL_ARB_clip_control: ['glClipControl'],
    GL_ARB_program_interface_query: ['glGetProgramInterfaceiv', 'glGetProgramResourceIndex',
        'glGetProgramResourceName', 'glGetProgramResourceiv', 'glGetProgramResourceLocation',
        'glGetProgramResourceLocationIndex'],
    GL_ARB_multi_bind: ['glBindBuffersBase', 'glBindBuffersRange', 'glBindTextures',
        'glBindSamplers', 'glBindImageTextures', 'glBindVertexBuffers'],
    GL_ARB_query_buffer_object: [],
    GL_ARB_compatibility: [],
    GL_KHR_robustness: ['glGetGraphicsResetStatus', 'glReadnPixels', 'glGetnUniformfv',
        'glGetnUniformiv', 'glGetnUniformuiv'],
    GL_KHR_debug: ['glDebugMessageControl', 'glDebugMessageInsert', 'glDebugMessageCallback',
        'glGetDebugMessageLog', 'glPushDebugGroup', 'glPopDebugGroup', 'glObjectLabel',
        'glGetObjectLabel', 'glObjectPtrLabel', 'glGetObjectPtrLabel'],
    GL_ARB_debug_output: ['glDebugMessageControlARB', 'glDebugMessageInsertARB',
        'glDebugMessageCallbackARB', 'glGetDebugMessageLogARB'],
    GL_ARB_get_program_binary: ['glGetProgramBinary', 'glProgramBinary',
        'glProgramParameteri'],
    GL_ARB_internalformat_query: ['glGetInternalformativ'],
    GL_ARB_clear_buffer_object: ['glClearBufferData', 'glClearBufferSubData'],
    GL_ARB_vertex_attrib_binding: ['glBindVertexBuffer', 'glVertexAttribFormat',
        'glVertexAttribIFormat', 'glVertexAttribLFormat', 'glVertexAttribBinding',
        'glVertexBindingDivisor'],
    GL_ARB_viewport_array: ['glViewportArrayv', 'glViewportIndexedf', 'glViewportIndexedfv',
        'glScissorArrayv', 'glScissorIndexed', 'glScissorIndexedv', 'glDepthRangeArrayv',
        'glDepthRangeIndexed', 'glGetFloati_v', 'glGetDoublei_v'],
    GL_ARB_ES2_compatibility: ['glReleaseShaderCompiler', 'glShaderBinary',
        'glGetShaderPrecisionFormat', 'glDepthRangef', 'glClearDepthf'],
    // `#version 300 es` and 310 es too, whose calls are 4.3's and 4.5's.
    GL_ARB_ES3_compatibility: [],
    GL_ARB_vertex_array_object: [
        'glBindVertexArray', 'glDeleteVertexArrays', 'glGenVertexArrays', 'glIsVertexArray',
    ],
    GL_ARB_shading_language_100: [],
    // What a shader's #extension enables before the version that has it
    // (glsl-versions.js), reported where all of it is here.
    GL_ARB_uniform_buffer_object: [
        'glGetUniformIndices', 'glGetActiveUniformsiv', 'glGetActiveUniformName',
        'glGetUniformBlockIndex', 'glGetActiveUniformBlockiv', 'glGetActiveUniformBlockName',
        'glUniformBlockBinding', 'glBindBufferRange', 'glBindBufferBase', 'glGetIntegeri_v',
    ],
    GL_ARB_explicit_attrib_location: [],
    GL_ARB_shader_texture_lod: [],
    GL_ARB_draw_instanced: ['glDrawArraysInstancedARB', 'glDrawElementsInstancedARB'],
    GL_ARB_shading_language_packing: [],
    GL_ARB_provoking_vertex: ['glProvokingVertex'],
    GL_ARB_fragment_program: [
        'glGenProgramsARB', 'glDeleteProgramsARB', 'glIsProgramARB', 'glBindProgramARB',
        'glProgramStringARB',
        'glProgramEnvParameter4dARB', 'glProgramEnvParameter4dvARB',
        'glProgramEnvParameter4fARB', 'glProgramEnvParameter4fvARB',
        'glProgramLocalParameter4dARB', 'glProgramLocalParameter4dvARB',
        'glProgramLocalParameter4fARB', 'glProgramLocalParameter4fvARB',
        'glGetProgramEnvParameterdvARB', 'glGetProgramEnvParameterfvARB',
        'glGetProgramLocalParameterdvARB', 'glGetProgramLocalParameterfvARB',
        'glGetProgramivARB', 'glGetProgramStringARB',
    ],
    // Whole levels and images by name (`context-textures.js`): immutable
    // storage, raw copies between images, fills, and boxes read back.
    GL_ARB_texture_storage: ['glTexStorage1D', 'glTexStorage2D', 'glTexStorage3D'],
    GL_ARB_copy_image: ['glCopyImageSubData'],
    GL_ARB_clear_texture: ['glClearTexImage', 'glClearTexSubImage'],
    GL_ARB_get_texture_sub_image: ['glGetTextureSubImage', 'glGetCompressedTextureSubImage'],
    // What 1.3 to 2.1 made core under the extensions' own names, for the
    // programs that look for them by name.
    GL_ARB_window_pos: registryCommands('GL_ARB_window_pos'),
    GL_ARB_transpose_matrix: registryCommands('GL_ARB_transpose_matrix'),
    GL_ARB_point_parameters: registryCommands('GL_ARB_point_parameters'),
    GL_ARB_multisample: registryCommands('GL_ARB_multisample'),
    GL_ARB_depth_texture: [],
    GL_ARB_shadow: [],
    GL_ARB_occlusion_query: registryCommands('GL_ARB_occlusion_query'),
    GL_ARB_pixel_buffer_object: [],
    GL_ARB_draw_buffers: registryCommands('GL_ARB_draw_buffers'),
    // 3.0 to 3.3's, each whole.
    GL_ARB_texture_float: [],
    GL_ARB_half_float_pixel: [],
    GL_ARB_half_float_vertex: [],
    GL_ARB_color_buffer_float: registryCommands('GL_ARB_color_buffer_float'),
    GL_ARB_depth_buffer_float: [],
    GL_ARB_texture_rg: [],
    GL_ARB_depth_clamp: [],
    GL_ARB_seamless_cube_map: [],
    GL_ARB_sync: registryCommands('GL_ARB_sync'),
    GL_ARB_sampler_objects: registryCommands('GL_ARB_sampler_objects'),
    GL_ARB_timer_query: registryCommands('GL_ARB_timer_query'),
    GL_ARB_occlusion_query2: [],
    GL_ARB_vertex_type_2_10_10_10_rev: registryCommands('GL_ARB_vertex_type_2_10_10_10_rev'),
    GL_ARB_texture_rgb10_a2ui: [],
    GL_ARB_shader_bit_encoding: [],
    GL_ARB_blend_func_extended: registryCommands('GL_ARB_blend_func_extended'),
    // 4.0 to 4.6's. What a shader's #extension enables of them is
    // glsl-versions.js's, and each is reported with it.
    GL_ARB_draw_indirect: registryCommands('GL_ARB_draw_indirect'),
    GL_ARB_draw_buffers_blend: registryCommands('GL_ARB_draw_buffers_blend'),
    GL_ARB_sample_shading: registryCommands('GL_ARB_sample_shading'),
    GL_ARB_gpu_shader5: [],
    GL_ARB_gpu_shader_fp64: registryCommands('GL_ARB_gpu_shader_fp64'),
    GL_ARB_shader_subroutine: registryCommands('GL_ARB_shader_subroutine'),
    GL_ARB_tessellation_shader: registryCommands('GL_ARB_tessellation_shader'),
    GL_ARB_texture_cube_map_array: [],
    GL_ARB_texture_gather: [],
    GL_ARB_texture_query_lod: [],
    GL_ARB_transform_feedback2: registryCommands('GL_ARB_transform_feedback2'),
    GL_ARB_transform_feedback3: registryCommands('GL_ARB_transform_feedback3'),
    GL_ARB_separate_shader_objects: registryCommands('GL_ARB_separate_shader_objects'),
    GL_ARB_vertex_attrib_64bit: registryCommands('GL_ARB_vertex_attrib_64bit'),
    GL_ARB_shading_language_420pack: [],
    GL_ARB_transform_feedback_instanced: registryCommands('GL_ARB_transform_feedback_instanced'),
    GL_ARB_conservative_depth: [],
    GL_ARB_shader_atomic_counters: registryCommands('GL_ARB_shader_atomic_counters'),
    GL_ARB_shader_image_load_store: registryCommands('GL_ARB_shader_image_load_store'),
    GL_ARB_map_buffer_alignment: [],
    GL_ARB_arrays_of_arrays: [],
    GL_ARB_compute_shader: registryCommands('GL_ARB_compute_shader'),
    GL_ARB_explicit_uniform_location: [],
    GL_ARB_fragment_layer_viewport: [],
    GL_ARB_framebuffer_no_attachments: registryCommands('GL_ARB_framebuffer_no_attachments'),
    GL_ARB_multi_draw_indirect: registryCommands('GL_ARB_multi_draw_indirect'),
    GL_ARB_shader_storage_buffer_object: registryCommands('GL_ARB_shader_storage_buffer_object'),
    GL_ARB_texture_query_levels: [],
    GL_ARB_enhanced_layouts: [],
    GL_ARB_direct_state_access: registryCommands('GL_ARB_direct_state_access'),
    GL_ARB_cull_distance: [],
    GL_ARB_derivative_control: [],
    GL_ARB_shader_texture_image_samples: [],
    GL_ARB_indirect_parameters: registryCommands('GL_ARB_indirect_parameters'),
    GL_ARB_shader_draw_parameters: [],
    GL_ARB_shader_group_vote: [],
    GL_ARB_polygon_offset_clamp: registryCommands('GL_ARB_polygon_offset_clamp'),
    GL_ARB_robustness: registryCommands('GL_ARB_robustness'),
});

/** WGL extensions: name -> the functions it defines. */
export const WGL_EXTENSIONS = Object.freeze({
    WGL_ARB_extensions_string: ['wglGetExtensionsStringARB'],
    WGL_EXT_extensions_string: ['wglGetExtensionsStringEXT'],
    WGL_ARB_pixel_format: [
        'wglGetPixelFormatAttribivARB', 'wglGetPixelFormatAttribfvARB', 'wglChoosePixelFormatARB',
    ],
    WGL_EXT_swap_control: ['wglSwapIntervalEXT', 'wglGetSwapIntervalEXT'],
    WGL_ARB_create_context: ['wglCreateContextAttribsARB'],
    WGL_ARB_make_current_read: ['wglMakeContextCurrentARB', 'wglGetCurrentReadDCARB'],
    WGL_ARB_pbuffer: ['wglCreatePbufferARB', 'wglGetPbufferDCARB', 'wglReleasePbufferDCARB',
        'wglDestroyPbufferARB', 'wglQueryPbufferARB'],
    WGL_ARB_render_texture: ['wglBindTexImageARB', 'wglReleaseTexImageARB',
        'wglSetPbufferAttribARB'],
    WGL_ARB_create_context_profile: [],
});

/** How many stack words a value of each GL type letter takes. */
const TYPE_WORDS = /** @type {Record<string, number>} */ ({ b: 1, d: 2, f: 1, i: 1, s: 1,
    ub: 1, ui: 1, us: 1 });

/**
 * A typed family's members and their sizes: `glWindowPos3f` takes three
 * words, `glWindowPos3d` six, every `v` form one pointer, after `leading`
 * words of its own (a unit, an index).
 *
 * @param {string} stem @param {readonly number[]} counts @param {readonly string[]} types
 * @param {number} [leading]
 * @returns {[string, number][]}
 */
const typed = (stem, counts, types, leading = 0)=>counts.flatMap(count=>types.flatMap(type=>[
    /** @type {[string, number]} */ ([`${stem}${count}${type}`,
        leading + count * TYPE_WORDS[type]]),
    /** @type {[string, number]} */ ([`${stem}${count}${type}v`, leading + 1]),
]));

/**
 * The functions each version from 1.2 to 2.1 adds, with how many stack words
 * each takes. Those an extension already brought are the same functions
 * under the version's names.
 *
 * @type {Readonly<Record<string, readonly [string, number][]>>}
 */
const VERSION_FUNCTIONS = Object.freeze({
    GL_VERSION_1_2: [
        ['glBlendColor', 4], ['glBlendEquation', 1], ['glDrawRangeElements', 6],
        ['glTexImage3D', 10], ['glTexSubImage3D', 11], ['glCopyTexSubImage3D', 9],
    ],
    GL_VERSION_1_3: [
        ['glActiveTexture', 1], ['glSampleCoverage', 2], ['glCompressedTexImage3D', 9],
        ['glCompressedTexImage2D', 8], ['glCompressedTexImage1D', 7],
        ['glCompressedTexSubImage3D', 11], ['glCompressedTexSubImage2D', 9],
        ['glCompressedTexSubImage1D', 7], ['glGetCompressedTexImage', 3],
        ['glClientActiveTexture', 1],
        ...typed('glMultiTexCoord', [1, 2, 3, 4], ['d', 'f', 'i', 's'], 1),
        ['glLoadTransposeMatrixf', 1], ['glLoadTransposeMatrixd', 1],
        ['glMultTransposeMatrixf', 1], ['glMultTransposeMatrixd', 1],
    ],
    GL_VERSION_1_4: [
        ['glBlendFuncSeparate', 4], ['glMultiDrawArrays', 4], ['glMultiDrawElements', 5],
        ['glPointParameterf', 2], ['glPointParameterfv', 2], ['glPointParameteri', 2],
        ['glPointParameteriv', 2], ['glFogCoordf', 1], ['glFogCoordfv', 1], ['glFogCoordd', 2],
        ['glFogCoorddv', 1], ['glFogCoordPointer', 3],
        ...typed('glSecondaryColor', [3], ['b', 'd', 'f', 'i', 's', 'ub', 'ui', 'us']),
        ['glSecondaryColorPointer', 4],
        ...typed('glWindowPos', [2, 3], ['d', 'f', 'i', 's']),
    ],
    GL_VERSION_1_5: [
        ['glGenQueries', 2], ['glDeleteQueries', 2], ['glIsQuery', 1], ['glBeginQuery', 2],
        ['glEndQuery', 1], ['glGetQueryiv', 3], ['glGetQueryObjectiv', 3],
        ['glGetQueryObjectuiv', 3], ['glBindBuffer', 2], ['glDeleteBuffers', 2],
        ['glGenBuffers', 2], ['glIsBuffer', 1], ['glBufferData', 4], ['glBufferSubData', 4],
        ['glGetBufferSubData', 4], ['glMapBuffer', 2], ['glUnmapBuffer', 1],
        ['glGetBufferParameteriv', 3], ['glGetBufferPointerv', 3],
    ],
    GL_VERSION_2_0: [
        ['glBlendEquationSeparate', 2], ['glDrawBuffers', 2], ['glStencilOpSeparate', 4],
        ['glStencilFuncSeparate', 4], ['glStencilMaskSeparate', 2], ['glAttachShader', 2],
        ['glBindAttribLocation', 3], ['glCompileShader', 1], ['glCreateProgram', 0],
        ['glCreateShader', 1], ['glDeleteProgram', 1], ['glDeleteShader', 1],
        ['glDetachShader', 2], ['glDisableVertexAttribArray', 1],
        ['glEnableVertexAttribArray', 1], ['glGetActiveAttrib', 7], ['glGetActiveUniform', 7],
        ['glGetAttachedShaders', 4], ['glGetAttribLocation', 2], ['glGetProgramiv', 3],
        ['glGetProgramInfoLog', 4], ['glGetShaderiv', 3], ['glGetShaderInfoLog', 4],
        ['glGetShaderSource', 4], ['glGetUniformLocation', 2], ['glGetUniformfv', 3],
        ['glGetUniformiv', 3], ['glGetVertexAttribdv', 3], ['glGetVertexAttribfv', 3],
        ['glGetVertexAttribiv', 3], ['glGetVertexAttribPointerv', 3], ['glIsProgram', 1],
        ['glIsShader', 1], ['glLinkProgram', 1], ['glShaderSource', 4], ['glUseProgram', 1],
        ...[1, 2, 3, 4].flatMap(n=>/** @type {[string, number][]} */ ([
            [`glUniform${n}f`, 1 + n], [`glUniform${n}i`, 1 + n], [`glUniform${n}fv`, 3],
            [`glUniform${n}iv`, 3]])),
        ['glUniformMatrix2fv', 4], ['glUniformMatrix3fv', 4], ['glUniformMatrix4fv', 4],
        ['glValidateProgram', 1],
        ...typed('glVertexAttrib', [1, 2, 3], ['d', 'f', 's'], 1),
        ['glVertexAttrib4d', 9], ['glVertexAttrib4dv', 2], ['glVertexAttrib4f', 5],
        ['glVertexAttrib4fv', 2], ['glVertexAttrib4s', 5], ['glVertexAttrib4sv', 2],
        ['glVertexAttrib4bv', 2], ['glVertexAttrib4iv', 2], ['glVertexAttrib4ubv', 2],
        ['glVertexAttrib4uiv', 2], ['glVertexAttrib4usv', 2], ['glVertexAttrib4Nbv', 2],
        ['glVertexAttrib4Niv', 2], ['glVertexAttrib4Nsv', 2], ['glVertexAttrib4Nub', 5],
        ['glVertexAttrib4Nubv', 2], ['glVertexAttrib4Nuiv', 2], ['glVertexAttrib4Nusv', 2],
        ['glVertexAttribPointer', 6],
    ],
    GL_VERSION_2_1: [
        ['glUniformMatrix2x3fv', 4], ['glUniformMatrix3x2fv', 4], ['glUniformMatrix2x4fv', 4],
        ['glUniformMatrix4x2fv', 4], ['glUniformMatrix3x4fv', 4], ['glUniformMatrix4x3fv', 4],
    ],
});

/**
 * The commands of the versions past the one reported (3.0 to 4.6), sized from
 * the registry and answered as each is implemented, but handed out by
 * wglGetProcAddress only once their version is whole and reported: a version
 * is a promise for all of its commands at once, as an extension is.
 *
 * @type {readonly string[]}
 */
export const PENDING_VERSION_FUNCTIONS = Object.freeze((()=>{
    // A command a later version names again (4.3's glGetPointerv) is the
    // earlier version's.
    const earlier = new Set(Object.entries(GL_FEATURE_COMMANDS)
        .filter(([version])=>/^GL_VERSION_[12]_/.test(version))
        .flatMap(([, names])=>names.split(' ')));
    return Object.entries(GL_FEATURE_COMMANDS)
        .filter(([version])=>/^GL_VERSION_[34]_/.test(version))
        .flatMap(([, names])=>names.split(' '))
        .filter(name=>!earlier.has(name));
})());

/**
 * Functions of extensions this implementation does not report, implemented
 * because a later version's or another extension's do the same work: the
 * EXT_direct_state_access forms of GL_ARB_framebuffer_no_attachments, and
 * GL_ARB_gl_spirv's glSpecializeShaderARB, 4.6's glSpecializeShader (A231).
 * Sized from the registry and obtainable as the pending versions' are.
 *
 * @type {readonly string[]}
 */
export const UNANNOUNCED_FUNCTIONS = Object.freeze([
    'glGetFramebufferParameterivEXT', 'glNamedFramebufferParameteriEXT',
    'glGetNamedFramebufferParameterivEXT', 'glPolygonOffsetClampEXT', 'glSpecializeShaderARB',
]);

/** The functions each version past 1.1 adds: obtainable, never in the extension string. */
export const GL_VERSIONS = Object.freeze(Object.fromEntries(Object.entries(VERSION_FUNCTIONS)
    .map(([version, functions])=>[version, functions.map(([name])=>name)])));

/**
 * The sizes of the functions extensions that came with the versions bring:
 * the framebuffer objects', under both spellings, and blending's.
 *
 * @type {readonly [string, number][]}
 */
const LATER_EXTENSION_WORDS = [
    ...['', 'EXT'].flatMap(suffix=>/** @type {[string, number][]} */ ([
        [`glIsRenderbuffer${suffix}`, 1], [`glBindRenderbuffer${suffix}`, 2],
        [`glDeleteRenderbuffers${suffix}`, 2], [`glGenRenderbuffers${suffix}`, 2],
        [`glRenderbufferStorage${suffix}`, 4], [`glGetRenderbufferParameteriv${suffix}`, 3],
        [`glIsFramebuffer${suffix}`, 1], [`glBindFramebuffer${suffix}`, 2],
        [`glDeleteFramebuffers${suffix}`, 2], [`glGenFramebuffers${suffix}`, 2],
        [`glCheckFramebufferStatus${suffix}`, 1], [`glFramebufferTexture1D${suffix}`, 5],
        [`glFramebufferTexture2D${suffix}`, 5], [`glFramebufferTexture3D${suffix}`, 6],
        [`glFramebufferRenderbuffer${suffix}`, 4],
        [`glGetFramebufferAttachmentParameteriv${suffix}`, 4],
        [`glGenerateMipmap${suffix}`, 1], [`glBlitFramebuffer${suffix}`, 10],
        [`glRenderbufferStorageMultisample${suffix}`, 5],
    ])),
    ['glFramebufferTextureLayer', 5],
    ...SHADER_OBJECT_WORDS,
    ['glBindAttribLocationARB', 3], ['glGetActiveAttribARB', 7], ['glGetAttribLocationARB', 2],
    ['glBlendColorEXT', 4], ['glBlendEquationEXT', 1], ['glBlendFuncSeparateEXT', 4],
    ['glCopyTexImage1DEXT', 7], ['glCopyTexImage2DEXT', 8], ['glCopyTexSubImage1DEXT', 6],
    ['glCopyTexSubImage2DEXT', 8], ['glCopyTexSubImage3DEXT', 9],
];

/**
 * Every extension function, grouped by how many stack words it takes -- the
 * same form as the core table, for the same reason.
 *
 * @type {Readonly<Record<number, readonly string[]>>}
 */
const BASE_EXTENSION_WORDS = Object.freeze({
    0: ['glUnlockArraysEXT', 'wglGetExtensionsStringEXT', 'wglGetSwapIntervalEXT',
        'wglGetCurrentReadDCARB'],
    1: [
        'wglGetPbufferDCARB', 'wglDestroyPbufferARB',
        'glActiveStencilFaceEXT',
        'glActiveTextureARB', 'glClientActiveTextureARB', 'glIsBufferARB', 'glUnmapBufferARB',
        'glSecondaryColor3bvEXT', 'glSecondaryColor3dvEXT', 'glSecondaryColor3fvEXT',
        'glSecondaryColor3ivEXT', 'glSecondaryColor3svEXT', 'glSecondaryColor3ubvEXT',
        'glSecondaryColor3uivEXT', 'glSecondaryColor3usvEXT', 'glFogCoordfEXT',
        'glFogCoordfvEXT', 'glFogCoorddvEXT', 'wglGetExtensionsStringARB', 'wglSwapIntervalEXT',
        'glIsProgramARB', 'glEnableVertexAttribArrayARB', 'glDisableVertexAttribArrayARB',
    ],
    2: [
        'wglReleasePbufferDCARB', 'wglBindTexImageARB', 'wglReleaseTexImageARB',
        'wglSetPbufferAttribARB',
        'glMultiTexCoord1fARB', 'glMultiTexCoord1iARB', 'glMultiTexCoord1sARB',
        'glMultiTexCoord1dvARB', 'glMultiTexCoord1fvARB', 'glMultiTexCoord1ivARB',
        'glMultiTexCoord1svARB', 'glMultiTexCoord2dvARB', 'glMultiTexCoord2fvARB',
        'glMultiTexCoord2ivARB', 'glMultiTexCoord2svARB', 'glMultiTexCoord3dvARB',
        'glMultiTexCoord3fvARB', 'glMultiTexCoord3ivARB', 'glMultiTexCoord3svARB',
        'glMultiTexCoord4dvARB', 'glMultiTexCoord4fvARB', 'glMultiTexCoord4ivARB',
        'glMultiTexCoord4svARB', 'glBindBufferARB', 'glDeleteBuffersARB', 'glGenBuffersARB',
        'glMapBufferARB', 'glLockArraysEXT', 'glFogCoorddEXT',
        'glGenProgramsARB', 'glDeleteProgramsARB', 'glBindProgramARB',
        'glVertexAttrib1sARB', 'glVertexAttrib1fARB',
        'glVertexAttrib1svARB', 'glVertexAttrib1fvARB', 'glVertexAttrib1dvARB',
        'glVertexAttrib2svARB', 'glVertexAttrib2fvARB', 'glVertexAttrib2dvARB',
        'glVertexAttrib3svARB', 'glVertexAttrib3fvARB', 'glVertexAttrib3dvARB',
        'glVertexAttrib4bvARB', 'glVertexAttrib4svARB', 'glVertexAttrib4ivARB',
        'glVertexAttrib4ubvARB', 'glVertexAttrib4usvARB', 'glVertexAttrib4uivARB',
        'glVertexAttrib4fvARB', 'glVertexAttrib4dvARB',
        'glVertexAttrib4NbvARB', 'glVertexAttrib4NsvARB', 'glVertexAttrib4NivARB',
        'glVertexAttrib4NubvARB', 'glVertexAttrib4NusvARB', 'glVertexAttrib4NuivARB',
    ],
    3: [
        'wglCreateContextAttribsARB', 'wglMakeContextCurrentARB', 'wglQueryPbufferARB',
        'glMultiTexCoord1dARB', 'glMultiTexCoord2fARB', 'glMultiTexCoord2iARB',
        'glMultiTexCoord2sARB', 'glGetCompressedTexImageARB', 'glGetBufferParameterivARB',
        'glGetBufferPointervARB', 'glSecondaryColor3bEXT', 'glSecondaryColor3fEXT',
        'glSecondaryColor3iEXT', 'glSecondaryColor3sEXT', 'glSecondaryColor3ubEXT',
        'glSecondaryColor3uiEXT', 'glSecondaryColor3usEXT', 'glFogCoordPointerEXT',
        'glProgramEnvParameter4dvARB', 'glProgramEnvParameter4fvARB',
        'glProgramLocalParameter4dvARB', 'glProgramLocalParameter4fvARB',
        'glGetProgramEnvParameterdvARB', 'glGetProgramEnvParameterfvARB',
        'glGetProgramLocalParameterdvARB', 'glGetProgramLocalParameterfvARB',
        'glGetProgramivARB', 'glGetProgramStringARB',
        'glVertexAttrib1dARB', 'glVertexAttrib2sARB', 'glVertexAttrib2fARB',
        'glGetVertexAttribdvARB', 'glGetVertexAttribfvARB', 'glGetVertexAttribivARB',
        'glGetVertexAttribPointervARB',
    ],
    4: [
        'glMultiTexCoord3fARB', 'glMultiTexCoord3iARB', 'glMultiTexCoord3sARB',
        'glBufferDataARB', 'glBufferSubDataARB', 'glGetBufferSubDataARB',
        'glSecondaryColorPointerEXT',
        'glProgramStringARB', 'glVertexAttrib3sARB', 'glVertexAttrib3fARB',
    ],
    5: [
        'wglCreatePbufferARB',
        'glMultiTexCoord2dARB', 'glMultiTexCoord4fARB', 'glMultiTexCoord4iARB',
        'glMultiTexCoord4sARB',
        'glVertexAttrib2dARB', 'glVertexAttrib4sARB', 'glVertexAttrib4fARB',
        'glVertexAttrib4NubARB',
    ],
    6: [
        'glSecondaryColor3dEXT', 'glDrawRangeElementsEXT', 'wglGetPixelFormatAttribivARB',
        'wglGetPixelFormatAttribfvARB', 'wglChoosePixelFormatARB',
        'glProgramEnvParameter4fARB', 'glProgramLocalParameter4fARB', 'glVertexAttribPointerARB',
    ],
    7: [
        'glMultiTexCoord3dARB', 'glCompressedTexImage1DARB', 'glCompressedTexSubImage1DARB',
        'glVertexAttrib3dARB',
    ],
    8: ['glCompressedTexImage2DARB'],
    9: [
        'glMultiTexCoord4dARB', 'glCompressedTexImage3DARB', 'glCompressedTexSubImage2DARB',
        'glVertexAttrib4dARB',
    ],
    10: ['glProgramEnvParameter4dARB', 'glProgramLocalParameter4dARB'],
    11: ['glCompressedTexSubImage3DARB'],
});

/**
 * Every function past the 1.1 exports -- the extensions' and the versions'
 * -- grouped by how many stack words it takes, the same form as the core
 * table.
 *
 * @type {Readonly<Record<number, readonly string[]>>}
 */
export const EXTENSION_WORDS = (()=>{
    /** @type {Record<number, string[]>} */
    const words = {};
    for (const [count, names] of Object.entries(BASE_EXTENSION_WORDS))
    {
        words[Number(count)] = [...names];
    }
    for (const [name, count] of [...Object.values(VERSION_FUNCTIONS).flat(),
        ...LATER_EXTENSION_WORDS])
    {
        (words[count] ??= []).push(name);
    }
    // The rest of every extension's functions and the pending versions', as
    // the registry sizes them.
    const sized = new Set(Object.values(words).flat());
    for (const name of new Set([...Object.values(GL_EXTENSIONS).flat(),
        ...PENDING_VERSION_FUNCTIONS, ...UNANNOUNCED_FUNCTIONS]))
    {
        const count = sized.has(name) ? undefined : registryWords(name);
        if (count !== undefined)
        {
            (words[count] ??= []).push(name);
        }
    }
    return Object.freeze(words);
})();

/**
 * GL extensions that are implemented, sized and obtainable but left out of
 * the string a program reads: a program that finds them takes a path this
 * renderer has not yet drawn right, and one that does not find them takes
 * its slower path, which is drawn right. Every name here is also in
 * `GL_EXTENSIONS`; the pointer stays obtainable, as a driver's would, and a
 * program that reads the string first never asks. Advertising one again is
 * removing its name from here.
 */
/** @type {ReadonlySet<string>} */
export const HIDDEN_GL_EXTENSIONS = Object.freeze(new Set([]));

/** Every extension function name, for telling one from a core entry point. */
export const EXTENSION_FUNCTIONS = Object.freeze(new Set([
    ...Object.values(GL_EXTENSIONS).flat(),
    ...PENDING_VERSION_FUNCTIONS,
    ...UNANNOUNCED_FUNCTIONS,
    ...Object.values(WGL_EXTENSIONS).flat(),
    ...Object.values(GL_VERSIONS).flat(),
]));
