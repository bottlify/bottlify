/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

#![no_std]

use core::mem::MaybeUninit;
use core::ptr::{addr_of, addr_of_mut};
include!("codes.rs");
mod audit;
mod block;
mod buffers;
mod bytecode;
mod com;
mod combiner;
mod declarations;
mod fixed;
mod legacy;
use legacy::{OBJECTS7, OBJECTS8};
mod process;
mod reached;
mod regions;
mod stages;
mod targets;
mod textures;
use declarations::Blend;
use targets::Bindings;
mod translate;
use buffers::{Resources, BUFFERS};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[link(wasm_import_module = "gpu")]
extern "C" {
    fn upload(ptr: *const u32, bytes: usize, offset: usize);
    fn clear(
        flags: u32,
        red: f32,
        green: f32,
        blue: f32,
        alpha: f32,
        depth: f32,
        stencil: u32,
        bindings: *const Bindings,
    );
    fn draw(
        words: *const DrawWords,
        stride: u32,
        vertex: usize,
        index: usize,
        format: u32,
        count: usize,
        uniform: usize,
        high: usize,
        vs: u32,
        ps: u32,
        bindings: *const Bindings,
        pixel_uniform: usize,
        vb: usize,
        ib: usize,
        first: u32,
        base: i32,
    );
    fn stretch(
        src: u32,
        dst: u32,
        sx: u32,
        sy: u32,
        sw: u32,
        sh: u32,
        dx: u32,
        dy: u32,
        dw: u32,
        dh: u32,
        filter: u32,
        uniform: usize,
    );
    fn clear_rect(
        flags: u32,
        stencil: u32,
        x: u32,
        y: u32,
        w: u32,
        h: u32,
        uniform: usize,
        bindings: *const Bindings,
    );
    fn submit();
    // A queued command left out: its slot, the error and which of its packet it is.
    fn refused(slot: u32, code: i32, command: u32);
}

/// What of a draw is no small integer, read in place by `adapter.mjs` (`DRAW_WORDS`): as arguments
/// a fraction, and a word past 2^30, were each an object of the collector's.
#[repr(C)]
struct DrawWords {
    key: u32,
    view: [u32; 4],
    near: f32,
    far: f32,
    scissor: [u32; 4],
    // What its pipeline is kept by (`Bindings::pipeline`).
    kept: [u32; targets::KEPT_WORDS],
}

const BLIT: &[u8] = include_bytes!("blit.wgsl");
#[no_mangle]
pub extern "C" fn blit() -> *const u8 {
    BLIT.as_ptr()
}
#[no_mangle]
pub extern "C" fn blit_size() -> usize {
    BLIT.len()
}
// Of the states no draw reads, those a program set to what would be seen: a bit each, and another
// once it was told.
static mut UNREAD: [u64; 2] = [0; 2];
fn unread(rs: u32, value: u32) {
    if let Some(i) = UNREAD_RS.iter().position(|one| one.0 == rs && one.1 != value) {
        let [new, told] = unsafe { &mut *addr_of_mut!(UNREAD) };
        *new |= 1 << i & !*told;
        *told |= 1 << i;
    }
}
// What is to be said of one of them, at `wgsl`, and its bytes: 0 when all is said.
#[no_mangle]
pub unsafe extern "C" fn unread_said() -> usize {
    let [new, _] = &mut *addr_of_mut!(UNREAD);
    if *new == 0 {
        return 0;
    }
    let i = new.trailing_zeros() as usize;
    *new &= *new - 1;
    translate::say(UNREAD_RS[i].2)
}
const BLEND: &str = include_str!("blend.wgsl");
const CLIP_SHADER: &[u8] = include_bytes!("clip.wgsl");
#[no_mangle]
pub extern "C" fn clip_shader() -> *const u8 {
    CLIP_SHADER.as_ptr()
}
#[no_mangle]
pub extern "C" fn clip_shader_size() -> usize {
    CLIP_SHADER.len()
}
// Each fixed pair uses the same two texture/sampler slots. WGSL requires
// statically typed bindings, including for the fragment after a custom VS.
macro_rules! fixed_pair {
    ($a:literal, $b:literal, $first:literal, $second:literal) => {
        concat!(
            "\n@fragment fn shade", $a, $b, "(input: TexturedOut) -> PixelResult {\n",
            "    return fixedResult(", $second, "(input, ", $first, "(input)));\n}\n",
            "@fragment fn post_shade", $a, $b, "(data: ProgramOut) -> PixelResult {\n",
            "    let input = postInput(data);\n",
            "    return fixedResult(", $second, "(input, ", $first, "(input)));\n}\n",
        )
    };
}
pub const SHADER: &str = concat!(
    include_str!("srgb.wgsl"),
    include_str!("fog.wgsl"),
    include_str!("fixed.wgsl"),
    fixed_pair!("Color", "Cube", "colorFirst", "cubeSecond"),
    fixed_pair!("Color", "Volume", "colorFirst", "volumeSecond"),
    fixed_pair!("Shadow", "Cube", "shadowFirst", "cubeSecond"),
    fixed_pair!("Shadow", "Volume", "shadowFirst", "volumeSecond"),
    fixed_pair!("Cube", "Color", "cubeFirst", "colorSecond"),
    fixed_pair!("Cube", "Shadow", "cubeFirst", "shadowSecond"),
    fixed_pair!("Cube", "Cube", "cubeFirst", "cubeSecond"),
    fixed_pair!("Cube", "Volume", "cubeFirst", "volumeSecond"),
    fixed_pair!("Volume", "Color", "volumeFirst", "colorSecond"),
    fixed_pair!("Volume", "Shadow", "volumeFirst", "shadowSecond"),
    fixed_pair!("Volume", "Cube", "volumeFirst", "cubeSecond"),
    fixed_pair!("Volume", "Volume", "volumeFirst", "volumeSecond"),
);
/// A run may be the whole of a device's ring, which is 2 MiB where a worker plays it in place
/// (`createShadow`), and what it makes is laid after it.
const MAX_INPUT: usize = 512 * 1024;
const WORDS: usize = MAX_INPUT * 2;
const MAX_OPS: usize = 4096;
/// Records of an input that name an object and a value more: no list of such fills.
const MAX_NAMING: usize = MAX_INPUT / 4;
/// A program's passes over one scene take turns between a few states.
const KEPT_BLOCKS: usize = 8;
const INVALID: i32 = -1;
const UNSUPPORTED: i32 = -2;
const FULL: i32 = -3;
const SHADER_UNAVAILABLE: i32 = -4;
type Checked<T> = Result<T, i32>;
type Matrix = [f32; 16];
const IDENTITY: Matrix = [
    1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
];
fn multiply(a: Matrix, b: Matrix) -> Matrix {
    let mut m = [0.; 16];
    for i in 0..4 {
        for j in 0..4 {
            let mut s = 0_f64;
            for k in 0..4 {
                s += (a[i * 4 + k] as f64) * (b[k * 4 + j] as f64);
            }
            m[i * 4 + j] = s as f32;
        }
    }
    m
}

// Exact DWORDs for getters. Only the derived draw fields belong in a pipeline key.
// Keep the full tables outside State, which is copied at every draw.
#[derive(Clone, Copy)]
struct Numeric {
    render: [u32; N_RS],
    samplers: [[u32; 14]; 21],
    stages: [[u32; 33]; 8],
}
const DEFAULT_NUMERIC: Numeric = Numeric {
    render: DEFAULT_RS,
    samplers: [DEFAULT_SAMPLER; 21],
    stages: DEFAULT_TSS,
};
static mut NUMERIC: Numeric = DEFAULT_NUMERIC;

#[no_mangle]
pub unsafe extern "C" fn auto_depth(enabled: u32) {
    (*addr_of_mut!(NUMERIC)).render[ZENABLE as usize] = enabled;
    DEVICE.test = enabled != 0;
}

// A double represents every DWORD and both negative status values exactly.
#[no_mangle]
pub unsafe extern "C" fn numeric_state(table: u32, slot: u32, kind: usize) -> f64 {
    let n = &*addr_of!(NUMERIC);
    match table {
        0 if VALID_RS.get(kind) == Some(&true) => n.render[kind] as f64,
        1 if (1..=13).contains(&kind) => match targets::sampler_slot(slot) {
            Ok(i) => n.samplers[i][kind] as f64,
            Err(_) => -1.,
        },
        2 if slot < 8 => {
            if VALID_TSS.get(kind) == Some(&true) {
                n.stages[slot as usize][kind] as f64
            } else {
                -2.
            }
        }
        3 if slot < 16 => DEVICE.frequency[slot as usize] as f64,
        4 if kind < 6 => DEVICE.view[kind] as f64,
        5 if kind < 4 => DEVICE.scissor[kind] as f64,
        6 if kind < N_RS => n.render[kind] as f64,
        7 | 8 if slot < 8 && kind < 33 => {
            let k = if table == 7 && kind == 12 { 13 } else { kind as u32 };
            if let Some(key) = legacy::sampler(k) {
                let v = n.samplers[slot as usize][key as usize];
                let value = match (table, key, v) {
                    (7, 5, 3) => 5,
                    (7, 5, 4 | 5) => v - 1,
                    (7, 7, _) => v.wrapping_add(1),
                    _ => v,
                };
                value as f64
            } else {
                n.stages[slot as usize][kind] as f64
            }
        }
        _ => -1.,
    }
}

// Validate only operands consumed by the operation. D3DTA modifiers do not
// affect the selector. TEMP (5) and CONSTANT (6) are available in D3D9.
fn readable(op: u32, arg1: u32, arg2: u32, arg0: u32) -> bool {
    op == 1
        || ((op == 3 || arg1 & 7 != 7)
            && (op == 2 || arg2 & 7 != 7)
            && (op < 25 || arg0 & 7 != 7))
}

// ValidateDevice uses the same fixed-function state as the next draw, even
// after batched setters. A pixel shader replaces the whole cascade.
#[no_mangle]
pub unsafe extern "C" fn validate_device() -> u32 {
    if stages::bound_shader(1) != 0 {
        return 0;
    }
    let n = &*addr_of!(NUMERIC);
    for s in &n.stages {
        if s[1] == 1 {
            break;
        }
        if !matches!(s[1], 2..=16 | 18..=26) {
            return 0x88760819;
        }
        if !readable(s[1], s[2], s[3], s[26]) {
            return 0x8876081a;
        }
        // Bump operations cannot be used for alpha.
        if !matches!(s[4], 1..=16 | 18..=21 | 24..=26) {
            return 0x8876081b;
        }
        if !readable(s[4], s[5], s[6], s[27]) {
            return 0x8876081c;
        }
    }
    // Filters are checked even on disabled fixed-function stages.
    for s in &n.samplers[..8] {
        if !(1..=3).contains(&s[5]) || !(1..=3).contains(&s[6]) || s[7] > 2 {
            return 0x88760822;
        }
    }
    0
}

#[derive(Clone, Copy)]
struct State {
    size: [u32; 2],
    bindings: Bindings,
    view: [u32; 6],
    scissor: [u32; 4],
    clip: bool,
    scene: bool,
    fvf_width: u32,
    index_base: u32,
    world_normals: bool,
    vb: usize,
    streams: [(usize, u32, u32); 15],
    frequency: [u32; 16],
    ib: usize,
    offset: u32,
    stride: u32,
    lighting: bool,
    point_sprite: bool,
    point: [u32; 3],
    transforms: [Matrix; 3],
    cull: u32,
    test: bool,
    write: bool,
    compare: u32,
    mask: u32,
    target_format: u32,
    blend: bool,
    src: u32,
    dst: u32,
}
impl State {
    const fn new(w: u32, h: u32) -> Self {
        Self {
            size: [w, h],
            bindings: Bindings::NEW,
            view: [0, 0, w, h, 0, 1f32.to_bits()],
            scissor: [0, 0, w, h],
            clip: false,
            scene: false,
            fvf_width: 0,
            index_base: 0,
            world_normals: false,
            vb: 0,
            streams: [(0, 0, 0); 15],
            frequency: [1; 16],
            ib: 0,
            offset: 0,
            stride: 0,
            lighting: true,
            point_sprite: false,
            point: [1f32.to_bits(), 1f32.to_bits(), 64f32.to_bits()],
            transforms: [IDENTITY; 3],
            cull: 3,
            test: true,
            write: true,
            compare: 4,
            mask: 15,
            target_format: 0,
            blend: false,
            src: 2,
            dst: 1,
        }
    }
    // The JS ring decodes rectIn from unsigned DWORDs. Only intersect
    // when the viewport, attachment and scissor enable for this operation are known.
    fn clip_bounds(&self, [w, h]: [u32; 2]) -> [u32; 4] {
        let [x, y, width, height, _, _] = self.view;
        let [left, top, right, bottom] = if self.clip {
            self.scissor
        } else {
            [0, 0, w, h]
        };
        let l = x.max(left).min(w);
        let t = y.max(top).min(h);
        let r = (x + width).min(right).min(w).max(l);
        let b = (y + height).min(bottom).min(h).max(t);
        [l, t, r, b]
    }

