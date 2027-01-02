# Limits: graphics

- A picture needs WebGPU. A canvas that gives no WebGPU context fails the start (`reason: 'gpu'`).
- While windows of more than one process are showing, the run's top-level windows compose the
  screen from each process's newest picture, the topmost last; the canvas takes the size of the
  foreground window's process's picture. A process's picture is what it presented last, whole: a
  windowed Direct3D device's back buffer is placed at the screen's corner rather than in its
  window, and the windows of a process that has presented nothing show what is under them. A
  DXGI swap chain's window that is full screen, or windowed with its client area over the whole
  screen and no window over it, keeps the swap chain's frames on the screen when GDI paints the
  desktop; a smaller windowed swap chain's frames are replaced by the desktop at each paint.
- A process shows one GPU picture at a time. A Direct3D 8 or 9 present into a shown window
  (Present's override, else its swap chain's window) is shown, whichever window the device was
  made on; pictures presented into two shown windows take the screen in turn, each whole, and
  this is reported once.
- A 64-bit process has Direct3D 1 to 7, which Windows' 64-bit `ddraw.dll` has not; only a texture
  made through `IDirectDraw7` is refused there with `E_NOINTERFACE`, as Windows refuses it
  (`roadmap/decisions.md` A333).
- No Direct3D 12. Direct3D 11 makes devices at feature levels 11.0, 10.1 and 10.0; a program
  that asks only for 11.1 or the 9.x levels is refused. Its deferred contexts record calls that
  the immediate context plays (`DriverCommandLists` is false). A context state
  (`CreateDeviceContextState`) swaps the whole pipeline; one made for Direct3D 10 makes Direct3D
  11's calls on the context do nothing. Compute shaders run as WebGPU compute passes; a view a
  shader writes through over a texture of a format WebGPU stores into (32-bit channels, four 16-
  or 8-bit ones) is a storage texture, and reads back only those of one 32-bit channel. A view of
  a packed format WebGPU does not store into (11-11-10 and 10-10-10-2, the 16- and 8-bit formats
  of one and two channels) is written as its texture's bytes in a buffer, copied there before the
  pass and back after it: slower, and a texel narrower than four bytes is set by two atomics. An indirect draw whose
  arguments a shader wrote draws nothing if its first instance is not zero, unless the device
  has `indirect-first-instance`. A logic operation in a blend state and a forced sample
  count in a rasterizer state are refused; `ClearView` of rectangles is not made. A texture past
  the GPU device's own limits (texels a side, array layers: from 8192 and 256 on WebGPU, 16384
  and 2048 in Direct3D 11) is made and kept in memory but never drawn with or into, and said
  once as a loss.
- Vulkan draws on the engine thread, on a GPU device made at the program's `vkCreateDevice`, and
  has none in a process in a worker of its own (`concurrency` 2 or 4), where that call fails;
  Direct3D 7, 8, 9, 10, 11 and OpenGL in the graphics worker.
- Direct3D 10's command ring, which Direct3D 11's immediate context shares, takes the setters,
  draws, clears, buffer maps and small buffer updates of a 32- and a 64-bit process; every other
  device and context call, and all of a deferred context's, traps to the host. OpenGL's ring is i386 code: a 64-bit process traps
  every OpenGL call.
- A pixel shader that reads `SV_PrimitiveID` with no geometry or domain shader before it draws only
  where the GPU has WebGPU's `primitive-index`; elsewhere its draws are refused, and said. A pixel
  shader's input no stage before it writes is zero. `gather4` of an integer texture makes its sampler
  a point one for the whole shader: WebGPU reads integers through no other.
- Shader model 5's doubles are exact (rounded to nearest, denormals kept) but worked out in
  integers, so much slower than floats. A shader's interfaces are translated for the class
  instances bound with it, but none can be made yet: `CreateClassInstance` answers `E_NOTIMPL`.
- `D3DX10CompileFromMemory` and `D3DX11CompileFromMemory` (and `...FromFile`) compile through
  the program's own `d3dcompiler_43.dll`; without one they answer `E_FAIL` with an error blob
  saying so. A program that ships its shaders compiled asks only for what its cache lacks.
  So do D3DX 10's effects and effect pools (`D3DX10CreateEffect[Pool]FromMemory`, `...FromFile`,
  `...FromResource`) and the preprocessor of D3DX 10 and 11, here or on a thread pump; the effect
  itself is Direct3D 10's. A source whose variables an effect pool shares is not compiled.
  `D3DX10SaveTextureToFile`, `D3DX11SaveTextureToFile` and `D3DX11SaveTextureToMemory` answer
  `E_NOTIMPL`. `D3DX10LoadTextureFromTexture` and `D3DX11LoadTextureFromTexture` make another
  size or format on the processor, and only of the formats the loaders read.
