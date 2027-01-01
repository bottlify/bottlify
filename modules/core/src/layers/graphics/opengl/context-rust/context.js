/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Cold placement and the host ABI. The numeric exports can also be imported directly by wasm. */

import { rustModule } from '../../../../system/rust-module.js';
import { GL_CONTEXT_32, GL_CONTEXT_64 } from './context.bytes.js';

/** @typedef {Record<string, (...args: number[]) => number>} Kernel */
/** @typedef {{ memory: WebAssembly.Memory, place: (bytes: number, options: { name: string }) =>
 *     number, give: (at: number) => void }} Run */

/** @type {Record<number, string>} */
const REASONS = {
    [-1]: 'invalid context', [-2]: 'invalid output or input span', [-3]: 'unsupported call',
    [-5]: 'short client arrays',
    [-9]: 'need 1 input byte', [-10]: 'need 2 input bytes',
    [-11]: 'need 3 input bytes',
    [-13]: 'object or list capacity exhausted', [-14]: 'query needs a clock sample',
    [-15]: 'device completion pending',
    [-16]: 'device bytes required', [-17]: 'stale reply', [-18]: 'invalid resource binding',
    [-19]: 'guest map required', [-20]: 'compiler reply required',
    [-21]: 'callback grant required',
    [-22]: 'report GL loss before acknowledging',
    [-23]: 'index write watch required',
};

/** @param {number} answer  negative for a host refusal, GL errors stay in the context */
export function checked(answer){
    if (answer < 0)
    {
        const reason = REASONS[answer] ?? (answer < -128
            ? `need ${-answer} record bytes` : `need ${-answer} input bytes`);
        throw new Error(`OpenGL context ${reason} (${answer})`);
    }
    return answer;
}

/** @param {number} value */
const count = value=>Number.isInteger(value) && value >= 0 && value <= 0x7fffffff;

/** @param {number} value */
const signed = value=>Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;

/** Both signed and unsigned spellings of a word are valid. @param {number} value */
const isAddressWord = value=>Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff;

/** @param {number} lo @param {number} hi @param {number} room */
const grant = (lo, hi, room)=>isAddressWord(lo) && isAddressWord(hi) && count(room);

// Keep the same numeric surface for the state kernel. Each table has its own coverage gate.
const DIRECT = new RegExp('^gl((Getn?)?PolygonStipple|Get(Stringi?|ShaderPrecisionFormat'
    + '|Internalformativ|Multisamplefv|GraphicsResetStatus|ImagingTable|QueryBufferObject.+)'
    + '|GetTexture(Level)?Parameter[if]v|GenerateTextureMipmap|TextureBuffer'
    + '|GetVertexAttribPointerv|Get(Named)?BufferPointerv(ARB)?'
    + '|BindImageTextures|Invalidate(BufferData|TexImage|(Named)?Framebuffer)|PrioritizeTextures'
    + '|GetFramebufferParameterivEXT|Map[12][fd]|Getn?Map[ifd]v'
    + '|(ClearColor|BlendColor|ClearDepth|DepthRange|AlphaFunc|PolygonOffset(Clamp)?'
    + '|PointSize|LineWidth)v'
    + '|ReleaseShaderCompiler|Flush|Finish|MemoryBarrier|TextureBarrier|ActiveStencilFaceEXT'
    + '|Stencil(Func|Op|Mask)(Separate)?|Hint|ClampColor|PrimitiveRestartIndex|WindowPos3f'
    + '|MapGrid[12]f|PatchParameteri|RenderMode|(IsEnabled|Enable|Disable|BlendFuncSeparate'
    + '|BlendEquationSeparate|ColorMask)i|(Viewport|Scissor|DepthRange)Arrayv'
    + '|(Point|Patch)Parameterfv|(Get)?Tex(Env|Gen)[ifd]v?|RasterPos[234]f)$');

const IMMEDIATE = new RegExp('^gl(Vertex|Color[34P]|SecondaryColor|Normal|TexCoord|MultiTexCoord'
    + '|EdgeFlag|Index|FogCoord|Rect|ProvokingVertex|ArrayElement|InterleavedArrays'
    + '|GetVertexAttrib|GetPointerv)');