    fn custom_transformed(&self) -> bool {
        self.bindings.fvf == u32::MAX
            && self.bindings.declaration != 0
            && declarations::declaration(self.bindings.declaration)
                .is_ok_and(|d| d.attribute(9)[1] == 3)
    }
    fn xyzb(&self) -> bool {
        matches!(self.bindings.fvf & 0x400e, 6 | 8 | 10 | 12 | 14)
    }
    fn layout(&self, programmable: bool) -> Checked<u32> {
        if (programmable || self.bindings.fvf != u32::MAX) && self.bindings.declaration != 0 {
            return Ok(declarations::widths(self.bindings.declaration, programmable)?[0]);
        }
        if programmable && self.fvf_width != 0 {
            return Ok(self.fvf_width);
        }
        let fvf = self.bindings.fvf;
        if fvf == 0 {
            return Err(INVALID);
        }
        if self.xyzb() {
            // Fixed XYZB1..5 still occupy all beta slots when blending is
            // disabled. from_fvf includes a packed LASTBETA in the byte count.
            if fvf & !0xffff_dffe != 0 || fvf & 0x9000 == 0x9000
                || self.fvf_width == 0
            {
                return Err(UNSUPPORTED);
            }
            return Ok(self.fvf_width);
        }
        // Up to eight coordinate sets, optional normal and two independent colors.
        if fvf & !0xffff4ff6 != 0
            || fvf >> 8 & 15 > 8
            || !matches!(fvf & 0x4016, 2 | 4 | 0x12 | 0x4002 | 0x4012)
        {
            return Err(UNSUPPORTED);
        }
        Ok(self.fvf_width)
    }
    fn set(&mut self, rs: u32, value: u32) {
        // The reference stores any DWORD, normalizing out-of-domain enums only
        // when they feed WebGPU. Preserve the unmodified value in Numeric.
        let value = match rs {
            STENCILFAIL | STENCILZFAIL | STENCILPASS | STENCILFUNC | ALPHAFUNC | ZFUNC
            | CCW_STENCILFAIL | CCW_STENCILZFAIL | CCW_STENCILPASS | CCW_STENCILFUNC
                if !(1..=8).contains(&value) =>
            {
                DEFAULT_RS[rs as usize]
            }
            BLENDOP | BLENDOPALPHA if !(1..=5).contains(&value) => 1,
            CULLMODE if !(1..=3).contains(&value) => 3,
            SRCBLEND | SRCBLENDALPHA if !(1..=15).contains(&value) => 2,
            DESTBLEND | DESTBLENDALPHA if !matches!(value, 1..=11 | 14 | 15) => 1,
            SLOPESCALEDEPTHBIAS | DEPTHBIAS if !f32::from_bits(value).is_finite() => 0,
            _ => value,
        };
        match rs {
            DEPTHBIAS => self.bindings.bias = value,
            BLENDFACTOR => self.bindings.blend_factor = value,
            SEPARATEALPHABLENDENABLE => {
                self.bindings.alpha_blend =
                    (self.bindings.alpha_blend & 0xffff) | (((value != 0) as u32) << 16)
            }
            SRCBLENDALPHA | DESTBLENDALPHA | BLENDOPALPHA => {
                let shift = 4 * (rs - SRCBLENDALPHA);
                self.bindings.alpha_blend =
                    (self.bindings.alpha_blend & !(15 << shift)) | (value << shift);
            }
            COLORWRITEENABLE1 | COLORWRITEENABLE2 | COLORWRITEENABLE3 => {
                let shift = 4 * (rs - COLORWRITEENABLE1);
                self.bindings.masks =
                    (self.bindings.masks & !(15 << shift)) | ((value & 15) << shift);
            }
            TWOSIDEDSTENCILMODE => {
                self.bindings.ccw = (self.bindings.ccw & 0xffff) | (((value != 0) as u32) << 16)
            }
            CCW_STENCILFAIL | CCW_STENCILZFAIL | CCW_STENCILPASS | CCW_STENCILFUNC => {
                let shift = 4 * (rs - CCW_STENCILFAIL);
                self.bindings.ccw = (self.bindings.ccw & !(15 << shift)) | (value << shift);
            }
            DITHERENABLE => self.bindings.dither = value,
            FOGENABLE => self.bindings.fog = (value != 0) as u32,
            ALPHAFUNC => self.bindings.alpha_func = value,
            ALPHAREF => self.bindings.alpha_ref = value & 255,
            ALPHATESTENABLE => self.bindings.alpha_test = value,
            POINTSIZE => self.point[0] = value,
            POINTSIZE_MIN => self.point[1] = value,
            POINTSIZE_MAX => self.point[2] = value,
            STENCILENABLE => self.bindings.stencil_on = value,
            STENCILFAIL | STENCILZFAIL | STENCILPASS | STENCILFUNC => {
                let shift = 4 * (rs - STENCILFAIL);
                self.bindings.stencil = (self.bindings.stencil & !(15 << shift)) | (value << shift);
            }
            STENCILREF => self.bindings.stencil_reference = value & 255,
            STENCILMASK => self.bindings.stencil_read = value & 255,
            STENCILWRITEMASK => self.bindings.stencil_write = value & 255,
            BLENDOP => self.bindings.blend_op = value,
            SLOPESCALEDEPTHBIAS => self.bindings.slope = value,
            POINTSPRITEENABLE => self.point_sprite = value != 0,
            CULLMODE => self.cull = value,
            LIGHTING => self.lighting = value != 0,
            SCISSORTESTENABLE => self.clip = value != 0,
            ZENABLE => self.test = value != 0,
            ZWRITEENABLE => self.write = value != 0,
            ZFUNC => self.compare = value,
            COLORWRITEENABLE => self.mask = value & 15,
            ALPHABLENDENABLE => self.blend = value != 0,
            SRCBLEND => self.src = value,
            DESTBLEND => self.dst = value,
            _ => {}
        }
    }
    fn opaque_target(&self) -> bool {
        matches!(self.target_format, 22..=24 | 30 | 50 | 81)
    }
    fn luminance(&self) -> bool {
        matches!(self.target_format, 50..=52 | 81)
    }
    // Packed immutable WebGPU pipeline descriptor. The stride is a separate cache dimension.
    fn key(&self, topology: u32, strip_format: u32) -> u32 {
        // XRGB and L targets use RGBA storage. Preserve the implicit one in
        // alpha, even if a draw supplies a different source alpha for blending.
        let mask = if self.opaque_target() { self.mask & 7 } else { self.mask };
        let blend = if self.blend {
            match self.src {
                12 => 5 | (6 << 4),
                13 => 6 | (5 << 4),
                _ => self.src | self.dst << 4,
            }
        } else {
            0
        };
        let depth = if self.test {
            self.compare | ((self.write as u32) << 4)
        } else {
            8
        };
        topology
            | (strip_format << 2)
            | (((self.bindings.fvf & 0x400e == 4) as u32) << 4)
            | ((self.cull - 1) << 5)
            | (depth << 7)
            | (mask << 12)
            | (blend << 16)
            | (((self.bindings.fvf & 0x40 == 0) as u32) << 24)
            | (((self.bindings.fvf & 0xf00 != 0) as u32) << 25)
    }
}

#[derive(Clone, Copy)]
enum Op {
    Partial(u32, u32, [u32; 4], usize, Bindings),
    Stretch(u32, u32, [u32; 4], [u32; 4], u32, usize),
    Clear(u32, u32, f32, u32, Bindings),
    Draw {
        key: u32,
        stride: u32,
        vertex: usize,
        index: usize,
        format: u32,
        count: usize,
        uniform: usize,
        vs: u32,
        ps: u32,
        bindings: Bindings,
        pixel_uniform: usize,
        vb: usize,
        ib: usize,
        first: u32,
        base: i32,
        high: usize,
        view: [u32; 6],
        scissor: [u32; 4],
    },
}
impl Op {
    unsafe fn emit(&self) {
        match *self {
            Self::Stretch(src, dst, [sx, sy, sw, sh], [dx, dy, dw, dh], filter, at) => {
                stretch(src, dst, sx, sy, sw, sh, dx, dy, dw, dh, filter, at)
            }
            Self::Partial(flags, stencil, [x, y, w, h], at, ref b) => {
                clear_rect(flags, stencil, x, y, w, h, at, b)
            }
            Self::Clear(flags, c, z, stencil, ref bindings) => {
                let channel = |shift: u32| ((c >> shift) & 255) as f32 / 255.;
                clear(
                    flags,
                    channel(16),
                    channel(8),
                    channel(0),
                    channel(24),
                    z,
                    stencil,
                    bindings,
                );
            }
            Self::Draw {
                key,
                stride,
                vertex,
                index,
                format,
                count,
                uniform,
                vs,
                ps,
                ref bindings,
                pixel_uniform,
                vb,
                ib,
                first,
                base,
                high,
                view: [vx, vy, vw, vh, n, f],
                scissor: [x, y, r, b],
            } => {
                // Match FrameCommands.viewport before WebGPU clamps the range.
                // Keep the original application state for GetViewport. Use JS
                // precision for the addition, then round to the same f32.
                let near = f32::from_bits(n);
                let far = f32::from_bits(f);
                let far = if far > near { far } else { (near as f64 + 0.001) as f32 };
                draw(
                    &DrawWords {
                        key,
                        view: [vx, vy, vw, vh],
                        near: near.clamp(0., 1.),
                        far: far.clamp(0., 1.),
                        scissor: [x, y, r - x, b - y],
                        kept: bindings.pipeline(key, stride),
                    },
                    stride,
                    vertex,
                    index,
                    format,
                    count,
                    uniform,
                    high,
                    vs,
                    ps,
                    bindings,
                    pixel_uniform,
                    vb,
                    ib,
                    first,
                    base,
                );
            }
        }
    }
}

// Input is an unmodified contiguous run of ring records, including inline UP data.
// The tail supplies only dynamic uniforms and fan indices, in the same GPU upload.
struct Batch<'a> {
    fixed: fixed::Edit,
    numeric: Numeric,
    stages: stages::Stages,
    extra: Option<stages::Extra>,
    buffers: &'a mut Resources,
    reads: buffers::ReadSet,
    renames: &'a mut [(usize, usize)],
    renamed: usize,
    ids: Option<&'a [u32]>,
    tail: &'a mut [u32],
    base: usize,
    cursor: usize,
    ops: &'a mut [Op],
    len: usize,
    state: State,
    uniform: Option<usize>,
    uniform_points: bool,
    uniform_blend: Blend,
    // How the fixed stages shade by that block (`combiner::number`).
    shape: u32,
    /// The last uniform blocks of each kind (globals, VS, PS): where, and their words.
    last: [[(usize, usize); KEPT_BLOCKS]; 3],
    has_draw: bool,
    upload_from: usize,
    sent: [usize; 4],
    split: bool,
    emitting: bool,
    played: bool,
    refused: [u32; 6],
    mixed_refusal: bool,
    captured: bool,
    undrawn: u32,
}
/// One-pixel points, in the two bits a list leaves of a strip's index format.
const POINTS: u32 = 3 << 2;
/// What a draw goes as where WebGPU has no such primitive: the topology of its list and a
/// triangle's indices in it. A fill mode is one too, an edge or a corner at a time.
fn listed(primitive: u32, render: &[u32; N_RS]) -> Option<(u32, usize)> {
    match (primitive, render[FILLMODE as usize]) {
        (4..=6, 1) => Some((POINTS, 3)),
        (4..=6, 2) => Some((0, 6)),
        (6, _) => Some((2, 3)),
        (5, _) if render[SHADEMODE as usize] == 1 => Some((2, 3)),
        _ => None,
    }
}
// The vertices of one primitive of a draw, a line's second twice; none where one is not there.
fn corners(primitive: u32, as_listed: bool, i: usize,
    index_at: impl Fn(usize) -> Option<u32>) -> Option<[u32; 3]> {
    // Match putList in the JS renderer. Keep D3D's provoking vertex first,
    // including odd strip triangles, without changing winding or source data.
    let [a, b, c] = match primitive {
        2 => [2 * i, 2 * i + 1, 2 * i + 1],
        3 => [i, i + 1, i + 1],
        4 => [3 * i, 3 * i + 1, 3 * i + 2],
        5 => {
            let odd = i & 1;
            [i, i + 1 + odd, i + 2 - odd]
        }
        _ if as_listed => [i + 1, i + 2, 0],
        _ => [0, i + 1, i + 2],
    };
    Some([index_at(a)?, index_at(b)?, index_at(c)?])
}
fn shape(pt: u32, n: usize) -> Checked<(u32, usize)> {
    if n == 0 || n > 0x0fff_ffff {
        return Err(INVALID);
    }
    match pt {
        1 => Ok((4, n)),
        2 => Ok((0, 2 * n)),
        3 => Ok((1, n + 1)),
        4 => Ok((2, 3 * n)),
        5 => Ok((3, n + 2)),
        6 => Ok((2, n + 2)),
        _ => Err(UNSUPPORTED),
    }
}
// A missing sampler disables just the channel that reads it. Other
// arguments (notably TFACTOR and CONSTANT) still contribute to a draw.
fn stage_op(t: &[u32; 33], op: usize, arg0: usize, bound: bool) -> u32 {
    let code = t[op];
    let texture = |i: usize| t[i] & 15 == 2;
    if !bound && code != 1 && (matches!(code, 13 | 15 | 22 | 23)
        || (code != 3 && texture(op + 1))
        || (code != 2 && texture(op + 2))
        || (matches!(code, 25 | 26) && texture(arg0))) {
        return 2 | (1 << 8); // SELECTARG1 CURRENT
    }
    (code & 255)
        | ((t[op + 1] & 63) << 8)
        | ((t[op + 2] & 63) << 16)
        | ((t[arg0] & 63) << 24)
}

// Combiner stages that only read registers need no sampler. Compact the
// active textures, carrying each logical stage's sampler and coordinates
// with its view. Short chains keep the smaller fixed fragment.
#[derive(Clone, Copy)]
struct CombinerChain {
    count: usize,
    sources: [usize; 8],
    reads: usize,
    post: bool,
    kinds: u32,
}

impl CombinerChain {
    const SHORT: Self = Self {
        count: 0, sources: [0, 1, 8, 8, 8, 8, 8, 8], reads: 0, post: false, kinds: 0,
    };
    // Per physical read: sampler state, mirror and previous bump, matrix.
    const READ_WORDS: usize = 8 * 12;

    fn many(self) -> bool {
        self.post || self.reads > 2 || self.kinds != 0
    }

    fn active(numeric: &Numeric, bindings: &Bindings, post: bool) -> Checked<Self> {
        let count = numeric.stages.iter().take_while(|row| row[1] != 1).count();
        // Short color/comparison programs have no raw depth layout.
        if count <= 2 && !bindings.samplers[..count].iter().any(|bits| (bits >> 17) & 127 == 64) {
            return Ok(Self::SHORT);
        }
        let mut sources = [8; 8];
        let mut kinds = 0;
        let mut n = 0;
        for i in 0..count {
            let id = bindings.textures[i];
            if id != 0 {
                // Two bits per packed sampler. Zero preserves the existing
                // all-2D path. Raw INTZ is not a comparison view.
                let ty = match (textures::lookup(id)?.kind, (bindings.samplers[i] >> 17) & 127) {
                    (2, 1) => 3,
                    (2, 64) => {
                        // Bits 16..23 distinguish raw from compared depth in
                        // the same packed slot, including sparse chains.
                        kinds |= 1 << (16 + n);
                        3
                    }
                    (_, 1 | 64) => return Ok(Self::SHORT),
                    (2, _) => 0,
                    (3, _) => 1,
                    (4, _) => 2,
                    _ => return Ok(Self::SHORT),
                };
                kinds |= ty << (2 * n);
                sources[n] = i;
                n += 1;
            }
        }
        // Even a single physical read in a long chain can require oT7.
        Ok(Self { count, sources, reads: n, post: post && n != 0, kinds })
    }

    fn source(self, i: usize) -> usize {
        self.sources.get(i).copied().filter(|&s| s < 8).unwrap_or(i)
    }