- Direct3D 9's software vertex processing has 2,048 float constants of the 8,192 it may have: a
  shader of `vs_2_sw` or `vs_3_sw` that reads past c2047 is not drawn, a loss said. Every other
  kind of shader the Direct3D 8 and 9 specifications allow is taken, versions 1.0 to 3.0
  (`npm run cdp:kinds`).
- What a program writes into a Direct3D 8 or 9 buffer past the range it locked is not drawn, where
  Windows draws it: of a buffer that is neither managed nor dynamic the locked range alone goes to
  the GPU. Of a dynamic one a draw reads what it reaches, as on Windows.
- D3DX 10 and 11 read DDS (classic and DX10), BMP, PNG, JPEG, GIF and TIFF (strips, plain,
  LZW or PackBits); a JPEG XR file is refused with `E_FAIL`, as some Windows installs refuse it.
  BC6H and BC7 files are loaded as they are: a size or format asked of them that their file does
  not hold is refused. Filtered sizes and re-made blocks can differ from Windows' in the last bit
  (decision A236). `D3DX10CreateThreadPump` and `D3DX11CreateThreadPump` make one IO thread and
  two processing threads when the program leaves the counts to D3DX.
- OpenGL keeps a texture's data only where it draws, and lets a level's texels, and an S3TC
  level's blocks where the device decodes them, go once the device holds them.
  `glGetTexImage`, `glGetTextureImage`, `glGetTextureSubImage` and `glGetnTexImage` are answered
  by the side that draws (the program's own thread, or the graphics worker), which reads such a
  level back from the device, the calling thread waiting as for `glReadPixels`; a sized level the
  device holds converted (a 16-bit normalized or a decoded compressed format) is
  answered from the bytes kept there, a loss said. `glGetCompressedTexImage`
  answers an S3TC level's blocks while they are held and refuses them (`GL_INVALID_OPERATION`, a
  loss said) once they were let go.
- Texels given to `glTexImage2D` for an S3TC format, or for `GL_COMPRESSED_RGB` and
  `GL_COMPRESSED_RGBA` (which become DXT1 and DXT5), are compressed by the GPU where it takes BC;
  the blocks differ from any one Windows driver's. Such a level is no colour attachment
  (`GL_FRAMEBUFFER_UNSUPPORTED`).
- OpenGL reads a depth back, the window's, a framebuffer's and an image's (`GL_DEPTH_COMPONENT`);
  a stencil (`GL_STENCIL_INDEX`, `GL_DEPTH_STENCIL`) is not read, a loss said.
- OpenGL keeps 8191 textures at once in a share group, of any names; one past them is
  `GL_OUT_OF_MEMORY` and said as a loss, as are 65535 renderbuffers and 4095 transform feedback
  objects. Objects of the other kinds are as many as the memory holds.
- OpenGL keeps 256 buffer names for itself, from 0xd5c05a00. `glGenBuffers` gives none of them, and
  a program that binds one it chose itself is answered GL_OUT_OF_MEMORY.
- OpenGL goes up to 4.6, compatibility and core profiles (`wglCreateContextAttribsARB`), with
  GLSL 1.10 to 4.60, and OpenGL ES's 1.00 to 3.20 (`#version 300 es`). A feature the shader
  translator does not write fails the program's link with its reason. Doubles are single precision; a geometry shader's streams past 0 are not
  captured (such a program does not link); arrays of subroutine uniforms, and arrays of blocks
  passed from a stage to the next, are refused. Every
  target draws with one sample a pixel. A framebuffer whose attachments differ in size, has
  separate depth and stencil images, or a slice of a 3D texture is
  `GL_FRAMEBUFFER_UNSUPPORTED`; `glBlitFramebuffer` copies colour only. Some limits are below
  4.6's minimums: 8192 texels a side (2048 for 3D, 256 layers), 16 texture units, 4 draw
  buffers, 32 varying components, 4 image uniforms a stage, 6 clip planes and distances (8
  since 3.1), WebGPU's compute limits.