const OWNER = new RegExp('^gl(Eval|Map(Named)?Buffer|Unmap(Named)?Buffer'
    + '|InitNames|LoadName|PushName|PopName|PassThrough|SelectBuffer|FeedbackBuffer'
    + '|FlushMapped|Clear(Named)?Buffer(Sub)?Data|CopyNamedBuffer|GetNamedBufferParameter'
    + '|NamedBuffer|ClearNamedFramebuffer|GetNamedBufferSubData|DispatchCompute'
    + '|ValidateProgramPipeline'
    + '|GetProgramPipelineInfoLog|GetProgramStage|.*Subroutine|Debug|GetDebug|PushDebug'
    + '|PopDebug|ObjectLabel|GetObjectLabel|ShaderBinary|SpecializeShader|GenProgramsARB'
    + '|DeleteProgramsARB|IsProgramARB|BindProgramARB|ProgramStringARB|GetProgramStringARB'
    + '|(Get)?Program(Env|Local)Parameter|GetProgramivARB|NamedFramebufferTexture'
    + '|NamedFramebuffer(Renderbuffer|Draw|Read)|NamedRenderbuffer|GetNamedRenderbuffer'
    + '|GetNamedFramebufferAttachment|VertexArrayAttrib|VertexArrayVertex'
    + '|VertexArrayBinding|EnableVertexArray|DisableVertexArray)');

const IMAGES = new RegExp('^(gl((TexImage|TextureStorage|TexStorage)Multisample|TextureView'
    + '|CompressedTex(Sub)?Image[123]DARB|GetCompressedTexImageARB|GetCompressedTexture(Sub)?Image'
    + '|DrawPixels|CopyPixels|Bitmap|Accum|Clear|ClearBufferfi|Blit(Named)?Framebuffer'
    + '|CopyImageSubData)|compressedTextureSubImage|textureSubImage|copyTextureSubImage'
    + '|textureParameterI|clearBuffer|drawClientPixels|textureSnapshot(Bytes)?'
    + '|imagePlayed|imageClear|imageDrawPixels)$');

const PIXELS = new RegExp('^(pixel|gl((Getn?)?(Tex(?!Coord)|Buffer(Sub)?Data|PixelMap)'
    + '|CopyTex|ClearTex|Readn?Pixels|GenerateMipmap|Pixel(Zoom|Transfer|Storef)))');

const PROGRAMS = new RegExp('^(program|gl((Create|Is|Delete|Use|Validate|Compile|Link)'
    + '(Program|Shader|ObjectARB)|AttachShader|DetachShader|Shader|Program|Uniform'
    + '|Bind(AttribLocation|FragDataLocation|ImageTexture)|BufferStorage|CopyBufferSubData'
    + '|SamplerParameter|(Get)?TexParameterI|Get(n?Uniform|Active(Attrib|Uniform|AtomicCounter)'
    + '|Program|Shader'
    + '|AttribLocation|AttachedShaders|FragData|ObjectParameter|HandleARB|InfoLogARB'
    + '|TransformFeedbackVarying|BufferParameter|SamplerParameter)))');

const OBJECT = new RegExp('^(shareLists|copyAttribs|listBytes|queryClock|deviceQueries|queryIssue'
    + '|completeQuery|signalSync|gl(Gen|Delete|Create|Bind|Is(?!Enabled)|AreTexturesResident'
    + '|NewList|EndList|CallList|ListBase|BeginQuery|EndQuery|QueryCounter|BeginConditional'
    + '|EndConditional|FenceSync|ClientWaitSync|WaitSync|VertexArrayElementBuffer|Framebuffer'
    + '|VertexAttrib([IL]?(Pointer|Format)|Binding|Divisor)|VertexBindingDivisor'
    + '|(Enable|Disable)VertexAttribArray|LockArraysEXT|UnlockArraysEXT'
    + '|Renderbuffer|NamedFramebuffer|Check(Named)?Framebuffer|DrawBuffer|ReadBuffer'
    + '|Get(Query|Sync|(Named)?Framebuffer|Renderbuffer|VertexArray|[A-Za-z0-9]+i_v)))');

/** Create one fixed-signature wrapper per object export when the owner opens.
 * @param {string} name @param {(...args: number[]) => number} entry @returns {Kernel[string]} */