    fn bind(self, mut b: Bindings) -> Bindings {
        if self.count != 0 {
            // Only the draw snapshot changes. The device state keeps its boolean.
            // Bit 4 selects the VS output bank, leaving 1..8 physical reads.
            if self.many() {
                b.second_stage = self.reads as u32 | ((self.post as u32) << 4) | (self.kinds << 5);
            }
            for (dest, source) in self.sources.into_iter().take(self.reads.max(2)).enumerate() {
                b.textures[dest] = if source < 8 { b.textures[source] } else { 0 };
                b.samplers[dest] = if source < 8 { b.samplers[source] } else { 0 };
            }
        }
        b
    }
}

// Of the draws by a vertex shader, for a report: how many, how many of them in software, and the
// bytes of constants sent, their own and those past the hardware's.
static mut VERTEX_SENT: [f64; 4] = [0.; 4];
#[no_mangle]
pub extern "C" fn vertex_sent() -> *const f64 {
    addr_of!(VERTEX_SENT).cast()
}
// What a program's reads take of each sampler beside WebGPU's (`Sampling` in translate.rs).
fn samplings(samplers: &[[u32; 14]], out: &mut [u32]) {
    for (row, sampler) in out.chunks_exact_mut(targets::SAMPLING).zip(samplers) {
        for (to, shift) in row.iter_mut().zip([16, 8, 0, 24]) {
            *to = ((sampler[4] >> shift & 255) as f32 / 255.0).to_bits();
        }
        for axis in 0..3 {
            row[4 + axis] = (sampler[1 + axis] == 5) as u32;
        }
        // As far as hardware moves a level.
        let bias = f32::from_bits(sampler[8]);
        row[7] = if bias.is_finite() { bias.clamp(-16., 16.).to_bits() } else { 0 };
    }
}
impl Batch<'_> {
    // At most two aligned blocks per draw (globals, VS, PS). The largest
    // pair is a fully lit fixed fragment and a VS with all aux registers.
    const UNIFORM_ROOM: usize = (fixed::LIGHTS + CombinerChain::READ_WORDS + 32 * 28) + (256 * 4 + 8 + 80)
        + 20 * targets::SAMPLING + 2 * fixed::CLIP_WORDS
        + fixed::BLEND_WORDS + fixed::MOST_WORLDS * 16 + 2 * 63;

    unsafe fn emit_part(&self) {
        for (all, sent) in (*addr_of_mut!(VERTEX_SENT)).iter_mut().zip(self.sent) {
            *all += sent as f64;
        }
        if self.has_draw {
            upload(
                addr_of!(WORD_ARENA).cast::<u32>().add(self.upload_from),
                (self.cursor - self.upload_from) * 4,
                self.upload_from * 4,
            );
        }
        if self.len != 0 {
            for op in &self.ops[..self.len] {
                op.emit();
            }
            submit();
        }
    }

    fn make_room(&mut self, ops: usize, words: usize) {
        if self.ids.is_none() || self.len == 0
            || (self.len + ops <= MAX_OPS && words <= WORDS - self.cursor)
        {
            return;
        }
        // Never submit a prefix of an unvalidated packet. Only the second
        // pass emits as it goes. Keep bindings, object indices and renames.
        self.split = true;
        if self.emitting {
            unsafe { self.emit_part() }
        }
        self.len = 0;
        self.sent = [0; 4];
        self.cursor = self.base;
        self.upload_from = WORDS;
        self.has_draw = false;
        self.uniform = None;
        self.last = [[(0, 0); KEPT_BLOCKS]; 3];
        self.stages.vs.offset = None;
        self.stages.ps.offset = None;
        self.stages.high_at = None;
    }

    fn physical(&self, owner: usize) -> Checked<usize> {
        match self.buffers.moved(owner) {
            Some(slot) => Ok(slot),
            None => self.buffers.storage(owner, 0.),
        }
    }
    fn reserve(&mut self, count: usize, align: usize) -> Checked<usize> {
        let start = (self.cursor + align - 1) & !(align - 1);
        if start + count > WORDS {
            return Err(FULL);
        }
        self.upload_from = self.upload_from.min(start);
        self.cursor = start + count;
        Ok(start)
    }
    // The uniform block just filled, or one of the last of its kind where that
    // has the same bits: a state set to what it was, or in turns with others.
    // `before` is where the room was before the block.
    fn settled(&mut self, kind: usize, before: usize, start: usize) -> usize {
        let words = self.cursor - start;
        let at = start - self.base;
        let kept = &mut self.last[kind];
        let same = kept.iter().position(|&(last, size)| size == words
            && self.tail[last - self.base..][..words] == self.tail[at..at + words]);
        let place = same.unwrap_or(KEPT_BLOCKS - 1);
        let block = if same.is_some() {
            self.cursor = before;
            kept[place]
        } else {
            (start, words)
        };
        kept.copy_within(..place, 1);
        kept[0] = block;
        block.0
    }
    fn push(&mut self, op: Op) -> Checked<()> {
        *self.ops.get_mut(self.len).ok_or(FULL)? = op;
        self.len += 1;
        Ok(())
    }
    fn srgb_write(&self) -> Checked<bool> {
        if self.numeric.render[SRGBWRITEENABLE as usize] == 0 {
            return Ok(false);
        }
        let rt = self.state.bindings.colors[0];
        Ok(rt == 0 || matches!(targets::color(rt, false)?.1, 1 | 2))
    }
    fn clip_mask(&self) -> u32 {
        let mask = self.numeric.render[CLIPPLANEENABLE as usize] & 63;
        if mask == 0 || self.numeric.render[CLIPPING as usize] == 0 {
            return 0;
        }
        let s = &self.state;
        if self.stages.active_vertex() == 0 && (s.bindings.fvf & 0x400e == 4 || s.custom_transformed()) {
            return 0;
        }
        mask
    }
    // A programmable vertex stage still feeds the fixed color cascade.
    // Avoid the extra uniforms when both channels just pass CURRENT through.
    fn constant_stage(&self, color: u32, alpha: u32) -> bool {
        self.stages.ps.id == 0 && self.numeric.stages[0][1] != 1
            && self.state.bindings.textures[0] == 0
            && (self.state.bindings.second_stage != 0
                || color & 0xffff != 0x102 || alpha & 0xffff != 0x102)
    }
    fn blended(&self) -> Checked<Blend> {
        let asked = self.numeric.render[VERTEXBLEND as usize];
        let by_index = self.numeric.render[INDEXEDVERTEXBLENDENABLE as usize] != 0;
        let b = &self.state.bindings;
        // No vertex blended is most of them, and costs no search of its format.
        if asked == 0 && !by_index || self.stages.active_vertex() != 0
            || b.fvf & 0x400e == 4 || self.state.custom_transformed()
        {
            return Ok(Blend::None);
        }
        Blend::of(b.declaration, b.fvf, if asked == 0 { 256 } else { asked }, by_index)
    }
    // The world matrices a blended vertex's shader has room for. Of the sizes there are few, a
    // pipeline being made for each.
    fn worlds(&self, blend: Blend) -> usize {
        match blend {
            Blend::Worlds { indexed: true, .. } => match self.fixed.last_world() {
                0..=15 => 16,
                16..=63 => 64,
                _ => fixed::MOST_WORLDS,
            },
            Blend::Worlds { .. } => 4,
            _ => 0,
        }
    }
    fn globals(&mut self, points: bool, blend: Blend, chain: CombinerChain) -> Checked<usize> {
        if points != self.uniform_points || blend != self.uniform_blend {
            self.uniform_blend = blend;
            self.uniform = None;
            self.uniform_points = points;
        }
        if let Some(at) = self.uniform {
            if self.shape == 0 || unsafe { combiner::live(self.shape) } {
                return Ok(at);
            }
        }
        // A beta field can contain bit 2 without being XYZRHW. Keep the
        // full layout for vertex fetch, but tell fixed transforms, lighting,
        // fog and point size that these are ordinary object-space positions.
        let fvf = if self.state.xyzb() {
            (self.state.bindings.fvf & !0x900e) | 2
        } else {
            self.state.bindings.fvf
        };
        let lit = self.state.lighting && fvf & 14 == 2;
        let mut lights = [0; 32];
        let count = if lit {
            self.fixed.enabled(&mut lights)?
        } else {
            0
        };
        let fog = self.numeric.render[FOGENABLE as usize] != 0;
        let t = &self.numeric.stages[0];
        let bound = self.state.bindings.textures[0] != 0;
        let color = stage_op(t, 1, 26, bound);
        let alpha = stage_op(t, 4, 27, bound);
        let active = self.stages.ps.id == 0 && t[1] != 1;
        let second = active && self.state.bindings.second_stage != 0;
        let constant = self.constant_stage(color, alpha);
        let textured = bound || self.stages.ps.id != 0 || constant;
        let short = if active && textured { 1 + second as usize } else { 0 };
        let clip = self.clip_mask();
        let worlds = self.worlds(blend);
        let made = match blend {
            Blend::None => 0,
            _ => fixed::BLEND_WORDS + worlds * 16,
        };
        let added = made + if clip != 0 { fixed::CLIP_WORDS } else { 0 };
        let fixed_end = if chain.many() {
            fixed::LIGHTS + CombinerChain::READ_WORDS
        } else if chain.count != 0 {
            fixed::LIGHTS
        } else {
            fixed::COMBINERS
        };
        let size = if added != 0 {
            fixed_end + added + count * 28
        } else if lit || chain.count != 0 {
            fixed_end + count * 28
        } else if textured || points {
            let matrices = self.numeric.stages.iter()
                .rposition(|t| matches!(t[24] & !256, 2..=4))
                .map_or(0, |i| i + 1);
            fixed::MATRICES + matrices * 16
        } else if fog {
            120
        } else {
            24
        };
        let before = self.cursor;
        let start = self.reserve(size, 64)?;
        let at = start - self.base;
        // A word the draw has no use for is zero, or equal blocks differ in it.
        self.tail[at..at + size].fill(0);
        let [mut world, view, projection] = self.state.transforms;
        let end = at + if made != 0 { fixed::COMBINERS + added } else { 0 };
        let (head, matrices) = self.tail[end - made..end].split_at_mut(made.min(fixed::BLEND_WORDS));
        match blend {
            Blend::None => {}
            Blend::Tween => head[0] = self.numeric.render[TWEENFACTOR as usize],
            Blend::Worlds { count, swapped, .. } => {
                head.copy_from_slice(&[count, swapped as u32, worlds as u32 - 1, 0]);
                self.fixed.worlds(matrices);
                // The vertex comes to the rest of the stage in the world already.
                world = IDENTITY;
            }
        }
        if clip != 0 {
            let offset = at + fixed::COMBINERS;
            self.fixed.clip_planes(
                &mut self.tail[offset..offset + fixed::CLIP_WORDS], clip, Some(world),
            );
        }
        let wvp = multiply(multiply(world, view), projection);
        let [x, y, w, h, _, _] = self.state.view;
        self.tail[at..at + 16].copy_from_slice(&wvp.map(f32::to_bits));
        self.tail[at + 16..at + 20].copy_from_slice(
            &[-(x as f32), -(y as f32), 2. / w as f32, -2. / h as f32].map(f32::to_bits),
        );
        self.tail[at + 20] = (!self.state.test) as u32
            | ((self.srgb_write()? as u32) << 1)
            | ((self.state.luminance() as u32) << 2)
            | ((constant as u32) << 3)
            | ((chain.count as u32) << 8)
            | (((second && self.state.bindings.textures[1] == 0) as u32) << 4);
        let b = &self.state.bindings;
        self.tail[at + 21] = if b.alpha_test != 0 { b.alpha_func } else { 8 };
        self.tail[at + 22] = (b.alpha_ref as f32 / 255.0).to_bits();
        if lit {
            self.fixed.lighting(
                &mut self.tail[at..at + size],
                &lights[..count],
                world,
                view,
                &self.numeric.render,
                fvf,
            );
        } else {
            self.tail[at + 23] = ((self.numeric.render[SPECULARENABLE as usize] != 0) as u32) << 1;
        }
        if fog {
            let at = &mut self.tail[at..at + size];
            let state = |key: u32| self.numeric.render[key as usize];
            let table = state(FOGTABLEMODE);
            let mode = if table != 0 {
                table
            } else if fvf & 4 == 0 {
                state(FOGVERTEXMODE)
            } else {
                0
            };
            let affine = projection[3] == 0.
                && projection[7] == 0.
                && projection[11] == 0.
                && projection[15] == 1.;
            at[23] |= 64 | (((table != 0) as u32) << 7);
            at[56..59].copy_from_slice(&[state(FOGSTART), state(FOGEND), state(FOGDENSITY)]);
            at[59] =
                (mode & 3) | ((affine as u32) << 2) | (((state(RANGEFOGENABLE) != 0) as u32) << 3);
            let color = state(FOGCOLOR);
            at[60..64].copy_from_slice(
                &[16, 8, 0, 24].map(|shift| (((color >> shift) & 255u32) as f32 / 255.0).to_bits()),
            );
        }
        if self.state.world_normals {
            self.tail[at + 23] |= 8;
        }
        let key = |slot: usize| -> Checked<u32> {
            if self.numeric.render[41] == 0 || b.textures[slot] == 0 {
                return Ok(0);
            }
            Ok(textures::lookup(b.textures[slot])?.key)
        };
        let mut world_view = fog;
        if textured || points || blend != Blend::None {
            let decl = if b.declaration != 0 {
                Some(declarations::declaration(b.declaration)?)
            } else {
                None
            };
            for i in 0..8 {
                let source_stage = chain.source(i);
                let t = &self.numeric.stages[source_stage];
                if chain.post {
                    // A VS already produced oT0..7. The logical stage names
                    // the output, independently of compaction and TEXCOORDINDEX.
                    let row = at + 128 + i * 4;
                    self.tail[row..row + 4].copy_from_slice(&[source_stage as u32, 4, 0, t[24] & 256]);
                    continue;
                }
                let set = t[11] & 0xffff;
                // Generated camera coordinates always supply xyz. The set in
                // TEXCOORDINDEX does not have to be present in the declaration.
                let mode = t[11] >> 16;
                let generated = matches!(mode, 1..=4);
                let width = if generated {
                    world_view = true;
                    3
                } else if set >= 8 {
                    0
                } else if let Some(d) = decl {
                    declarations::texcoord_width(d.attribute(5 | (set << 8))[1])
                } else if set < ((fvf >> 8) & 15) {
                    [2, 3, 4, 1][((fvf >> (16 + 2 * set)) & 3) as usize]
                } else {
                    0
                };
                let count = match t[24] & !256 {
                    n @ 2..=4 => n,
                    _ => 0,
                };
                let row = at + 128 + i * 4;
                let source = if generated { t[11] } else { set };
                self.tail[row..row + 4].copy_from_slice(&[source, width, count, t[24] & 256]);
                if count != 0 {
                    let offset = at + fixed::MATRICES + i * 16;
                    self.tail[offset..offset + 16].copy_from_slice(&self.fixed.texture_matrix(source_stage));
                }
            }
        }
        if self.stages.ps.id != 0 || blend != Blend::None {
            self.tail[at + 80] = fvf;
        }
        if self.stages.ps.id == 0 && textured {
            for i in 0..chain.count {
                let stage = &self.numeric.stages[i];
                let sample = chain.sources[..chain.reads].iter()
                    .position(|&slot| slot == i).map_or(0, |j| j as u32 + 1);
                let offset = at + fixed::COMBINERS + added + i * 4;
                self.tail[offset..offset+4].copy_from_slice(&[
                    stage_op(stage, 1, 26, sample != 0),
                    stage_op(stage, 4, 27, sample != 0),
                    stage[32],
                    (stage[28] & 15) | (sample << 8),
                ]);
            }
            if chain.many() {
                for (j, &i) in chain.sources[..chain.reads].iter().enumerate() {
                    let sampler = &self.numeric.samplers[i];
                    let mirror = (sampler[1] == 5) as u32
                        | (((sampler[2] == 5) as u32) << 1)
                        | (((sampler[3] == 5) as u32) << 2);
                    let bias = f32::from_bits(sampler[8]);
                    let prev = &self.numeric.stages[i.saturating_sub(1)];
                    let bump = if j > 0 && chain.sources[j - 1] + 1 == i { prev[1] } else { 0 };
                    let at = at + fixed::LIGHTS + added + j * 12;
                    self.tail[at..at + 12].copy_from_slice(&[
                        b.samplers[i] & !(7 << 29), sampler[4], textures::lookup(b.textures[i])?.lod,
                        if bias.is_finite() { bias.to_bits() } else { 0 },
                        mirror | key(i)?, bump, prev[22], prev[23],
                        prev[7], prev[8], prev[9], prev[10],
                    ]);
                }
            }
            let first = chain.source(0);
            let next = chain.source(1);
            let t = &self.numeric.stages[first];
            let sampler = &self.numeric.samplers[first];
            let mirror = (sampler[1] == 5) as u32
                | (((sampler[2] == 5) as u32) << 1)
                | (((sampler[3] == 5) as u32) << 2);
            let bias = f32::from_bits(sampler[8]);
            self.tail[at + 80..at + 92].copy_from_slice(&[
                fvf,
                if chain.count == 0 { color } else { t[1] },
                alpha,
                self.numeric.render[60],
                t[32],
                sampler[4],
                b.samplers[first] & !(7 << 29),
                t[11],
                if b.textures[first] == 0 { 0 } else { textures::lookup(b.textures[first])?.lod },
                if bias.is_finite() { bias.to_bits() } else { 0 },
                mirror | key(first)?,
                t[28],
            ]);
            if second {
                let v = &self.numeric.stages[next];
                let sampler = &self.numeric.samplers[next];
                let mirror = (sampler[1] == 5) as u32
                    | (((sampler[2] == 5) as u32) << 1)
                    | (((sampler[3] == 5) as u32) << 2);
                let bias = f32::from_bits(sampler[8]);
                self.tail[at + 92..at + 112].copy_from_slice(&[
                    t[7],
                    t[8],
                    t[9],
                    t[10],
                    t[22],
                    t[23],
                    0,
                    0,
                    stage_op(v, 1, 26, b.textures[1] != 0),
                    stage_op(v, 4, 27, b.textures[1] != 0),
                    v[32],
                    v[11],
                    sampler[4],
                    b.samplers[next] & !(7 << 29),
                    v[28],
                    0,
                    if b.textures[next] == 0 { 0 } else { textures::lookup(b.textures[next])?.lod },
                    if bias.is_finite() { bias.to_bits() } else { 0 },
                    mirror | key(next)?,
                    0,
                ]);
            }
        }
        if points {
            let [raw, min, max] = self.state.point.map(f32::from_bits);
            self.tail[at + 23] |= 32;
            self.tail[at + 39] = raw.max(min).min(max).to_bits();
            self.tail[at + 80] = fvf;
            self.tail[at + 112..at + 115].copy_from_slice(&self.state.point);
            self.tail[at + 115] = self.state.point_sprite as u32;
            self.tail[at + 116..at + 119].copy_from_slice(&self.numeric.render[158..161]);
            self.tail[at + 119] = if self.numeric.render[157] != 0 && fvf & 4 == 0 {
                world_view = true;
                (h as f32).to_bits()
            } else {
                0
            };
        }
        if world_view {
            self.tail[at + 64..at + 80].copy_from_slice(&multiply(world, view).map(f32::to_bits));
            // Coordinate generation observes this even when lighting is off.
            self.tail[at + 23] |= ((self.numeric.render[NORMALIZENORMALS as usize] != 0) as u32) << 4;
        }
        self.shape = if self.stages.ps.id != 0 {
            0
        } else {
            self.shape_of(at, chain, short)?
        };
        let start = self.settled(0, before, start);
        self.uniform = Some(start * 4);
        Ok(start * 4)
    }
    // `short`: the stages in use where there is no chain of them.
    fn shape_of(&self, at: usize, chain: CombinerChain, short: usize) -> Checked<u32> {
        let (b, block) = (&self.state.bindings, &self.tail[at..]);
        let mut shape = combiner::Shape::NONE;
        shape.output = block[20] >> 1 & 3;
        shape.flags = block[23] & (2 | 64 | 128);
        if shape.flags & 64 != 0 {
            shape.fog = block[59] & 7;
        }
        shape.alpha_func = block[21];
        shape.chain = chain.count != 0;
        shape.count = if shape.chain { chain.count } else { short };
        let reads = if shape.chain { chain.reads } else { shape.count };
        for j in 0..reads {
            let i = chain.source(j);
            if b.textures[i] == 0 {
                continue;
            }
            let (stage, sampler) = (&self.numeric.stages[i], &self.numeric.samplers[i]);
            let keyed = self.numeric.render[41] != 0 && textures::lookup(b.textures[i])?.key != 0;
            let before = if i == 0 || j > 0 && chain.source(j - 1) + 1 != i {
                0
            } else {
                self.numeric.stages[i - 1][1]
            };
            shape.reads[j] = combiner::Read {
                bits: b.samplers[i] & 0x00fe_0fff,
                mirror: (sampler[1] == 5) as u32 | ((sampler[2] == 5) as u32) << 1
                    | ((sampler[3] == 5) as u32) << 2 | (keyed as u32) << 3,
                bump: if j > 0 && matches!(before, 22 | 23) { before } else { 0 },
                coordinate: (stage[24] & 256 != 0) as u32 | if chain.post { i as u32 * 2 } else { 0 },
            };
        }
        for i in 0..shape.count {
            let stage = &self.numeric.stages[i];
            let read = if shape.chain {
                chain.sources[..chain.reads].iter().position(|&slot| slot == i).map_or(0, |j| j + 1)
            } else if b.textures[i] != 0 {
                i + 1
            } else {
                0
            };
            shape.stages[i] = combiner::Stage {
                color: combiner::used(stage_op(stage, 1, 26, read != 0)),
                alpha: combiner::used(stage_op(stage, 4, 27, read != 0)),
                read: read as u32,
                temp: stage[28] & 15 == 5,
            };
        }
        Ok(unsafe { combiner::number(&shape) })
    }
    fn vertex_constants(&mut self) -> Checked<usize> {
        let vs = if let Some(at) = self.stages.vs.offset {
            at
        } else {
            // The D3D9 program ABI appends the viewport register immediately
            // after the highest vertex float register read by the shader.
            let words = self.stages.vs.used * 4;
            let aux = self.stages.vs.aux;
            let clip = self.clip_mask();
            let registers = words + 8 + stages::aux_words(aux);
            let clipped = registers + if clip != 0 { fixed::CLIP_WORDS } else { 0 };
            let size = clipped + targets::SAMPLING * self.state.bindings.sampled(true);
            self.sent[2] += size * 4;
            let before = self.cursor;
            let at = self.reserve(size, 64)?;
            let pos = at - self.base;
            self.stages.upload_vertex(&mut self.tail[pos..pos + words]);
            let [x, y, w, h, _, _] = self.state.view;
            self.tail[pos + words..pos + words + 4].copy_from_slice(
                &[2. / w as f32, -2. / h as f32, 0. - x as f32, 0. - y as f32].map(f32::to_bits),
            );
            self.tail[pos + words + 4..pos + words + 7].copy_from_slice(&self.state.point);
            self.tail[pos + words + 7] = if aux & stages::HIGH_READ != 0 {
                ((stages::LOW + self.stages.high_read()) as f32).to_bits()
            } else {
                0
            };
            if aux != 0 {
                stages::upload_extra(
                    self.extra.as_ref(),
                    aux,
                    false,
                    &mut self.tail[pos + words + 8..pos + registers],
                );
            }
            if clip != 0 {
                self.fixed.clip_planes(&mut self.tail[pos + registers..pos + clipped], clip, None);
            }
            samplings(&self.numeric.samplers[16..], &mut self.tail[pos + clipped..pos + size]);
            let at = self.settled(1, before, at);
            self.stages.vs.offset = Some(at * 4);
            at * 4
        };
        self.sent[0] += 1;
        self.sent[1] += self.stages.software as usize;
        let high = self.stages.high_read() * 4;
        if high != 0 && self.stages.high_at.is_none() {
            let at = self.reserve(high, 64)?;
            let pos = at - self.base;
            self.stages.upload_high(&mut self.tail[pos..pos + high]);
            self.stages.high_at = Some(at * 4);
            self.sent[3] += high * 4;
        }
        Ok(vs)
    }
    // Append two vec4s after all existing PS registers, including auxiliary
    // constants and SM1 bump rows. Neither register indexing nor the alpha
    // test, sRGB and projection-mask fields change.
    fn pixel_constants(&mut self) -> Checked<usize> {
        let ps = if let Some(at) = self.stages.ps.offset {
            at
        } else {
            let words = self.stages.ps.used * 4;
            let aux = self.stages.ps.aux;
            let bumps = stages::bump_count(aux);
            let registers = words + 4 + stages::aux_words(aux) + 8 * bumps;
            let fogged = registers + 8 * self.state.bindings.fog as usize;
            let size = fogged + targets::SAMPLING * self.state.bindings.sampled(false);
            let before = self.cursor;
            let at = self.reserve(size, 64)?;
            let pos = at - self.base;
            self.tail[pos..pos + words].copy_from_slice(&self.stages.ps.words[..words]);
            let state = self.state.bindings;
            let func = if state.alpha_test == 0 {
                8
            } else {
                state.alpha_func
            };
            self.tail[pos + words] = (func as f32).to_bits();
            self.tail[pos + words + 1] = (state.alpha_ref as f32 / 255.0).to_bits();
            // Keep the existing alpha register layout. The output mode is a
            // two-bit integer stored exactly as a float, like the projection mask.
            let mode = (self.srgb_write()? as u32) | ((self.state.luminance() as u32) << 1);
            self.tail[pos + words + 2] = (mode as f32).to_bits();
            // ps_1_1..1_3 TEX and TEXBEM use the same per-stage projection mask.
            let mut projected = 0u32;
            for (i, t) in self.numeric.stages[..4].iter().enumerate() {
                projected |= ((t[24] >> 8) & 1) << i;
            }
            self.tail[pos + words + 3] = (projected as f32).to_bits();
            if bumps != 0 {
                let rows = self.tail[pos + words + 4..pos + registers].chunks_exact_mut(8);
                for (row, t) in rows.zip(&self.numeric.stages) {
                    row.copy_from_slice(&[
                        t[7],
                        t[8],
                        t[9],
                        t[10],
                        t[22],
                        t[23],
                        0,
                        0,
                    ]);
                }
            } else if aux != 0 {
                stages::upload_extra(
                    self.extra.as_ref(),
                    aux,
                    true,
                    &mut self.tail[pos + words + 4..pos + registers],
                );
            }
            if state.fog != 0 {
                let rs = |key: u32| self.numeric.render[key as usize];
                let projection = self.state.transforms[2];
                let affine = projection[3] == 0.
                    && projection[7] == 0.
                    && projection[11] == 0.
                    && projection[15] == 1.;
                let mode = (rs(FOGTABLEMODE) & 3) | ((affine as u32) << 2);
                let fog = &mut self.tail[pos + registers..pos + fogged];
                fog[..4].copy_from_slice(&[
                    rs(FOGSTART), rs(FOGEND), rs(FOGDENSITY), (mode as f32).to_bits(),
                ]);
                let rgb = rs(FOGCOLOR);
                fog[4..].copy_from_slice(
                    &[16, 8, 0, 24].map(|i| (((rgb >> i) & 255u32) as f32 / 255.0).to_bits()),
                );
            }
            samplings(&self.numeric.samplers, &mut self.tail[pos + fogged..pos + size]);
            let at = self.settled(2, before, at);
            self.stages.ps.offset = Some(at * 4);
            at * 4
        };
        Ok(ps)
    }
    fn geometry(&mut self, a: &[u32], args_at: usize, indexed: bool, external: usize,
        refused: bool) -> Checked<()> {
        let args = if indexed { 8 } else { 4 };
        self.geometry_data(a, args_at, indexed, external, refused, a.get(args..).ok_or(INVALID)?)
    }
    fn geometry_data(&mut self, a: &[u32], args_at: usize, indexed: bool, external: usize,
        refused: bool, data: &[u32]) -> Checked<()> {
        let s = self.state;
        let programmable =
            self.stages.active_vertex() != 0 || (self.stages.ps.id != 0 && s.custom_transformed());
        // A refused UP still owns an inline packet. Check its complete layout
        // and indices without requesting a shader layout or borrowing data.
        let stride = if refused { 4 } else { s.layout(programmable)? };
        let args = if indexed { 8 } else { 4 };
        // JS drawPreconditions accepts valid draws outside a scene too.
        if a.len() < args {
            return Err(INVALID);
        }
        let step = a[args - 1];
        let n = a[if indexed { 3 } else { 1 }] as usize;
        // Large direct calls may reach MaxPrimitiveCount (d3d9/device.js).
        // Even a full uint32 triangle list fits in the existing index arena.
        let max_count = if external == 0 { 16384 } else { 0xffff };
        if n == 0 || n > max_count || step < stride || step > 2048 || step % 4 != 0 {
            return Err(INVALID);
        }
        let (mut topology, vertices) = shape(a[0], n)?;
        let list = listed(a[0], &self.numeric.render);
        if let Some((as_list, _)) = list {
            topology = as_list;
        }
        let mut format = if !indexed {
            0
        } else {
            match a[5] {
                101 => 1,
                102 => 2,
                _ => return Err(UNSUPPORTED),
            }
        };
        let index_words = (vertices * format as usize + 1) / 2;
        let reach = if indexed {
            a[1].checked_add(a[2]).ok_or(INVALID)? as usize
        } else {
            vertices
        };
        // The ring copies at most 16 KiB per UP draw. Larger calls come
        // through the direct host path as one standalone record, bounded
        // by capacity() and the same vertex and index checks below.
        let standalone = args_at == 2 && args + data.len() + 2 == self.base;
        if external != 0 {
            // Only the indices were copied into the command. Validate the
            // complete borrowed vertex span before allowing a GPU allocation.
            if !standalone || reach > 0x01000000 || data.len() != index_words
                || reach.checked_mul(step as usize) != Some(external)
            {
                return Err(INVALID);
            }
        } else if reach > 16384
            || (data.len() > 4096 && !standalone)
            || index_words + reach * (step as usize / 4) != data.len()
        {
            return Err(INVALID);
        }
        let index_at = |i: usize| match format {
            0 => i as u32,
            1 => (data[i / 2] >> ((i & 1) * 16)) & 65535,
            _ => data[i],
        };
        if indexed && (0..vertices).any(|i| !(a[1]..reach as u32).contains(&index_at(i))) {
            return Err(INVALID);
        }
        // Only the first stream is the program's memory: the others are read as they are set.
        let id = s.bindings.declaration;
        let widths = if id != 0 && !refused { declarations::widths(id, programmable)? } else { [0; 16] };
        for (stream, &width) in widths.iter().enumerate().skip(1) {
            if width == 0 {
                continue;
            }
            if s.streams[stream - 1].0 != 0 {
                let named = (0..vertices).map(index_at);
                let least = named.clone().min().unwrap_or(0) as usize;
                let most = named.max().unwrap_or(0) as usize;
                self.further(stream, width, (least, most), 0, 1, false)?;
                continue;
            }
            if width > 2048
                || programmable
                    && stages::vertex_needs(self.stages.active_vertex(), id, stream as u32)?
                    && !declarations::declaration(id)?
                        .zero_inputs(Some(stream as u32), a[0] == 1, true)
            {
                return Err(UNSUPPORTED);
            }
            // None set reads as zeros. Such a slot has no offset: its word says how many.
            self.state.bindings.streams[stream - 1] = [0, width, 0];
        }
        self.state.vb = 0;
        if indexed {
            self.state.ib = 0;
        }
        if refused {
            return Ok(());
        }
        self.state.bindings.instances = 1;
        if indexed && topology == 4 && external == 0 {
            let words = step as usize / 4;
            return self.indexed_points(vertices, step,
                |i| data[index_words + index_at(i) as usize * words..].get(..words));
        }
        // D3D9 accepts 0xffff as a strip vertex, WebGPU uint16 restarts.
        let widen = list.is_none() && topology & 1 != 0 && format == 1 && reach > 65535
            && (0..vertices).any(|i| index_at(i) == 65535);
        let indices = if let Some((_, each)) = list { each * n } else if widen { vertices } else { 0 };
        // Among other calls the data goes beside the uniforms: sent from where
        // it lies, it would take the calls after it along.
        let moved = external == 0 && !standalone;
        self.make_room(1, Self::UNIFORM_ROOM + self.stages.high_read() * 4 + indices
            + if moved { data.len() } else { 0 });
        let at = if moved {
            let start = self.reserve(data.len(), 1)?;
            let to = start - self.base;
            self.tail[to..to + data.len()].copy_from_slice(data);
            start
        } else {
            if external == 0 || (indexed && list.is_none() && !widen) {
                self.upload_from = self.upload_from.min(args_at + args);
            }
            args_at + args
        };
        let vertex = if external != 0 { 0 } else { (at + index_words) * 4 };
        let mut index = if indexed { at * 4 } else { 0 };
        let mut count = vertices;
        if let Some((_, each)) = list {
            (index, count) = self.list(a[0], each, n, |i| Some(index_at(i)))?;
            format = 2;
        } else if widen {
            let start = self.reserve(count, 1)?;
            for i in 0..count {
                self.tail[start - self.base + i] = index_at(i);
            }
            index = start * 4;
            format = 2;
        }
        self.queue(topology, step, vertex, index, format, count, 0, 0, 0, 0)
    }
    // A draw's primitives as the list that says them, `each` indices for one: where it lies and
    // how many there are. A primitive with a vertex that is not there (None) is no part of it.
    fn list(
        &mut self,
        primitive: u32,
        each: usize,
        n: usize,
        index_at: impl Fn(usize) -> Option<u32>,
    ) -> Checked<(usize, usize)> {
        let as_listed = self.as_listed();
        let start = self.reserve(each * n, 1)?;
        let mut count = 0;
        for i in 0..n {
            let Some(one) = corners(primitive, as_listed, i, &index_at) else { continue };
            let [a, b, c] = one;
            let all = [a, b, b, c, c, a];
            let at = start - self.base + count;
            self.tail[at..at + each].copy_from_slice(match each {
                6 => &all,
                2 => &all[..2],
                _ => &one,
            });
            count += each;
        }
        self.cursor = start + count;
        Ok((start * 4, count))
    }
    // Points by indices: each is an instance, and instances are read in order. So their vertices are
    // gathered in the order the indices name them; one that is not there (None) is no point.
    fn indexed_points<'v>(&mut self, n: usize, step: u32,
        vertex: impl Fn(usize) -> Option<&'v [u32]>) -> Checked<()> {
        const AT_ONCE: usize = 1024;
        let words = step as usize / 4;
        for from in (0..n).step_by(AT_ONCE) {
            let to = n.min(from + AT_ONCE);
            let room = (to - from) * words;
            self.make_room(1, Self::UNIFORM_ROOM + self.stages.high_read() * 4 + room);
            let start = self.reserve(room, 1)?;
            let mut count = 0;
            for one in (from..to).filter_map(&vertex) {
                self.tail[start - self.base + count * words..][..one.len()].copy_from_slice(one);
                count += 1;
            }
            self.cursor = start + count * words;
            if count != 0 {
                self.queue(4, step, start * 4, 0, 0, count, 0, 0, 0, 0)?;
            }
        }
        Ok(())
    }
    fn as_listed(&self) -> bool {
        let render = &self.numeric.render;
        render[SHADEMODE as usize] == 1 || matches!(render[FILLMODE as usize], 1 | 2)
    }
    fn fetch(&mut self, owner: usize, slot: usize, lo: usize, hi: usize) -> Checked<()> {
        self.buffers.note(slot, lo, hi);
        // The validation pass populated and flushed the buffer mirrors.
        if !self.emitting && unsafe { READ_BUFFER } {
            self.buffers.read(&mut self.reads, owner, slot, lo, hi)?;
        }
        Ok(())
    }
    // A recorder has already answered the program. A draw this device cannot
    // make - no buffer bound, a range past the end, a stride short of the
    // vertex - is left out alone and counted: the run's other calls are made.
    // Every such check comes before the draw takes room.
    fn drawn(&mut self, draw: impl FnOnce(&mut Self) -> Checked<()>) -> Checked<()> {
        let room = (self.len, self.cursor);
        let result = draw(self);
        if result.is_err() {
            self.take_brought()?;
        }
        if self.played && result == Err(INVALID) && room == (self.len, self.cursor) {
            self.undrawn += 1;
            return Ok(());
        }
        result
    }
    // The bytes that came with a draw not made, of each buffer set.
    fn take_brought(&mut self) -> Checked<()> {
        if self.emitting || !unsafe { READ_BUFFER } {
            return Ok(());
        }
        let s = self.state;
        for owner in s.streams.iter().map(|stream| stream.0).chain([s.vb, s.ib]) {
            if owner != 0 {
                let slot = self.physical(owner)?;
                self.buffers.take(&mut self.reads, owner, slot)?;
            }
        }
        Ok(())
    }
    // A stream past the first that a draw reads: bound for it from the buffer set there, its bytes
    // fetched for the vertices `min` to `max`. How many vertices it has: `clamped`, a draw that names
    // more goes on with those.
    fn further(&mut self, stream: usize, width: u32, (min, max): (usize, usize), bias: u32,
        instances: u32, clamped: bool) -> Checked<usize> {
        let s = self.state;
        let (owner, start, stride) = s.streams[stream - 1];
        let slot = self.physical(owner)?;
        let buffer = self.buffers.bound(slot)?;
        let per_instance = s.frequency[stream] == 0x80000001;
        if !per_instance && s.frequency[stream] & 0x80000000 != 0 {
            return Err(UNSUPPORTED);
        }
        if stride < width || stride > 2048 || stride % 4 != 0 || start % 4 != 0 {
            return Err(INVALID);
        }
        let start = if per_instance {
            start
        } else {
            // bias was bounded by this stream's start / stride.
            start - bias * stride
        };
        let (first, last) = if per_instance {
            (0, instances as usize - 1)
        } else {
            (min, max)
        };
        let mut end = (last as u64) * stride as u64 + start as u64 + width as u64;
        if end > buffer.length as u64 {
            let from = start as u64 + first as u64 * stride as u64;
            if !clamped || per_instance || from + width as u64 > buffer.length as u64 {
                return Err(INVALID);
            }
            end = buffer.length as u64;
        }
        let fed = if per_instance {
            usize::MAX
        } else {
            1 + (buffer.length - start as usize - width as usize) / stride as usize
        };
        self.fetch(
            owner,
            slot,
            start as usize + first * stride as usize,
            end as usize,
        )?;
        self.state.bindings.streams[stream - 1] =
            [slot as u32, start, stride | ((per_instance as u32) << 16)];
        Ok(fed)
    }
    fn streamed(&mut self, a: &[u32]) -> Checked<()> {
        let s = self.state;
        let programmable =
            self.stages.active_vertex() != 0 || (self.stages.ps.id != 0 && s.custom_transformed());
        let width = s.layout(programmable)?;
        let indexed = a.len() == 6;
        let n = a[a.len() - 1] as usize;
        let (mut topology, vertices) = shape(a[0], n)?;
        let mut list = listed(a[0], &self.numeric.render);
        // Split the binding into a byte remainder and a whole-vertex bias. The
        // latter can cancel a negative signed BaseVertexIndex on an indexed draw.
        let widths = if s.bindings.declaration != 0 {
            declarations::widths(s.bindings.declaration, programmable)?
        } else {
            [0; 16]
        };
        let multi = widths[1..].iter().any(|&w| w != 0);
        let (vertex_slot, stride, bias, offset, available) =
            if width == 0 && s.bindings.declaration != 0 {
                // A declaration can start at any stream. Stream zero still selects
                // the instance count but contributes no vertices or range limit.
                (0, 0, 0, 0, usize::MAX)
            } else {
                // A typed declaration may span two consecutive records. The
                // adapter binds the second part from the same buffer one stride
                // ahead. Keep the full width for bounds and upload ranges.
                let split = s.stride < width
                    && s.stride != 0
                    && s.stride <= 2048
                    && width <= 2 * s.stride
                    && s.bindings.declaration != 0
                    && !s.custom_transformed()
                    && stages::typed_vertex(self.stages.active_vertex())
                    && declarations::fits_records(s.bindings.declaration, s.stride)?;
                if s.stride == 0
                    || (s.stride < width && !split)
                    || s.stride > 2048
                    || s.stride % 4 != 0
                    || s.offset % 4 != 0
                {
                    return Err(INVALID);
                }
                let slot = self.physical(s.vb)?;
                let vb = self.buffers.bound(slot)?;
                // A negative BaseVertexIndex may refer back into each bound
                // stream's prefix. Fold only the common whole vertices into
                // the base, leaving instance data and the stored bindings alone.
                let mut bias = if multi { 0 } else { s.offset / s.stride };
                if multi && indexed && (a[1] as i32) < 0 {
                    bias = (s.offset / s.stride).min((a[1] as i32).unsigned_abs());
                    for (stream, &width) in widths.iter().enumerate().skip(1) {
                        let (owner, start, stride) = s.streams[stream - 1];
                        if width != 0 && owner != 0 && s.frequency[stream] & 0x80000000 == 0 {
                            bias = bias.min(start.checked_div(stride).ok_or(INVALID)?);
                        }
                    }
                }
                let offset = (s.offset - bias * s.stride) as usize;
                if offset > vb.length || width as usize > vb.length - offset {
                    return Err(INVALID);
                }
                let available = 1 + (vb.length - offset - width as usize) / s.stride as usize;
                (slot, s.stride, bias, offset, available)
            };
        let (min, max);
        // The vertices an indexed draw names, from the least to the greatest.
        let mut names = (0, 0);
        let (mut ib, mut format, mut first, mut base, widen) = if indexed {
            let index_slot = self.physical(s.ib)?;
            let buf = self.buffers.bound(index_slot)?;
            let start = a[4] as usize;
            let end = start.checked_add(vertices).ok_or(INVALID)?;
            if end > buf.length / (2 * buf.format as usize) {
                return Err(INVALID);
            }
            let unit = 2 * buf.format as usize;
            self.fetch(s.ib, index_slot, start * unit, end * unit)?;
            let base = (a[1] as i32).checked_add(bias as i32).ok_or(INVALID)?;
            // MinVertexIndex and NumVertices are read-range hints in Bottlify.
            // Check what is actually referenced before issuing the draw.
            let (lo, hi) = unsafe { buf.bounds(start, end) };
            let first_vertex = lo as i64 + base as i64;
            let last_vertex = hi as i64 + base as i64;
            names = (first_vertex, last_vertex);
            // Of a draw that names a vertex past the end the other primitives are drawn (below).
            if last_vertex < 0 || first_vertex >= available as i64 {
                return Err(INVALID);
            }
            // D3D9 treats 0xffff as a vertex. In a WebGPU uint16 strip it
            // restarts the primitive, so widen just the affected draw.
            let widen = topology & 1 != 0 && buf.format == 1 && hi == u16::MAX as u32;
            min = first_vertex.max(0) as usize;
            max = last_vertex.min(available as i64 - 1) as usize;
            (index_slot, buf.format, a[4], base, widen)
        } else {
            let start = a[1].checked_add(bias).ok_or(INVALID)?;
            if start as usize > available || vertices > available - start as usize {
                return Err(INVALID);
            }
            min = start as usize;
            max = min + vertices - 1;
            (0, 0, start, 0, false)
        };
        if vertex_slot != 0 {
            self.fetch(
                s.vb,
                vertex_slot,
                offset + min * stride as usize,
                offset + max * stride as usize + width as usize,
            )?;
        }
        // Only stream zero supplies the instance count. An INDEXEDDATA
        // flag on other vertex streams does not affect their rate.
        let zero = s.frequency[0];
        let instances = if indexed
            && zero != 1
            && (zero & 0x40000000 != 0 || s.frequency[1..].iter().any(|f| f & 0x80000000 != 0))
        {
            (zero & 0x3fffffff).max(1)
        } else {
            1
        };
        if instances > 0x100000 {
            return Err(INVALID);
        }
        self.state.bindings.instances = instances;
        // How many vertices every stream has.
        let mut fed = available;
        for (stream, &width) in widths.iter().enumerate().skip(1) {
            if width == 0 {
                continue;
            }
            if s.streams[stream - 1].0 == 0 {
                let id = s.bindings.declaration;
                if stages::vertex_needs(self.stages.active_vertex(), id, stream as u32)?
                    && !declarations::declaration(id)?.zero_inputs(Some(stream as u32), false, programmable)
                {
                    return Err(INVALID);
                }
                // A previous draw may still name a live buffer and stride.
                // Select the zero buffer in this draw's snapshot only.
                self.state.bindings.streams[stream - 1] = [0; 3];
                continue;
            }
            fed = fed.min(self.further(stream, width, (min, max), bias, instances, indexed)?);
        }
        // The GPU is given no index past the vertices: Safari loses the draws after it with it.
        let past = names.0 < 0 || names.1 >= fed as i64;
        if past && list.is_none() && topology != 4 {
            list = Some(if a[0] < 4 { (0, 2) } else { (2, 3) });
        }
        if let Some((as_list, _)) = list {
            topology = as_list;
        }
        let source = if ib != 0 { Some(self.buffers.bound(ib)?) } else { None };
        let vertex = move |i: usize| {
            let Some(buf) = source else { return Some(i as u32 + first) };
            let at = buf.index(first as usize + i) as i64 + base as i64;
            (0..fed as i64).contains(&at).then_some(at as u32)
        };
        if indexed && topology == 4 {
            // Only of one stream, each vertex in one record of it.
            if multi || vertex_slot == 0 || stride < width {
                return Err(UNSUPPORTED);
            }
            let vb = self.buffers.bound(vertex_slot)?;
            return self.indexed_points(vertices, stride, |i| {
                let at = offset + vertex(i)? as usize * stride as usize;
                Some(vb.words(at, (stride as usize).min(vb.length - at) / 4))
            });
        }
        if past {
            let (_, each) = list.ok_or(INVALID)?;
            let as_listed = self.as_listed();
            if each * n > WORDS / 2 || !(0..n).any(|i| corners(a[0], as_listed, i, vertex).is_some()) {
                return Err(INVALID);
            }
        }
        let rewrite = base < 0 || widen;
        let indices = if let Some((_, each)) = list { n * each } else if rewrite { vertices } else { 0 };
        self.make_room(1, Self::UNIFORM_ROOM + self.stages.high_read() * 4 + indices);
        let mut count = vertices;
        let mut index = 0;
        if let Some((_, each)) = list {
            (index, count) = self.list(a[0], each, n, vertex)?;
            base = 0;
            first = 0;
            ib = 0;
            format = 2;
        } else if rewrite {
            // A negative baseVertex can drop a valid draw on Safari. Fold
            // only that bias into the copy and leave positive bases intact.
            let subtract = base.min(0).unsigned_abs();
            let buf = self.buffers.bound(ib)?;
            let start = self.reserve(count, 1)?;
            for i in 0..count {
                self.tail[start - self.base + i] =
                    buf.index(first as usize + i).wrapping_sub(subtract);
            }
            index = start * 4;
            first = 0;
            ib = 0;
            format = 2;
            base = base.max(0);
        }
        self.queue(
            topology,
            stride,
            offset,
            index,
            format,
            count,
            vertex_slot,
            ib,
            first,
            base,
        )
    }
    fn queue(
        &mut self,
        topology: u32,
        step: u32,
        vertex: usize,
        index: usize,
        format: u32,
        count: usize,
        vb: usize,
        ib: usize,
        first: u32,
        base: i32,
    ) -> Checked<()> {
        let s = self.state;
        let scissor = s.clip_bounds(s.size);
        let key = if topology == 4 {
            if format != 0
                || (self.stages.active_vertex() != 0
                    && s.bindings.declaration == 0
                    && !stages::typed_vertex(self.stages.active_vertex()))
            {
                return Err(UNSUPPORTED);
            }
            // A point expands to two triangles. Each instance consumes one vertex.
            let mode = if s.point_sprite { 2 } else { 1 };
            (s.key(2, 0) & !(3 << 5)) | (mode << 26)
        } else {
            s.key(topology, if topology & 1 != 0 { format } else { 0 })
        };
        // Bits 26..27 encode point expansion. Bit 28 specializes the color
        // varyings on both sides of the pipeline, independently of textures.
        let flat = self.numeric.render[SHADEMODE as usize] == 1;
        // Bit 29 links user clip distances. Equations and active planes are
        // dynamic uniforms, so switching nonempty masks reuses the pipeline.
        let key = key | ((flat as u32) << 28) | (((self.clip_mask() != 0) as u32) << 29);
        let vs = self.stages.active_vertex();
        let ps = self.stages.ps.id;
        let layout = if vs == 0 { 0 } else { self.stages.vertex_layout };
        if layout != 0 && layout != s.bindings.fvf {
            return Err(UNSUPPORTED);
        }
        let constant = if vs != 0 && ps == 0 && s.bindings.textures[0] == 0 {
            let t = &self.numeric.stages[0];
            // The highlight is added after the stages, those that only pass the colour on too.
            (self.numeric.render[SPECULARENABLE as usize] != 0
                || self.constant_stage(stage_op(t, 1, 26, false), stage_op(t, 4, 27, false)))
                && self.numeric.stages.iter().enumerate()
                    .take_while(|(_, stage)| stage[1] != 1)
                    .all(|(i, _)| s.bindings.textures[i] == 0)
        } else {
            false
        };
        // Bit 31 selects the post-VS fixed cascade with no texture reads.
        let key = key | ((constant as u32) << 31);
        let chain = if ps == 0 && (s.bindings.second_stage != 0
            || (s.bindings.samplers[0] >> 17) & 127 == 64) {
            CombinerChain::active(&self.numeric, &s.bindings, vs != 0)?
        } else {
            CombinerChain::SHORT
        };
        // Bit 30 selects the register chain. The wider sampled program
        // uses its own binding layout and entry points, selected by the
        // read count in the snapshot. Keep the two selectors independent.
        let key = key | (((chain.count != 0 && !chain.many()) as u32) << 30);
        // Else the pixels are the program's shader's, or a vertex shader's colour alone.
        let mut shaped = vs == 0 && ps == 0;
        let blend = self.blended()?;
        let (uniform, pixel_uniform) = match (vs, ps) {
            (0, 0) => (self.globals(topology == 4, blend, chain)?, 0),
            (_, 0) if stages::typed_vertex(vs) => {
                let texture = if s.bindings.textures[0] == 0 && s.bindings.second_stage != 0 {
                    s.bindings.textures[1]
                } else {
                    s.bindings.textures[0]
                };
                // Comparison textures use the same fixed-stage uniforms as
                // color textures. INTZ is a raw read, not a shadow sampler.
                if constant || chain.post
                    || texture != 0 && textures::lookup(texture)?.format != textures::INTZ
                {
                    // The fixed fragment reads its ordinary global block and texture
                    // group. Only the vertex register file moves to a third group.
                    shaped = true;
                    (self.globals(false, Blend::None, chain)?, self.vertex_constants()?)
                } else {
                    (self.vertex_constants()?, self.pixel_constants()?)
                }
            }
            (0, _) if s.custom_transformed() => (self.vertex_constants()?, self.pixel_constants()?),
            (0, _) => (self.globals(topology == 4, blend, chain)?, self.pixel_constants()?),
            (_, 0) => return Err(UNSUPPORTED),
            _ => (self.vertex_constants()?, self.pixel_constants()?),
        };
        self.has_draw = true;
        self.push(Op::Draw {
            key,
            stride: step,
            vertex,
            index,
            format,
            count,
            uniform,
            vs,
            ps,
            bindings: chain.bind(Bindings {
                shape: if shaped { self.shape } else { 0 },
                blend: blend.key() | (self.worlds(blend) as u32) << 8, ..s.bindings
            }),
            pixel_uniform,
            vb,
            ib,
            first,
            base,
            // Bound in any case, and read where the draw's own constants say there is any.
            high: self.stages.high_at.unwrap_or(uniform),
            view: s.view,
            scissor,
        })
    }
    fn clear_areas(&mut self, a: &[u32]) -> Checked<()> {
        let &[count, ptr, flags, mut color, z, stencil, ref rects @ ..] = a else {
            return Err(INVALID);
        };
        if !(1..=7).contains(&flags) || count > 64 || rects.len() != count as usize * 4 {
            return Err(INVALID);
        }
        // A non-null empty list is distinct from a request to clear the viewport.
        if count == 0 && ptr != 0 {
            return Ok(());
        }
        let depth = f32::from_bits(z);
        if flags & 2 != 0 && !(0.0..=1.0).contains(&depth) {
            return Err(INVALID);
        }
        let s = &self.state;
        let bindings = s.bindings;
        let [w, h] = bindings.clear_size(s.size, flags)?;
        let bounds = s.clip_bounds([w, h]);
        if flags & 1 != 0 && bindings.colors[1..] == [0; 3] {
            if s.opaque_target() {
                color |= 0xff000000;
            }
            if s.luminance() {
                color = (color & 0xff000000) | ((color >> 16) & 255) * 0x010101;
            }
        }
        if flags & 1 != 0 && self.srgb_write()? {
            let encode = |shift: u32| SRGB_CLEAR[((color >> shift) & 255) as usize] << shift;
            color = (color & 0xff000000) | encode(0) | encode(8) | encode(16);
        }
        let mut uniform = None;
        for i in 0..count.max(1) as usize {
            let [mut left, mut top, mut right, mut bottom] = bounds;
            if count != 0 && ptr != 0 {
                let rect = &rects[i * 4..][..4];
                let coord = |j: usize| (rect[j] as i32).max(0) as u32;
                left = left.max(coord(0));
                top = top.max(coord(1));
                right = right.min(coord(2));
                bottom = bottom.min(coord(3));
            }
            if left >= right || top >= bottom {
                continue;
            }
            if [left, top, right, bottom] == [0, 0, w, h] {
                self.push(Op::Clear(flags, color, depth, stencil, bindings))?;
                break;
            }
            let at = if let Some(at) = uniform {
                at
            } else {
                let at = self.reserve(8, 64)?;
                let pos = at - self.base;
                for (j, shift) in [16, 8, 0, 24].iter().enumerate() {
                    self.tail[pos + j] = (((color >> shift) & 255) as f32 / 255.0).to_bits();
                }
                self.tail[pos + 4] = if flags & 2 != 0 { z } else { 0 };
                uniform = Some(at);
                at
            };
            self.has_draw = true;
            self.push(Op::Partial(
                flags,
                stencil,
                [left, top, right - left, bottom - top],
                at * 4,
                bindings,
            ))?;
            if ptr == 0 {
                break;
            }
        }
        Ok(())
    }
    // Native and legacy records share validation, state, resource reads and GPU emission.
    fn issue(&mut self, slot: u32, a: &[u32], at: usize, calls: i32, external: usize,
        refs: usize, changes: &mut Option<&mut com::Changes>) -> Checked<()> {
        match slot {
            CLEAR => self.make_room(64, 63 + 8),
            STRETCHRECT => self.make_room(1, 63 + 4),
            _ => {}
        }
        let index = refs - self.ids.map_or(0, |ids| ids.len());
        let first = self.ids.and_then(|ids| ids.first()).copied();
        let mut resolve = |raw: u32| -> Checked<u32> {
            if let Some(ids) = self.ids {
                let (&id, tail) = ids.split_first().ok_or(INVALID)?;
                self.ids = Some(tail);
                Ok(id)
            } else {
                Ok(raw)
            }
        };
        let undrawn = self.undrawn;
        let s = &mut self.state;
        match (slot, a) {
            (STRETCHRECT, [source, sr, dest, dr, filter, values @ ..]) if *filter <= 2 => {
                let src = resolve(*source)?;
                let dst = resolve(*dest)?;
                if !(values.len() == 8 || values.is_empty() && *sr == 0 && *dr == 0) {
                    return Err(INVALID);
                }
                let (size, source_format) = targets::color(src, true)?;
                // What a copy goes into need not be a target: Direct3D 8's CopyRects takes what
                // was drawn into any texture of its format.
                let (destination_size, target_format) = targets::color(dst, true)?;
                let from = targets::rect(size, *sr, values.get(..4).unwrap_or_default())?;
                let to =
                    targets::rect(destination_size, *dr, values.get(4..).unwrap_or_default())?;
                // Depth copies require matching D3D formats and complete
                // subresources. A depth surface cannot use a color blit pass.
                if (source_format | target_format) & targets::DEPTH != 0
                    && (source_format != target_format
                        || size != destination_size
                        || from != [0, 0, size[0], size[1]]
                        || to != from)
                {
                    return Err(INVALID);
                }
                // WebGPU copies no subresource into itself: mode 4 has the host take the
                // rectangle out first, and what follows reads that.
                let by_copy = if textures::one_subresource(src, dst) { 4 } else { 0 };
                let copies = from[2..] == to[2..] && source_format == target_format;
                if by_copy != 0 && copies && (from == to || source_format & targets::DEPTH != 0) {
                    // Each texel onto itself.
                } else if copies {
                    // Internal mode 3 is a direct WebGPU copy. It requires
                    // neither a render pass nor an upload of blit constants.
                    self.push(Op::Stretch(src, dst, from, to, 3 | by_copy, 0))?;
                } else {
                    targets::color(dst, false)?;
                    let base = self.reserve(4, 64)?;
                    let start = base - self.base;
                    let (read, size) = if by_copy != 0 {
                        ([0, 0, from[2], from[3]], [from[2], from[3]])
                    } else {
                        (from, size)
                    };
                    for k in 0..2 {
                        let factor = read[k + 2] as f32 / (size[k] as f32 * to[k + 2] as f32);
                        self.tail[start + k] = factor.to_bits();
                        self.tail[start + k + 2] =
                            (read[k] as f32 / size[k] as f32 - to[k] as f32 * factor).to_bits();
                    }
                    self.has_draw = true;
                    self.push(Op::Stretch(src, dst, from, to, *filter | by_copy, base * 4))?;
                }
            }
            (SETTEXTURE, [stage, raw]) => {
                if *stage <= 1 || (*stage < 8 && self.stages.ps.id == 0) {
                    self.uniform = None;
                }
                s.bindings.texture(*stage, resolve(*raw)?)?
            }
            (SETSAMPLERSTATE, [stage, kind, value]) => {
                if !(1..=13).contains(kind) {
                    return Err(INVALID);
                }
                let i = targets::sampler_slot(*stage)?;
                if i <= 1 || (i < 8 && self.stages.ps.id == 0) {
                    self.uniform = None;
                }
                let row = &mut self.numeric.samplers[i];
                row[*kind as usize] = *value;
                if s.bindings.sampler(*stage, *kind, *value, row)? {
                    *(if i < 16 { &mut self.stages.ps.offset } else { &mut self.stages.vs.offset }) =
                        None;
                }
            }
            (SETTEXTURESTAGESTATE, [stage, kind, value]) => {
                let row = self
                    .numeric
                    .stages
                    .get_mut(*stage as usize)
                    .ok_or(INVALID)?;
                if VALID_TSS.get(*kind as usize) == Some(&true) {
                    if self.stages.ps.id == 0 || matches!(*kind, 11 | 24) {
                        self.uniform = None;
                    }
                    if (*stage < 4 && *kind == 24)
                        || ((*stage as usize) < stages::bump_count(self.stages.ps.aux)
                            && matches!(*kind, 7..=10 | 22 | 23))
                    {
                        self.stages.ps.offset = None;
                    }
                    row[*kind as usize] = *value;
                    if *stage <= 1 && *kind == 1 {
                        s.bindings.second_stage = (self.numeric.stages[0][1] != 1
                            && self.numeric.stages[1][1] != 1) as u32;
                    }
                }
            }
            (SETRENDERTARGET, [slot, raw]) if *slot < 4 => {
                let dims = s.bindings.target(*slot, resolve(*raw)?)?;
                if *slot == 0 {
                    let was_luminance = s.luminance();
                    s.target_format = s.bindings.primary_format()?;
                    if self.numeric.render[SRGBWRITEENABLE as usize] != 0
                        || was_luminance != s.luminance()
                    {
                        self.stages.ps.offset = None;
                    }
                    // A NULL RT resets the viewport, but never limits the
                    // depth attachment after a subsequent SetViewport.
                    s.size = if s.target_format == u32::from_le_bytes(*b"NULL")
                        && s.bindings.depth != 0
                    {
                        s.bindings.depth_size()?
                    } else {
                        dims
                    };
                    let [w, h] = dims;
                    s.scissor = [0, 0, s.size[0], s.size[1]];
                    s.view = [0, 0, w, h, 0, 1f32.to_bits()];
                    self.stages.vs.offset = None;
                    self.uniform = None;
                }
            }
            (SETDEPTHSTENCILSURFACE, [raw]) => {
                let id = resolve(*raw)?;
                let dims = s.bindings.target(4, id)?;
                if id != 0 && s.target_format == u32::from_le_bytes(*b"NULL") {
                    let [w, h] = dims;
                    s.size = dims;
                    s.scissor = [0, 0, w, h];
                }
            }
            (SETVERTEXSHADER, [raw]) => {
                let id = resolve(*raw)?;
                let (count, layout, aux, unavailable, sw) = stages::signature(id, false)?;
                if self.stages.vs.id != id {
                    self.stages.suppressed = false;
                }
                self.stages.software_only = sw;
                self.stages.vs.bind(id, count, aux, unavailable);
                self.stages.vertex_layout = layout;
            }
            (SETPIXELSHADER, [raw]) => {
                let id = resolve(*raw)?;
                if (self.stages.ps.id == 0) != (id == 0) {
                    self.uniform = None;
                }
                let (count, _, aux, unavailable, _) = stages::signature(id, true)?;
                self.stages.ps.bind(id, count, aux, unavailable);
            }
            (SETVERTEXSHADERCONSTANTF, args) => {
                self.stages.write_vertex(args)?;
            }
            (SETPIXELSHADERCONSTANTF, args) => {
                self.stages.ps.write(args)?;
            }
            (
                SETVERTEXSHADERCONSTANTI
                | SETPIXELSHADERCONSTANTI
                | SETVERTEXSHADERCONSTANTB
                | SETPIXELSHADERCONSTANTB,
                args,
            ) => {
                let ps = matches!(slot, SETPIXELSHADERCONSTANTI | SETPIXELSHADERCONSTANTB);
                let boolean =
                    matches!(slot, SETVERTEXSHADERCONSTANTB | SETPIXELSHADERCONSTANTB);
                self.extra
                    .get_or_insert_with(stages::begin_extra)
                    .write(ps, boolean, args)?;
                if ps && self.stages.ps.aux != 0 {
                    self.stages.ps.offset = None;
                } else if !ps && self.stages.vs.aux != 0 {
                    self.stages.vs.offset = None;
                }
            }
            (BEGINSCENE, []) if !s.scene => s.scene = true,
            (ENDSCENE, []) if s.scene => s.scene = false,
            (SETFVF, [0]) => {}
            (SETFVF, [value]) => {
                // The JS declaration converter accepts up to 8 coordinate sets.
                if value >> 8 & 15 > 8 {
                    return Err(INVALID);
                }
                s.bindings.declaration = 0;
                self.uniform = None;
                s.fvf_width = declarations::from_fvf(*value).map_or(0, |(_, n)| n);
                s.bindings.fvf = *value
            }
            (SETVERTEXDECLARATION, [id]) => {
                s.bindings.declaration = resolve(*id)?;
                self.uniform = None;
                s.fvf_width = 0;
                s.bindings.fvf = declarations::resolve(s.bindings.declaration)?;
            }
            (TEXTURE_ADDDIRTYRECT | VOLUMETEXTURE_ADDDIRTYBOX, [raw, _, region @ ..]) => {
                let image = textures::lookup(resolve(*raw)?)?;
                let volume = slot == VOLUMETEXTURE_ADDDIRTYBOX;
                if image.kind != if volume { 4 } else { 2 }
                    || region.len() != if volume { 6 } else { 4 }
                    || region[0] >= region[2]
                    || region[1] >= region[3]
                    || region[2] > image.w
                    || region[3] > image.h
                    || volume && (region[4] >= region[5] || region[5] > image.d)
                {
                    return Err(INVALID);
                }
                if !volume && image.pool == 1 && self.ids.is_some() && regions::tracked() {
                    // Commit prior draws before exposing a new texture region.
                    // Like an arena split, only publish after validating the
                    // entire packet, even when the dirty record comes first.
                    self.make_room(MAX_OPS, 0);
                    self.split = true;
                    if self.emitting {
                        unsafe { regions::publish(image.id, image.levels, region) }
                    }
                }
            }
            (TEXTURE_ADDDIRTYRECT | VOLUMETEXTURE_ADDDIRTYBOX, _) => return Err(INVALID),
            (BUFFER_RENAME, [id, address]) if *address != 0 => {
                let owner = self.buffers.lookup(resolve(*id)?)?;
                self.buffers.bound(self.physical(owner)?)?;
                let target = self.buffers.storage(owner, *address as f64)?;
                self.buffers.bound(target)?;
                *self.renames.get_mut(self.renamed).ok_or(FULL)? = (owner, target);
                self.renamed += 1;
                self.buffers.moving(owner, target);
            }
            (SETRENDERSTATE, [rs, v]) => {
                if VALID_RS.get(*rs as usize) != Some(&true) {
                    return Err(INVALID);
                }
                unread(*rs, *v);
                self.numeric.render[*rs as usize] = *v;
                s.set(*rs, *v);
                if matches!(
                    *rs,
                    ALPHAFUNC | ALPHAREF | ALPHATESTENABLE | SRGBWRITEENABLE
                        | FOGENABLE | FOGSTART | FOGEND | FOGDENSITY | FOGCOLOR | FOGTABLEMODE
                ) {
                    self.stages.ps.offset = None;
                    self.uniform = None;
                }
                if matches!(*rs, POINTSIZE | POINTSIZE_MIN | POINTSIZE_MAX | 156..=160
                    | CLIPPING | CLIPPLANEENABLE)
                {
                    self.uniform = None;
                    self.stages.vs.offset = None;
                }
                if matches!(
                    *rs,
                    ZENABLE
                        | 60 // D3DRS_TEXTUREFACTOR
                        | FOGENABLE
                        | FOGCOLOR
                        | FOGTABLEMODE
                        | FOGSTART
                        | FOGEND
                        | FOGDENSITY
                        | RANGEFOGENABLE
                        | FOGVERTEXMODE
                        | LIGHTING
                        | AMBIENT
                        | COLORVERTEX
                        | DIFFUSEMATERIALSOURCE
                        | AMBIENTMATERIALSOURCE
                        | EMISSIVEMATERIALSOURCE
                        | LOCALVIEWER
                        | SPECULARENABLE
                        | SPECULARMATERIALSOURCE
                        | NORMALIZENORMALS
                ) {
                    self.uniform = None;
                }
            }
            (SETSCISSORRECT, [_, l, t, r, b]) => s.scissor = [*l, *t, *r, *b],
            (SETVIEWPORT, [_, x, y, dx, dy, n, f]) => {
                let (near, far) = (f32::from_bits(*n), f32::from_bits(*f));
                // The viewport can extend past the target. Preserve its mapping and
                // let the target bounds clip rasterization. Clear intersects it below.
                if *dx == 0
                    || *dy == 0
                    || x.checked_add(*dx).is_none()
                    || y.checked_add(*dy).is_none()
                    || !near.is_finite()
                    || !far.is_finite()
                {
                    return Err(INVALID);
                }
                if s.view[..4] != [*x, *y, *dx, *dy] {
                    self.stages.vs.offset = None;
                }
                s.view = [*x, *y, *dx, *dy, *n, *f];
                self.uniform = None;
            }
            (SETMATERIAL, [_, m @ ..]) if m.len() == 17 => {
                self.uniform = None;
                self.fixed.begin().material(m)
            }
            (SETCLIPPLANE, [id, _, p @ ..]) if p.len() == 4 => {
                self.uniform = None;
                self.stages.vs.offset = None;
                self.fixed.begin().plane(*id, p);
            }
            (SETLIGHT, [id, _, words @ ..]) if words.len() == 26 => {
                self.uniform = None;
                self.fixed.begin().light(*id)?[..26].copy_from_slice(words);
            }
            (LIGHTENABLE, [id, enabled]) => {
                self.uniform = None;
                self.fixed.begin().light(*id)?[26] = if *enabled != 0 { 128 } else { 0 };
            }
            // The shared ring only emits the hardware selector on hardware devices.
            (SETSOFTWAREVERTEXPROCESSING, [value]) if *value <= 1 => {
                self.stages.switch(*value != 0)?;
            }
            (SETTRANSFORM | MULTIPLYTRANSFORM, [kind, _, m @ ..]) if m.len() == 16 => {
                let m = self.fixed.begin().matrix(*kind, m, slot == MULTIPLYTRANSFORM)?;
                if (16..24).contains(kind) || (257..512).contains(kind) {
                    self.uniform = None;
                }
                if *kind == 3 && s.bindings.fog != 0 {
                    self.stages.ps.offset = None;
                }
                let which = match *kind {
                    256 => 0,
                    2 => 1,
                    3 => 2,
                    _ => 3,
                };
                if let Some(transform) = s.transforms.get_mut(which) {
                    for (dst, word) in transform.iter_mut().zip(m) {
                        *dst = f32::from_bits(*word);
                    }
                    self.uniform = None;
                }
            }
            (CLEAR, args) => self.clear_areas(args)?,
            (SETSTREAMSOURCE, [0, id, offset, stride]) => {
                s.vb = self.buffers.bind(resolve(*id)?, false)?;
                if s.vb != 0 {
                    s.offset = *offset;
                    s.stride = *stride;
                }
            }
            (SETSTREAMSOURCE, [index, id, offset, stride]) if (1..16).contains(index) => {
                let stream = &mut s.streams[*index as usize - 1];
                stream.0 = self.buffers.bind(resolve(*id)?, false)?;
                if stream.0 != 0 {
                    stream.1 = *offset;
                    stream.2 = *stride;
                }
            }
            (SETSTREAMSOURCEFREQ, [index, freq])
                if *index < 16
                    && *freq != 0
                    && *freq < 0xc000_0000
                    && !(*index == 0 && *freq >= 0x8000_0000) =>
            {
                s.frequency[*index as usize] = *freq;
            }
            (SETINDICES, [id]) => s.ib = self.buffers.bind(resolve(*id)?, true)?,
            // A recorder has already returned to its guest. Account for
            // the dropped draw, keep packet validation transactional and
            // allow later commands to bind a working program.
            (DRAWPRIMITIVE | DRAWINDEXEDPRIMITIVE | DRAWPRIMITIVEUP | DRAWINDEXEDPRIMITIVEUP, _)
                if self.stages.vs.unavailable || self.stages.ps.unavailable
                    || (self.stages.needs_software() && !s.custom_transformed()
                        && s.bindings.fvf & 0x400e != 4) =>
            {
                let mixed = self.stages.needs_software() && !self.stages.ps.unavailable;
                if !mixed && !self.played {
                    return Err(SHADER_UNAVAILABLE);
                }
                match (slot, a) {
                    (DRAWPRIMITIVE, [pt, _, n])
                    | (DRAWINDEXEDPRIMITIVE, [pt, _, _, _, _, n]) => {
                        shape(*pt, *n as usize)?;
                    }
                    (DRAWPRIMITIVEUP | DRAWINDEXEDPRIMITIVEUP, _) => {
                        self.geometry(a, at + 2, slot == DRAWINDEXEDPRIMITIVEUP, external, true)?;
                    }
                    _ => return Err(INVALID),
                }
                if mixed {
                    self.stages.suppressed = true;
                    self.mixed_refusal = true;
                } else {
                    if self.refused[0] == 0 {
                        self.refused = [0, calls as u32, slot, (at * 4) as u32,
                            self.stages.vs.id, self.stages.ps.id];
                    }
                    self.refused[0] += 1;
                }
            }
            (DRAWPRIMITIVE, [_, _, _]) | (DRAWINDEXEDPRIMITIVE, [_, _, _, _, _, _]) => {
                self.drawn(|batch| batch.streamed(a))?;
            }
            (DRAWPRIMITIVEUP | DRAWINDEXEDPRIMITIVEUP, _) => {
                self.drawn(|batch| {
                    batch.geometry(a, at + 2, slot == DRAWINDEXEDPRIMITIVEUP, external, false)
                })?;
            }
            (
                BEGINSCENE | ENDSCENE | SETSCISSORRECT | SETVIEWPORT | SETRENDERSTATE
                | SETSTREAMSOURCEFREQ,
                _,
            ) => return Err(INVALID),
            _ => return Err(UNSUPPORTED),
        }
        // A draw left out unbinds nothing, as its state here stands.
        if let Some(com) = changes.as_mut().filter(|_| undrawn == self.undrawn) {
            com.record(slot, a, index as u32, first)?;
        }
        Ok(())
    }
    fn parse(&mut self, words: &[u32], part: Part, external: usize, api: u32) -> Checked<i32> {
        unsafe { CARRIED_OUT = None };
        let words = &words[..part.to];
        let mut at = part.from;
        let mut calls = part.calls;
        let refs = part.objects + self.ids.map_or(0, |ids| ids.len());
        let mut changes = unsafe { com::begin(part.changes) };
        while at < words.len() {
            let slot = words[at];
            unsafe {
                LAST = [calls as u32, slot, at as u32 * 4];
            }
            let bytes = *words.get(at + 1).ok_or(INVALID)? as usize;
            if bytes < 8 || bytes % 4 != 0 || bytes / 4 > words.len() - at {
                return Err(INVALID);
            }
            let next = at + bytes / 4;
            unsafe { CARRIED_OUT = Some((at, refs - self.ids.map_or(0, |ids| ids.len()))) };
            let a = &words[at + 2..next];
            if api == 7 || api == 8 {
                self.legacy(api, slot, a, at, calls, refs, &mut changes)?;
            } else {
                self.issue(slot, a, at, calls, external, refs, &mut changes)?;
            }
            unsafe { CARRIED_OUT = None };
            calls += 1;
            at = next;
        }
        if self.ids.is_some_and(|ids| !ids.is_empty()) {
            return Err(INVALID);
        }
        if let Some(com) = changes {
            com.finish()?;
        }
        Ok(calls)
    }
}