- A fragment shader's `gl_PrimitiveID` with no geometry shader before it is the GPU's count, where
  the device has WebGPU's `primitive-index`; elsewhere, and in a draw of wide points or of
  outlines, it is 0, which the journal says. An array of uniform or storage blocks is read by a
  variable index; written by one, the program is refused.
- A cube of whole numbers, and a cube of depths compared at a level the shader names
  (`textureLod`, `textureGrad`, a bias), are read at their largest level, which the journal says
  where there are smaller ones.
- Direct3D 3 to 9 keep these render states and no draw reads them, which is said once when a program
  sets one to what would be seen: `D3DRS_WRAP0` to `WRAP15` (coordinates go the straight way between
  two vertices), `LASTPIXEL`, `MULTISAMPLEMASK`, `ANTIALIASEDLINEENABLE`, and of the older versions
  the line and stipple patterns, `ROP2` and `PLANEMASK`. The list, with the states that are no
  matter, is `scripts/d3d9-unread-states.mjs`. `D3DTOP_PREMODULATE` and patches (`DrawRectPatch`) are
  not promised by a device's capabilities. An element of a vertex declaration of `UDEC3` or `DEC3N`
  is not drawn by the fixed stages.
- Two Direct3D devices of one DirectDraw surface each draw into a picture of their own: the program
  reads what the first of them drew.
- A program that locks a part of a vertex buffer and writes outside it has what it wrote there drawn
  only once that part is locked too. Windows shows it at once where the buffer is in the default or
  the system pool.
- OpenGL texturing departs from 2.1 where WebGPU or the fixed pipeline here has no way to follow,
  each said as a divergence: `GL_TEXTURE_LOD_BIAS` (a texture's or a unit's) and
  `GL_DEPTH_TEXTURE_MODE` are kept and not applied; `GL_CLAMP` and `GL_CLAMP_TO_BORDER` clamp to the
  edge (decisions A244, A186); a combiner source naming another unit (`GL_TEXTUREn`) reads the
  previous unit's result; `GL_COORD_REPLACE` is not done; a 3D texture, a rectangle or one of one dimension enabled on the fixed pipeline
  is not sampled (a loss); an image's border texels are sampled as part of the image; the sRGB
  luminance formats are sampled without their decode; the mipmaps generated of a compressed sized
  format are not made on the device; a texture sampled by a draw into a framebuffer it is attached
  to samples black, except the depth of the depth-stencil attachment of a draw that writes no
  depth (its stencil it may still write), which is read (nearest, as every depth texture sampled without comparison).
- ARB assembly programs (`GL_ARB_vertex_program`, `GL_ARB_fragment_program`) are taken whole but for
  the tracked matrices `state.matrix.program[n]`, palette matrices and vertex weights, which are
  refused as the program is given, with the byte they are at. NVIDIA's and ATI's program extensions
  are not in the extension string.
- OpenGL SPIR-V shaders (`glShaderBinary` with `GL_SHADER_BINARY_FORMAT_SPIR_V`,
  `glSpecializeShader`) are written back as GLSL and compiled as a source shader is, so they take
  what GLSL takes here and no more. Refused at specialization, with the reason in the shader's log:
  64-bit integers, 16- and 8-bit types, any SPIR-V extension (`GL_NUM_SPIR_V_EXTENSIONS` is zero),
  a read of an image without a format, a minimum level of detail, and outputs captured by the
  shader's own `Xfb` decorations. `GL_ARB_gl_spirv` is not in the extension string;
  `glSpecializeShaderARB` is obtainable. Name queries answer the names the GLSL was written with
  (`_a0` for the attribute at location 0, `_U1` for the uniform block at binding 1, and so on).
- Direct3D 11 tessellation runs as compute passes before the draw: the vertex shader over the
  control points, the hull shader a patch an invocation, the fixed-function tessellator (Microsoft's
  reference, bit for bit), and the domain shader as the vertex stage of an indirect draw. An
  indirect draw through the tessellator reads its arguments on the GPU, in a pass before the
  others; its buffers are sized for a room in patches (1 K, grown up to 64 K after the first frame
  that asks for more). Patches past the room the buffers have (grown, up to 8 M points and 16 M
  indices, after the first frame that needs more) are not drawn and said.