function createObjectEntry(name, entry){
    if (name === 'glAreTexturesResident')
    {
        return (root, id, n, a, b, l, x, y, m)=>signed(n) && grant(a, b, l) && grant(x, y, m)
            ? entry(root, id, n, a, b, l, x, y, m) : -2;
    }
    if (name === 'glGenLists')
    {
        return (root, id, n)=>signed(n) ? entry(root, id, n) : -2;
    }
    if (name === 'glDeleteLists' || name === 'glLockArraysEXT')
    {
        return (root, id, first, n)=>signed(n) ? entry(root, id, first, n) : -2;
    }
    if (/^gl(Gen|Delete(?!Sync)|Create|Get|CallLists|DrawBuffers)/.test(name)
        || /^glBind(Textures|Samplers|(Vertex)?Buffers)/.test(name))
    {
        const get = name.startsWith('glGet');
        const offsets = name === 'glCallLists';
        if (entry.length === 6)
        {
            return (root, id, a, lo, hi, n)=>(get || signed(a)) && grant(lo, hi, n)
                ? entry(root, id, a, lo, hi, n) : -2;
        }
        if (entry.length === 7)
        {
            return (root, id, a, b, lo, hi, n)=>(get || signed(offsets ? a : b))
                && grant(lo, hi, n) ? entry(root, id, a, b, lo, hi, n) : -2;
        }
        return (root, id, a, b, c, lo, hi, n)=>(get || signed(c)) && grant(lo, hi, n)
            ? entry(root, id, a, b, c, lo, hi, n) : -2;
    }
    if (name === 'shareLists' || name === 'copyAttribs')
    {
        return (root, id, other, mask)=>count(other) ? entry(root, id, other, mask) : -1;
    }
    if (name === 'glVertexAttribPointerARB')
    {
        return (root, id, a, b, c, d, e, lo, hi)=>isAddressWord(lo) && isAddressWord(hi)
            ? entry(root, id, a, b, c, d, e, lo, hi) : -2;
    }
    if (name === 'glVertexAttribIPointer' || name === 'glVertexAttribLPointer')
    {
        return (root, id, a, b, c, d, lo, hi)=>isAddressWord(lo) && isAddressWord(hi)
            ? entry(root, id, a, b, c, d, lo, hi) : -2;
    }
    if (name === 'glBindVertexBuffer')
    {
        return (root, id, a, b, lo, hi, stride)=>isAddressWord(lo) && isAddressWord(hi)
            ? entry(root, id, a, b, lo, hi, stride) : -2;
    }
    if (name === 'glBindBufferRange')
    {
        return (root, id, a, b, c, x, y, z, w)=>isAddressWord(x) && isAddressWord(y)
            && isAddressWord(z) && isAddressWord(w) ? entry(root, id, a, b, c, x, y, z, w) : -2;
    }
    if (name === 'queryClock')
    {
        return (root, id, lo, hi)=>isAddressWord(lo) && isAddressWord(hi)
            ? entry(root, id, lo, hi) : -2;
    }
    if (name === 'completeQuery')
    {
        return (root, id, issue, lo, hi)=>count(issue) && isAddressWord(lo) && isAddressWord(hi)
            ? entry(root, id, issue, lo, hi) : -2;
    }
    if (name === 'glClientWaitSync' || name === 'glWaitSync')
    {
        return (root, id, sync, flags, lo, hi)=>isAddressWord(lo) && isAddressWord(hi)
            ? entry(root, id, sync, flags, lo, hi) : -2;
    }
    return entry;
}

/** @param {Run} run @param {number} bytes */
function place(run, bytes){
    const at = run.place(bytes, { name: 'gl' });
    if (!Number.isInteger(at) || at <= 0 || at % 4 !== 0 || at / 4 > 0xffffffff
        || at > run.memory.buffer.byteLength - bytes)
    {
        throw new RangeError('OpenGL context outside the word address space');
    }
    return at / 4;
}

/**
 * One instance per engine thread. Rust owns the live context numbers and their places.
 *
 * @param {Run} run
 * @param {(operation: number, status: number) => void} [report]  the run's loss reporter
 * @param {number} [pixelBytes]  bytes for live and retained image and buffer stores
 * @param {4 | 8} [pointerSize]  process port width, independent of the run's address type
 */