// Deferred guest reads can run during validation, GPU operations wait until it completes.
static mut READ_BUFFER: bool = false;
#[no_mangle]
pub unsafe extern "C" fn lazy_buffers(enabled: u32) {
    READ_BUFFER = enabled != 0;
}
#[no_mangle]
pub unsafe extern "C" fn reset_state(width: u32, height: u32, extended: u32) -> i32 {
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return INVALID;
    }
    // Reset on an Ex device replaces only the implicit surfaces, viewport
    // rectangle and scissor. The scene, depth range and pipeline state survive.
    if extended != 0 {
        let s = &mut *addr_of_mut!(DEVICE);
        s.size = [width, height];
        s.target_format = 0;
        s.bindings.colors = [0; 4];
        s.bindings.depth = 0;
        s.view[..4].copy_from_slice(&[0, 0, width, height]);
        s.scissor = [0, 0, width, height];
        targets::reset(width, height);
        return 0;
    }
    let buffers = &mut *addr_of_mut!(BUFFERS);
    let next = State::new(width, height);
    let prev = DEVICE;
    buffers.unbound(prev.vb, &next);
    buffers.unbound(prev.ib, &next);
    for stream in prev.streams {
        buffers.unbound(stream.0, &next);
    }
    fixed::reset();
    DEVICE = next;
    NUMERIC = DEFAULT_NUMERIC;
    stages::reset_state();
    stages::clear_extra();
    targets::reset(width, height);
    0
}
static mut LAST: [u32; 3] = [0; 3];
// The command being carried out, by its first word and the objects named before it: none where the
// fault is the packet's own.
static mut CARRIED_OUT: Option<(usize, usize)> = None;
/// A stretch of a packet carried out at once: its words, and how many objects, calls and changes of
/// the COM objects' come before it.
#[derive(Clone, Copy)]
struct Part {
    from: usize,
    to: usize,
    objects: usize,
    calls: i32,
    changes: usize,
}
static mut LEAVES_OUT: bool = false;
/// Has a queued command that is refused left out, told by `refused`, and the rest carried out.
#[no_mangle]
pub unsafe extern "C" fn leave_out_refused() {
    LEAVES_OUT = true;
}
/// How many of a packet's objects a command names, or nothing for a slot of no command.
fn objects_of(api: u32, slot: u32) -> Option<usize> {
    let named = match api {
        7 => OBJECTS7.get(slot as usize),
        8 => OBJECTS8.get(slot as usize),
        _ => AUDIT_SHAPE.get(slot as usize).filter(|s| s.0 != 255).map(|s| &s.1),
    };
    named.filter(|&&n| n != 255).map(|&n| n as usize)
}
/// A single call of the program's, which its refusal is answered to.
#[no_mangle]
pub unsafe extern "C" fn replay_one(api: u32, bytes: usize, count: usize) -> i32 {
    if count > MAX_IDS || bytes > capacity() || bytes % 4 != 0 || DEVICE.size[0] == 0 {
        return INVALID;
    }
    let ids = &(&*addr_of!(IDS))[..count];
    run_parts(bytes / 4, Some(ids), 0, if api == 9 { 0 } else { api }, false)
}
#[no_mangle]
pub extern "C" fn last_command() -> *const u32 {
    addr_of!(LAST).cast()
}
static mut WORD_ARENA: [u32; WORDS] = [0; WORDS];
// Zeros are a valid Op: any other value would lie in the module file 4,096 times, 2.2 MB of it.
static mut COMMANDS: MaybeUninit<[Op; MAX_OPS]> = MaybeUninit::zeroed();
static mut DEVICE: State = State::new(0, 0);
#[no_mangle]
pub extern "C" fn input() -> *mut u32 {
    addr_of_mut!(WORD_ARENA).cast()
}
#[no_mangle]
pub extern "C" fn capacity() -> usize {
    MAX_INPUT * 4
}
#[no_mangle]
pub extern "C" fn reset(width: u32, height: u32) -> i32 {
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return INVALID;
    }
    unsafe {
        (*addr_of_mut!(BUFFERS)).reset();
        declarations::reset();
        stages::reset();
        targets::reset(width, height);
        fixed::reset();
        textures::reset();
        DEVICE = State::new(width, height);
        NUMERIC = DEFAULT_NUMERIC;
    }
    0
}
static mut RENAMES: [(usize, usize); MAX_NAMING] = [(0, 0); MAX_NAMING];
const MAX_IDS: usize = 65536;
static mut IDS: [u32; MAX_IDS] = [0; MAX_IDS];
#[no_mangle]
pub extern "C" fn objects() -> *mut u32 {
    addr_of_mut!(IDS).cast()
}
#[no_mangle]
pub extern "C" fn object_capacity() -> usize {
    MAX_IDS
}
#[no_mangle]
pub unsafe extern "C" fn replay_objects(bytes: usize, count: usize) -> i32 {
    if count > MAX_IDS {
        return INVALID;
    }
    run(bytes, Some(&(&*addr_of!(IDS))[..count]))
}
// At least two words per command in a MAX_INPUT-word arena. The flag
// never overlaps a count, and negative errors still take precedence.
const WITH_REFUSALS: i32 = 1 << 30;
// A direct draw must return INVALIDCALL after committing the mixed-mode
// transition. Queued packets also preserve all their following commands.
const MIXED_REFUSAL: i32 = 1 << 29;
static mut UNDRAWN: u32 = 0;
// Draws of the last run left out (`drawn`).
#[no_mangle]
pub unsafe extern "C" fn undrawn() -> u32 {
    UNDRAWN
}
static mut REFUSED: [u32; 6] = [0; 6];
#[no_mangle]
pub extern "C" fn refused_draws() -> *const u32 {
    addr_of!(REFUSED).cast()
}
#[no_mangle]
pub unsafe extern "C" fn replay_played(bytes: usize, count: usize) -> i32 {
    if count > MAX_IDS || bytes > capacity() || bytes % 4 != 0 || DEVICE.size[0] == 0 {
        return INVALID;
    }
    run_parts(bytes / 4, Some(&(&*addr_of!(IDS))[..count]), 0, 9, LEAVES_OUT)
}
/// Passed a byte length in the instance-owned input area. Returns the command count or
/// a negative error. Host imports must be synchronous and must not re-enter this instance.
#[no_mangle]
pub unsafe extern "C" fn replay(bytes: usize) -> i32 {
    run(bytes, None)
}
unsafe fn run(bytes: usize, ids: Option<&[u32]>) -> i32 {
    if bytes > capacity() || bytes % 4 != 0 || DEVICE.size[0] == 0 {
        return INVALID;
    }
    run_parts(bytes / 4, ids, 0, 0, LEAVES_OUT)
}