- Direct3D 10 and 11 geometry shaders and stream output run as compute passes before the draw:
  the vertex shader over the draw's vertices, the geometry shader a primitive and instance an
  invocation, the strips it builds made lists, stream output into the bound buffers (whole
  primitives, stopping at the first that does not fit; each buffer's filled size kept on the GPU
  for the next draw, `DrawAuto` and the stream-output queries), and the rasterized stream drawn
  indexed and indirect, after the tessellator too. An indirect draw through a geometry shader
  is sized by the most its count may be - the capacity of the append or counter view whose count
  `CopyStructureCount` copied there, else 16384 primitives an instance, said once - and the
  shader runs for the count and instances the GPU holds; the arguments' first vertex and first
  instance are as the program last wrote them. A draw whose passes would take more than 128 MB
  in one buffer between them is drawn in pieces that fit, one after the other: its instances
  apart, and a list's primitives in runs (primitive ids numbered on); an indirect draw is cut by
  the most it may draw, each run stopping at the count the GPU holds. Not drawn, and said:
  `DrawAuto` and an indirect draw of patches through a geometry shader, a triangle strip with
  adjacency through one, and a strip or a draw after the tessellator past those 128 MB.
- HLSL compiled at run time (`D3DCompile` of D3DCompiler_43 and D3DCOMPILER_47,
  `D3D10CompileShader`): vertex, pixel and geometry shaders of models 4.0, 4.1 and 5.0, and the
  model 2 and 3 profiles as `D3DXCompileShader` compiles them. A geometry shader of more streams
  than one, hull, domain and compute shaders, unordered access views, interfaces and classes are refused with fxc's X3506 or the
  error of the construct. The standard file include (`D3D_COMPILE_STANDARD_FILE_INCLUDE`) reads
  no files: an `#include` through it is a file not found. `D3DDisassemble` answers `E_NOTIMPL`.