export function openGlContexts(run, report, pixelBytes = 1 << 20, pointerSize){
    if (pointerSize !== undefined && pointerSize !== 4 && pointerSize !== 8)
    {
        throw new RangeError('Invalid OpenGL guest pointer size');
    }
    const raw = /** @type {Kernel} */ (/** @type {unknown} */ (
        rustModule(run.memory, GL_CONTEXT_32, GL_CONTEXT_64)));
    const bytes = raw.contextBytes();
    const length = raw.directoryBytes();
    if (!count(pixelBytes) || !count(length + pixelBytes))
    {
        throw new RangeError('Invalid OpenGL pixel capacity');
    }
    let root = place(run, length + pixelBytes);
    checked(raw.startPixels(root, length, pixelBytes));
    if (pointerSize !== undefined)
    {
        checked(raw.selectGuest(root, pointerSize));
    }
    // These samples distinguish hosts that round ordinary and large angles differently.
    checked(raw.probeRotation(root, Math.cos(55.43773247860372 * Math.PI / 180),
        Math.cos(-420.7405660673976 * Math.PI / 180),
        Math.sin(11311962.003819644 * Math.PI / 180)));
    const rotation = raw.rotationOperation();

    /** @param {number} operation @param {number} status */
    function refused(operation, status){
        report?.(operation, status);
        return checked(status);
    }

    // The existing context tables check host arguments before wasm truncates them.
    // The pixel table is a set of direct wasm imports. Its caller supplies the root.
    /** @type {Kernel} */
    const kernel = {};
    /** @type {Kernel} */
    const immediate = {};
    /** @type {Kernel} */
    const objects = {};
    /** @type {Kernel} */
    const pixels = {};
    /** @type {Kernel} */
    const programs = {};
    /** @type {Kernel} */
    const images = {};
    /** @type {Kernel} */
    const commands = {};
    for (const [name, entry] of Object.entries(raw))
    {
        if (name === 'commands' || OWNER.test(name))
        {
            continue;
        }
        if (/^(command|record|pipeline|feedback)/.test(name))
        {
            // cold: keep direct wasm entries for the engine that owns this directory.
            commands[name] = entry;
            continue;
        }
        if (IMAGES.test(name))
        {
            // cold: group the original wasm exports once when opening the owner.
            images[name] = entry;
            continue;
        }
        if (DIRECT.test(name))
        {
            continue;
        }
        if (PROGRAMS.test(name))
        {
            // cold: expose the wasm functions themselves for the engine's numerical imports.
            programs[name] = entry;
        }
        else if (PIXELS.test(name))
        {
            // cold: retain the original wasm exports for direct numeric imports.
            pixels[name] = entry;
        }
        else if (OBJECT.test(name))
        {
            const invoke = createObjectEntry(name, entry);
            objects[name] = (id, a, b, c, d, e, f, g)=>root && count(id)
                ? invoke(root, id, a, b, c, d, e, f, g) : -1;
        }
        else if (name === 'arrayElementBytes' || name === 'reserveImmediate'
            || IMMEDIATE.test(name))
        {
            // Select the signature once. A pointer setter stores an address only.
            if (/^glRect[dfis]v$/.test(name))
            {
                immediate[name] = (id, a, b, n, x, y, m)=>!root || !count(id) ? -1
                    : grant(a, b, n) && grant(x, y, m) ? entry(root, id, a, b, n, x, y, m) : -2;
            }
            else if (/Pointer(EXT)?$/.test(name) || name === 'glInterleavedArrays'
                || name === 'arrayElementBytes')
            {
                if (entry.length === 5)
                {
                    immediate[name] = (id, a, lo, hi)=>!root || !count(id) ? -1
                        : isAddressWord(lo) && isAddressWord(hi) ? entry(root, id, a, lo, hi) : -2;
                }
                else if (entry.length === 6)
                {
                    immediate[name] = (id, a, b, lo, hi)=>!root || !count(id) ? -1
                        : isAddressWord(lo) && isAddressWord(hi)
                            ? entry(root, id, a, b, lo, hi) : -2;
                }
                else
                {
                    immediate[name] = (id, a, b, c, lo, hi)=>!root || !count(id) ? -1
                        : isAddressWord(lo) && isAddressWord(hi)
                            ? entry(root, id, a, b, c, lo, hi) : -2;
                }
            }
            else if (name === 'reserveImmediate' || name === 'glArrayElement'
                || /v(ARB|EXT)?$/.test(name))
            {
                if (entry.length === 5)
                {
                    immediate[name] = (id, lo, hi, n)=>!root || !count(id) ? -1
                        : grant(lo, hi, n) ? entry(root, id, lo, hi, n) : -2;
                }
                else if (entry.length === 6)
                {
                    immediate[name] = (id, a, lo, hi, n)=>!root || !count(id) ? -1
                        : grant(lo, hi, n) ? entry(root, id, a, lo, hi, n) : -2;
                }
                else if (entry.length === 7)
                {
                    immediate[name] = (id, a, b, lo, hi, n)=>!root || !count(id) ? -1
                        : grant(lo, hi, n) ? entry(root, id, a, b, lo, hi, n) : -2;
                }
                else
                {
                    immediate[name] = (id, a, b, c, lo, hi, n)=>!root || !count(id) ? -1
                        : grant(lo, hi, n) ? entry(root, id, a, b, c, lo, hi, n) : -2;
                }
            }
            else
            {
                immediate[name] = (id, a, b, c, d, e)=>root && count(id)
                    ? entry(root, id, a, b, c, d, e) : -1;
            }
        }
        else if (/^gl(Get)?(Light|Material)[fi]v$/.test(name))
        {
            kernel[name] = (id, object, q, lo, hi, room)=>{
                if (!count(id) || !root)
                {
                    return -1;
                }
                return isAddressWord(lo) && isAddressWord(hi) && count(room)
                    ? entry(root, id, object, q, lo, hi, room) : -2;
            };
        }
        else if ((name.startsWith('glGet') && name !== 'glGetError')
            || /^gl(ClipPlane|(Fog|LightModel)[fi]v)$/.test(name))
        {
            kernel[name] = (id, q, lo, hi, room)=>{
                if (!count(id) || !root)
                {
                    return -1;
                }
                if (!isAddressWord(lo) || !isAddressWord(hi) || !count(room))
                {
                    return -2;
                }
                const answer = entry(root, id, q, lo, hi, room);
                return answer === -3 ? refused(q, answer) : answer;
            };
        }
        else if (/^gl(Load|Mult)(Transpose)?Matrix[fd]$/.test(name)
            || /^gl((Translate|Rotate|Scale)fv|Orthov|Frustumv)$/.test(name))
        {
            kernel[name] = (id, lo, hi, room)=>{
                if (!count(id) || !root)
                {
                    return -1;
                }
                if (!isAddressWord(lo) || !isAddressWord(hi) || !count(room))
                {
                    return -2;
                }
                const answer = entry(root, id, lo, hi, room);
                return answer === -3 ? refused(rotation, answer) : answer;
            };
        }
        else if (name.startsWith('glRotate'))
        {
            kernel[name] = (id, angle, x, y, z)=>{
                const status = count(id) && root ? entry(root, id, angle, x, y, z) : -1;
                return status === -3 ? refused(rotation, status) : status;
            };
        }
        else if (name.startsWith('gl'))
        {
            kernel[name] = (id, a, b, c, d, e, f)=>count(id) && root
                ? entry(root, id, a, b, c, d, e, f) : -1;
        }
    }
    immediate.glBegin = kernel.glBegin;
    immediate.glEnd = kernel.glEnd;
    immediate.pendingImmediateBytes = id=>count(id) && root
        ? raw.pendingImmediateBytes(root, id) : -1;
    kernel.matrixVersion = id=>count(id) && root ? raw.matrixVersion(root, id) : -1;
    kernel.attach = (id, width, height, double, depth)=>
        root && count(id) && count(width) && count(height) && count(double) && count(depth)
            ? raw.attach(root, id, width, height, double, depth) : -1;
    // cold: one context owner per engine thread, created at setup and kept until close().
    return {
        kernel,
        immediate,
        objects,
        pixels,
        programs,
        images,
        commands,
        // cold: reuse the Wasm export table for direct imports and a second engine instance.
        engine: raw,
        state: raw,
        get stateRoot(){ return root; },
        get programRoot(){ return root; },
        get pixelRoot(){ return root; },
        directoryBytes: length + pixelBytes,
        immediateLayout: raw.immediateLayout(),
        immediateHeader: raw.immediateHeader(),
        immediateStride: raw.immediateStride(),
        /** @param {number} mode @param {number} vertices */
        immediateBytes(mode, vertices){
            return count(mode) && count(vertices) ? raw.immediateBytes(mode, vertices) : -2;
        },
        bytes,
        layout: raw.contextLayout(),
        groupOffset: raw.contextGroupOffset(),
        /** @param {number} operation  a missing entry point's number */
        unsupported(operation){
            return refused(operation, raw.unsupported());
        },
        /**
         * @param {number} major @param {number} minor @param {number} profile
         * @param {number} flags @param {number} extensions  before filtering by profile
         * @param {number} compatibility  1 if GL_ARB_compatibility is among them, else 0
         */
        create(major, minor, profile, flags, extensions, compatibility){
            if (!root || !count(major) || !count(minor) || !count(profile) || !count(flags)
                || !count(extensions) || !count(compatibility))
            {
                return checked(-1);
            }
            const head = place(run, bytes);
            try
            {
                return checked(raw.init(root, head, bytes, major, minor, profile, flags,
                    extensions, compatibility));
            }
            catch (e){
                run.give(head * 4);
                throw e;
            }
        },
        /** @param {number} id  diagnostic placement, zero when gone */
        word(id){
            return root && count(id) ? raw.contextWord(root, id) >>> 0 : 0;
        },
        /** @param {number} id */
        give(id){
            if (root && count(id))
            {
                const head = raw.release(root, id) >>> 0;
                if (head)
                {
                    run.give(head * 4);
                }
            }
        },
        close(){
            if (root)
            {
                checked(raw.finish(root));
                const at = root * 4;
                root = 0;
                run.give(at);
            }
        },
    };
}