/// A single direct UP call. The adapter lends the validated vertex bytes
/// to the draw only. No ordinary command can opt into this shorter record.
#[no_mangle]
pub unsafe extern "C" fn replay_up(bytes: usize, vertex_bytes: usize) -> i32 {
    if bytes < 8 || bytes > capacity() || bytes % 4 != 0 || DEVICE.size[0] == 0
        || vertex_bytes == 0 || vertex_bytes > 256 << 20
        || !matches!(WORD_ARENA[0], DRAWPRIMITIVEUP | DRAWINDEXEDPRIMITIVEUP)
        || WORD_ARENA[1] as usize != bytes
    {
        return INVALID;
    }
    run_parts(bytes / 4, Some(&[]), vertex_bytes, 0, false)
}

// Ordinary packets validate and emit in one pass. Oversized live packets
// reuse the fixed arena by replaying the immutable input once after validation.
// Where `leaves_out`, a command refused is stepped over: what comes before it is carried out as a part
// of its own, and the rest from after it, so each is read twice at most.
unsafe fn run_parts(base: usize, ids: Option<&[u32]>, external: usize, api: u32,
    leaves_out: bool) -> i32 {
    UNDRAWN = 0;
    REFUSED = [0; 6];
    let named = ids.map_or(0, |ids| ids.len());
    let mut part = Part { from: 0, to: base, objects: 0, calls: 0, changes: 0 };
    let mut flags = 0;
    while part.from < base || part.calls == 0 {
        let result = run_part(base, part, ids.map(|all| &all[part.objects..]), false, external, api);
        if result >= 0 {
            return result | flags;
        }
        let Some((at, objects)) = CARRIED_OUT.filter(|_| leaves_out) else {
            return result;
        };
        let [command, slot, _] = LAST;
        let after = match objects_of(api, slot) {
            Some(more) if ids.is_none() => objects + more,
            Some(more) if objects + more <= named => objects + more,
            _ => return result,
        };
        if at > part.from {
            let before = Part { to: at, ..part };
            let ids = ids.map(|all| &all[part.objects..objects]);
            let carried = run_part(base, before, ids, false, external, api);
            if carried < 0 {
                return carried;
            }
            flags |= carried & (WITH_REFUSALS | MIXED_REFUSAL);
            part.changes = com::count();
        }
        refused(slot, result, command);
        part.from = at + WORD_ARENA[at + 1] as usize / 4;
        part.objects = if ids.is_none() { 0 } else { after };
        part.calls = command as i32 + 1;
    }
    com::begin(part.changes);
    if part.objects < named { INVALID } else { part.calls | flags }
}
unsafe fn run_part(base: usize, part: Part, ids: Option<&[u32]>, emitting: bool,
    external: usize, api: u32) -> i32 {
    let (words, tail) = (&mut *addr_of_mut!(WORD_ARENA)).split_at_mut(base);
    let mut batch = Batch {
        fixed: fixed::Edit::default(),
        numeric: NUMERIC,
        stages: stages::begin(),
        extra: None,
        buffers: &mut *addr_of_mut!(BUFFERS),
        reads: buffers::ReadSet::EMPTY,
        ids,
        renames: &mut *addr_of_mut!(RENAMES),
        renamed: 0,
        tail,
        base,
        cursor: base,
        ops: (*addr_of_mut!(COMMANDS)).assume_init_mut(),
        len: 0,
        state: DEVICE,
        uniform: None,
        uniform_points: false,
        uniform_blend: Blend::None,
        shape: 0,
        last: [[(0, 0); KEPT_BLOCKS]; 3],
        has_draw: false,
        upload_from: WORDS,
        sent: [0; 4],
        split: false,
        emitting,
        played: api != 0,
        refused: [0; 6],
        mixed_refusal: false,
        captured: false,
        undrawn: 0,
    };
    batch.buffers.begin_run();
    let parsed = batch.parse(words, part, external, api);
    if batch.captured {
        batch.buffers.settle_blocks(parsed.is_ok() && (!batch.split || emitting));
    }
    batch.buffers.flush(parsed.is_ok());
    let calls = match parsed {
        Ok(n) => n,
        Err(e) => {
            batch.buffers.drawn(false);
            if emitting {
                // Part of it is drawn: it is not carried out twice.
                CARRIED_OUT = None;
            }
            return e;
        }
    };
    if batch.split && !emitting {
        return run_part(base, part, ids, true, external, api);
    }
    batch.emit_part();
    batch.buffers.drawn(true);
    let next = batch.state;
    let renamed = &mut batch.renames[..batch.renamed];
    let buffers = batch.buffers;
    for (owner, slot) in renamed.iter_mut() {
        *slot = buffers.activate(*owner, *slot);
    }
    for &(owner, slot) in &*renamed {
        buffers.left(owner, slot);
    }
    buffers.unbound(DEVICE.vb, &next);
    buffers.unbound(DEVICE.ib, &next);
    let streams = DEVICE.streams;
    for (slot, _, _) in streams {
        buffers.unbound(slot, &next);
    }
    batch.fixed.commit();
    NUMERIC = batch.numeric;
    stages::commit(batch.stages);
    if let Some(extra) = batch.extra {
        stages::commit_extra(extra);
    }
    DEVICE = next;
    UNDRAWN += batch.undrawn;
    let calls = if batch.mixed_refusal { calls | MIXED_REFUSAL } else { calls };
    if batch.refused[0] != 0 {
        let before = REFUSED[0];
        if before == 0 {
            REFUSED = batch.refused;
        } else {
            REFUSED[0] = before + batch.refused[0];
        }
        return calls | WITH_REFUSALS;
    }
    calls
}