- Direct3D 10 effects compiled at run time (`D3D10CompileEffectFromMemory`, `D3DCompile` with
  fx_4_0 or fx_4_1): constant buffers, numeric, texture, sampler, string and shader variables,
  state blocks, annotations, techniques and passes. Refused with a message: a state or index
  computed when the effect runs (fxc writes the effect's expression code for those, this compiler
  does not), a numeric variable with another count of values than its state takes, a geometry
  shader and stream output, `shared` variables of an effect pool, and fx_5_0. Object variables
  carry no register (`register(t0)` on an effect's texture is not kept), as fxc's own blobs in
  Wine's tests carry none.
- Direct3D 10 multisamples at four samples only, the count WebGPU has:
  `CheckMultisampleQualityLevels` answers one quality level at four for the colour and depth
  formats WebGPU multisamples, and none at two, eight or any other count. A multisampled texture
  array is refused. A resolve, and the present of a multisampled swap chain, average the four
  samples equally.
- On a GPU without WebGPU's `texture-formats-tier1`, Direct3D 10 and 11 keep the 16-bit normalised
  textures (R16_UNORM to R16G16B16A16_SNORM) in 32-bit floats of their channels, which hold every
  code exactly: they are sampled, drawn into and read back as the program's codes, but what a draw
  or a shader writes into one is held to its range and rounded to sixteen bits only when it is read
  back, and they are filtered and blended only where the GPU filters and blends 32-bit floats.
  Such a GPU draws into no 8-bit snorm texture, and without `rg11b10ufloat-renderable` into no
  R11G11B10_FLOAT one, though feature level 10.0 asks for them: `CheckFormatSupport` says so, and
  a draw into such a target is lost alone.
- A DXGI swap chain goes fullscreen as a Direct3D 9 device does: the reported display takes its
  mode and its window covers the whole of it. Going windowed again gives the display its mode back
  but leaves the window where fullscreen put it, and `ResizeTarget` on a windowed swap chain does
  not resize the window.
- A lost GPU device is not recovered: `Present` and `Reset` answer `D3DERR_DEVICELOST`
  (`D3DERR_DEVICEREMOVED` on 9Ex) and no new frames of the device
  arrive. What the program's windows draw themselves is still shown.
- DXT textures are decoded on the CPU where the GPU has no `texture-compression-bc`, or
  `graphics.compressedTextures` is false.
- Shaders and pipelines are cached in memory only; every run builds them again.
- A shared handle is opened, by any device of the process, for a texture of two dimensions or a
  render target. Direct3D 9Ex makes a cube, a volume, a depth surface, a plain surface and a
  vertex buffer shared too, and writes their handles, but opens none of those, and says so. Between
  Direct3D 9Ex and Direct3D 10 or 11 the format is A8R8G8B8, X8R8G8B8 or A16B16G16R16F. What one
  device drew the other sees once the first flushed it, as on Windows. A handle is not known to
  another process.
- Direct3D 9 claims vertex and pixel shader model 3.0. A draw from a stream whose offset, past
  its whole vertices, is not a multiple of four bytes is refused (WebGPU binds a vertex buffer
  only at such offsets). What WebGPU lacks, the shader makes up, at a cost only to the draws that
  ask:
  - six user clip planes (Direct3D 8 and 9), clipped by the GPU where the device has WebGPU's
    `clip-distances` and otherwise by a discard in the fragment stage; vertices already in
    screen space are not clipped by them;
  - a mip level-of-detail bias (`D3DSAMP_MIPMAPLODBIAS`, Direct3D 8's `D3DTSS_MIPMAPLODBIAS`),
    held to ±16;
  - the border and mirror-once address modes, over a clamping sampler: the border colour is
    selected where the coordinate lies outside [0, 1], so a filtered read does not blend the
    edge texels into it over the last half texel, and a cube map's faces take neither.
- Direct3D 9's 32-bit float formats keep their 32 bits only on a GPU that both filters and
  blends them (`float32-filterable` and `float32-blendable`), and are half floats elsewhere; A16B16G16R16,
  G16R16 and L16 are half floats of their value everywhere, and A2R10G10B10 keeps eight bits of a
  channel's ten. Each is said once a format, whichever renderer draws.
- The engine's own `d3dx9` reads BMP, DDS, TGA, PNG and JPEG images and writes DDS, BMP and TGA:
  another file, a BMP or TGA of a format of more than eight bits a channel or signed, and a
  palette's format with no palette are refused. A DDS of a side past 2^31 is refused too, where
  Windows counts its size in 32 bits and may take it. `D3DXCreateTeapot`,
  `D3DXCreateTextA`, `D3DXSimplifyMesh`, `D3DXUVAtlasPartition` and `D3DXComputeNormalMap` answer
  `E_NOTIMPL`.
- `D3DXLoadSurfaceFrom*`, `D3DXLoadVolumeFrom*` and the texture loaders convert between every
  Direct3D 9 colour format, with D3DX's filters, ordered dither and colour key. Texels are not
  written as palette indices or as pairs (`UYVY`, `YUY2`, `R8G8_B8G8`, `G8R8_G8B8`), blocks are not
  dithered, and `D3DX_FILTER_DITHER_DIFFUSION` dithers nothing. `D3DXFilterTexture` leaves a texture
  that does not lock as it is, and says so.
- `ID3DXFragmentLinker` is made and holds no fragments: `AddFragments` and the `Link` methods answer
  `E_NOTIMPL`. `ID3DXTextureShader` runs a compiled `tx_1_0` function; HLSL is not compiled to one.
- `ID3DXRenderToEnvMap` draws into cube maps; `BeginSphere`, `BeginHemisphere` and
  `BeginParabolic` answer `E_NOTIMPL`. A glyph index of `ID3DXFont` is the character's code.
- No DirectX redistributables ship with the engine: a program brings `d3dx9_*`, XAudio2 and the
  rest itself (through its installer's DirectX setup, or as DLLs beside its exe); without them the
  engine's own `d3dx9` table answers.
- `maxFps` is the display rate a program's vertical sync keeps to; the presenter is given no
  scheduler of its own, so a program presenting without vertical sync reaches the canvas as fast
  as it presents.
- DirectWrite's system fonts are gdi32's outline faces, each a TrueType file made from the font
  engine's measurements with a glyph for each character (`roadmap/decisions.md` A239). Text
  formats and layouts (`CreateTextFormat`, `CreateTextLayout`, typography, trimming signs) and
  glyph outlines (`GetGlyphRunOutline`) answer `E_NOTIMPL`. Shaping makes a glyph a character, with
  no OpenType features; a face loaded from a file is measured but not drawn. A font a program adds
  from memory through gdi32 is no DirectWrite face, and only `IDWriteFactory` (no
  `IDWriteFactory1` and later) is there.
