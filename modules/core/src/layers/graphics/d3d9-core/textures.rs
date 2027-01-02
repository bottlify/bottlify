/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// GPU resources remain opaque on the host. A descriptor contains only D3D
// policy and the subset of fields needed to allocate the WebGPU resource.
use crate::{Checked, FULL, INVALID, UNSUPPORTED};
use core::ptr::{addr_of, addr_of_mut};

pub const INTZ: u32 = u32::from_le_bytes(*b"INTZ");
pub fn depth_gpu(format: u32) -> u32 {
    match format {
        75 | INTZ => 3,
        77 => 12,
        80 => 13,
        _ => 0,
    }
}
const N: usize = 32768;
const AUTOGENMIPMAP: u32 = 0x400;
const EMPTY: usize = usize::MAX;
const DXT1: u32 = u32::from_le_bytes(*b"DXT1");
const DXT3: u32 = u32::from_le_bytes(*b"DXT3");
const DXT5: u32 = u32::from_le_bytes(*b"DXT5");
const ATI1: u32 = u32::from_le_bytes(*b"ATI1");
const ATI2: u32 = u32::from_le_bytes(*b"ATI2");
const NULL: u32 = u32::from_le_bytes(*b"NULL");

#[derive(Clone, Copy, Default)]
#[repr(C)]
pub struct Image {
    pub id: u32,
    pub w: u32,
    pub h: u32,
    pub d: u32,
    pub levels: u32,
    pub kind: u32,
    pub usage: u32,
    pub format: u32,
    pub gpu: u32,
    pub block: u32,
    pub unit: u32,
    pub pool: u32,
    pub convert: u32,
    pub parent: u32,
    pub lod: u32,
    pub key: u32,
    // A surface's level and face in its parent.
    pub place: u32,
    /// Its format has no alpha, which is read as one: its GPU texture has one of its own.
    pub solid: u32,
}
pub fn solid(format: u32) -> bool {
    matches!(format, 22..=24 | 30 | 50 | 81)
}
impl Image {
    const ZERO: Self = Self {
        id: 0,
        w: 0,
        h: 0,
        d: 0,
        levels: 0,
        kind: 0,
        usage: 0,
        format: 0,
        gpu: 0,
        block: 0,
        unit: 0,
        pool: 0,
        convert: 0,
        parent: 0,
        lod: 0,
        key: 0,
        place: 0,
        solid: 0,
    };
    fn make(
        id: u32,
        w: u32,
        h: u32,
        d: u32,
        levels: u32,
        kind: u32,
        usage: u32,
        format: u32,
        pool: u32,
        features: u32,
    ) -> Checked<Self> {
        if id == 0
            || w == 0
            || h == 0
            || d == 0
            || w.max(h) > 16384
            || d > 2048
            || !(1..=4).contains(&kind)
            || (kind == 3 && w != h)
            || (kind != 4 && d != 1)
            || pool > 3
        {
            return Err(INVALID);
        }
        let full = 32 - w.max(h).max(d).leading_zeros();
        // Generated levels are private GPU subresources. Neither locks,
        // surface handles nor SetLOD may address them.
        let levels = if usage & AUTOGENMIPMAP != 0 {
            if !matches!(kind, 2 | 3) || pool == 2 || levels > 1 || matches!(format, NULL | INTZ) {
                return Err(INVALID);
            }
            1
        } else if levels == 0 {
            full
        } else {
            levels
        };
        if levels > full || (kind == 1 && levels != 1) {
            return Err(INVALID);
        }
        let bc = features & 1 != 0;
        // Match the JS backend: narrow only on adapters where 32-bit
        // float targets cannot both be filtered and blended.
        let full = features & 2 != 0;
        let (mut gpu, block, unit, mut convert) = match format {
            21 => (1, 1, 4, 0), // A8R8G8B8 has BGRA byte order
            22 => (1, 1, 4, 1),
            23..=26 | 30 | 51 => (1, 1, 2, format),
            35 => (1, 1, 4, format),
            52 => (1, 1, 1, format),
            60 | 61 => (11, 1, 2, format),
            63 => (11, 1, 4, 0),
            28 => (2, 1, 1, 2), // A8
            50 => (2, 1, 1, 3), // L8
            75 | 77 | 80 | INTZ => (depth_gpu(format), 1, if format == 80 { 2 } else { 4 }, 0),
            34 => (4, 1, 4, 34),
            36 => (5, 1, 8, 36),
            81 => (5, 1, 2, 81),
            111 => (14, 1, 2, 0),
            112 => (4, 1, 4, 0),
            113 => (5, 1, 8, 0),
            114 if full => (6, 1, 4, 0),
            115 if full => (15, 1, 8, 0),
            116 if full => (16, 1, 16, 0),
            114 => (14, 1, 4, 114),
            115 => (4, 1, 8, 115),
            116 => (5, 1, 16, 116),
            DXT1 => (7, 4, 8, 0),
            0x32545844 | DXT3 => (8, 4, 16, 0),
            0x34545844 | DXT5 => (9, 4, 16, 0),
            // BC4 hardware returns (r,0,0,1), while ATI1 replicates r
            // into all four channels, including alpha.
            ATI1 => (2, 4, 8, 11),
            // Hardware BC5 interpolation can differ visibly from the
            // integer ATI2 palette. Keep only the two decoded channels.
            ATI2 => (17, 4, 16, 12),
            NULL => (2, 1, 4, 0),
            _ => return Err(UNSUPPORTED),
        };
        if block == 4 && convert == 0 && (!bc || w % 4 != 0 || h % 4 != 0 || kind == 4) {
            convert = gpu;
            gpu = 2;
        }
        if block == 4 && usage & 3 != 0
            // Wine's d3d9ex probes also create a sampled D24S8 texture with
            // Usage=0. Do not silently grant such a texture attachment usage.
            || depth_gpu(format) != 0 && (usage & 1 != 0 || kind > 2)
            || usage & 2 != 0 && depth_gpu(format) == 0
        {
            return Err(UNSUPPORTED);
        }
        Ok(Self {
            id,
            w,
            h,
            d,
            levels,
            kind,
            usage,
            format,
            gpu,
            block,
            unit,
            pool,
            convert,
            parent: 0,
            lod: 0,
            key: 0,
            place: 0,
            solid: solid(format) as u32,
        })
    }
}
static mut IMAGES: [Image; N] = [Image::ZERO; N];
fn locate(id: u32) -> Checked<usize> {
    if id == 0 {
        return Err(INVALID);
    }
    let images = unsafe { &*addr_of!(IMAGES) };
    let mut slot = id as usize % N;
    let mut free = EMPTY;
    for _ in 0..N {
        let item = images[slot];
        if item.id == id {
            return Ok(slot);
        }
        if item.id == 0 {
            if free == EMPTY {
                free = slot;
            }
            if item.kind == 0 {
                break;
            }
        }
        slot = (slot + 1) % N;
    }
    if free == EMPTY {
        Err(FULL)
    } else {
        Ok(free)
    }
}
fn insert(image: Image) -> Checked<usize> {
    let slot = locate(image.id)?;
    let entry = unsafe { &mut (*addr_of_mut!(IMAGES))[slot] };
    if entry.id != 0 {
        return Err(INVALID);
    }
    *entry = image;
    Ok(entry as *const Image as usize)
}
pub fn lookup(id: u32) -> Checked<Image> {
    let i = locate(id)?;
    let img = unsafe { (*addr_of!(IMAGES))[i] };
    if img.id == 0 {
        Err(INVALID)
    } else {
        Ok(img)
    }
}
// D3DOK_NOAUTOGEN formats stay at level zero even if BC is emulated
// with an uncompressed GPU texture. Keep the public image layout stable.
#[no_mangle]
pub extern "C" fn gpu_mip_levels(id: u32) -> i32 {
    let Ok(t) = lookup(id) else {
        return INVALID;
    };
    if t.usage & AUTOGENMIPMAP != 0
        && matches!(t.kind, 2 | 3)
        && t.block == 1
        && t.gpu != 11 // signed bump formats
        && depth_gpu(t.format) == 0
    {
        (32 - t.w.max(t.h).leading_zeros()) as i32
    } else {
        t.levels as i32
    }
}
#[no_mangle]
pub unsafe extern "C" fn set_image_lod(id: u32, level: u32) -> i32 {
    let Ok(i) = locate(id) else {
        return INVALID;
    };
    let img = &mut (*addr_of_mut!(IMAGES))[i];
    if img.id == 0 || img.kind == 1 || level >= img.levels {
        return INVALID;
    }
    img.lod = level;
    0
}

// An RGB key travels with the sampling parameters. The low three bits
// already hold mirror flags. Bit 3 distinguishes a black key from no key.
#[no_mangle]
pub unsafe extern "C" fn set_image_key(id: u32, enabled: u32, raw: u32) -> i32 {
    let Ok(i) = locate(id) else { return INVALID };
    let img = &mut (*addr_of_mut!(IMAGES))[i];
    if img.id != id || img.kind != 2 { return INVALID }
    img.key = 0;
    if enabled != 0 {
        let packed = match img.format {
            21 | 22 => raw,
            23..=26 | 30 => u32::from_le_bytes(packed_texel(img.format, raw as u16)),
            28 => 0xffffff,
            50 | 51 => (raw & 255) * 0x010101,
            52 => (raw & 15) * 0x111111,
            _ => return 0,
        };
        img.key = (packed << 8) | 8;
    }
    0
}

pub unsafe fn reset() {
    (*addr_of_mut!(IMAGES)).fill(Image::ZERO);
}
#[no_mangle]
pub extern "C" fn create_image(
    id: u32,
    w: u32,
    h: u32,
    d: u32,
    levels: u32,
    kind: u32,
    usage: u32,
    format: u32,
    pool: u32,
    features: u32,
) -> i32 {
    match Image::make(id, w, h, d, levels, kind, usage, format, pool, features).and_then(insert) {
        Ok(ptr) => ptr as i32,
        Err(e) => e,
    }
}
#[no_mangle]
pub extern "C" fn surface_level(id: u32, parent: u32, level: u32, face: u32) -> i32 {
    let Ok(texture) = lookup(parent) else {
        return INVALID;
    };
    if id == 0
        || texture.kind < 2
        || texture.kind > 3
        || level >= texture.levels
        || face >= if texture.kind == 3 { 6 } else { 1 }
    {
        return INVALID;
    }
    let view = Image {
        id,
        kind: 1,
        w: (texture.w >> level).max(1),
        h: (texture.h >> level).max(1),
        levels: 1,
        parent,
        place: level | face << 8,
        ..texture
    };
    match insert(view) {
        Ok(ptr) => ptr as i32,
        Err(e) => e,
    }
}
/// Whether two surfaces are one level and face of one texture, or one surface.
pub fn one_subresource(a: u32, b: u32) -> bool {
    a == b
        || matches!((lookup(a), lookup(b)), (Ok(a), Ok(b))
            if a.parent != 0 && a.parent == b.parent && a.place == b.place)
}
#[no_mangle]
pub unsafe extern "C" fn release_image(id: u32) -> i32 {
    let Ok(i) = locate(id) else {
        return INVALID;
    };
    let img = &mut (*addr_of_mut!(IMAGES))[i];
    if img.id == 0 {
        return INVALID;
    }
    // Nonzero kind marks a tombstone in the open-addressed table.
    img.id = 0;
    0
}

// The implicit target has no image entry. Resolve its guest layout from
// the same table as explicit targets, once for each swap-chain format.
#[no_mangle]
pub extern "C" fn implicit_upload_format(format: u32) -> i32 {
    match Image::make(1, 1, 1, 1, 1, 1, 1, format, 0, 0) {
        Ok(t) if t.gpu == 1 => ((t.unit << 16) | t.convert) as i32,
        _ => UNSUPPORTED,
    }
}

// UpdateSurface lends only the bytes of its source rectangle. The last row
// has no trailing pitch. BC copies may include the final partial block, but
// never an interior fraction of a block. All counts below are in guest bytes.
#[no_mangle]
pub extern "C" fn surface_update_span(
    id: u32,
    format: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    pitch: u32,
) -> i32 {
    let image = match lookup(id) {
        Ok(image) => image,
        Err(_) => {
            // The implicit backbuffer has no independent image-table entry.
            let Ok(([w, h], 1)) = crate::targets::color(id, true) else {
                return INVALID;
            };
            let Ok(t) = Image::make(id, w, h, 1, 1, 1, 1, format, 0, 0) else {
                return INVALID;
            };
            if t.gpu != 1 {
                return UNSUPPORTED;
            }
            t
        }
    };
    let block = image.block;
    let fits = |at: u32, length: u32, edge: u32| {
        length != 0
            && at < edge
            && length <= edge - at
            && at % block == 0
            && (length % block == 0 || at + length == edge)
    };
    if image.kind != 1
        || image.pool != 0
        || image.format != format
        || depth_gpu(format) != 0
        || !fits(x, width, image.w)
        || !fits(y, height, image.h)
    {
        return INVALID;
    }
    let row = width.div_ceil(block) * image.unit;
    let rows = height.div_ceil(block);
    let bytes = u64::from(rows - 1) * u64::from(pitch) + u64::from(row);
    if pitch < row || bytes > i32::MAX as u64 {
        return INVALID;
    }
    bytes as i32
}

const CHUNK: usize = 256 * 1024;
static mut SRC: [u8; CHUNK] = [0; CHUNK];
static mut DST: [u8; CHUNK * 8] = [0; CHUNK * 8];
#[no_mangle]
pub extern "C" fn texels() -> *mut u8 {
    addr_of_mut!(SRC).cast()
}
#[no_mangle]
pub extern "C" fn texel_capacity() -> usize {
    CHUNK
}

// GetFrontBufferData writes BGRA8 to guest system memory. A snapshot is
// clipped at the top left. Fill any uncovered pixels with opaque black.
// Work in-place on the existing texel transient, never a full-frame buffer.
#[no_mangle]
pub unsafe extern "C" fn front_pixels(pixels: usize, supplied: usize) -> i32 {
    if pixels == 0 || pixels > CHUNK / 4 || supplied > pixels {
        return INVALID;
    }
    let bytes = &mut (*addr_of_mut!(SRC));
    bytes[4 * supplied..4 * pixels].fill(0);
    for bgra in bytes[..4 * pixels].chunks_exact_mut(4) {
        bgra[3] = 255;
    }
    0
}

// GPU snapshots have compact rows. The guest sees the format's own channel
// order and four-byte row alignment, including padding on the final row.
// Return zero for a native layout so a full BGRA frame never goes via Wasm.
#[no_mangle]
pub extern "C" fn target_pitch(format: u32, cols: usize, rows: usize, bytes: usize) -> i32 {
    if cols == 0 || cols > 16384 || rows == 0 || rows > 16384 || bytes % rows != 0 {
        return INVALID;
    }
    let input = bytes / rows;
    let (src, dst) = match format {
        21 | 22 | 35 | 63 => (4, 4),
        23..=26 | 30 | 51 | 60 | 61 => (4, 2),
        28 | 50 | 52 => (4, 1),
        34 => (4, 4),
        36 => (8, 8),
        81 => (8, 2), // L16 takes just red from RGBA16F.
        111..=113 => {
            let unit = 2 << (format - 111);
            (unit, unit)
        }
        114..=116 => {
            let unit = 4 << (format - 114);
            (if input == cols * unit { unit } else { unit / 2 }, unit)
        }
        _ => return UNSUPPORTED,
    };
    if input != cols * src {
        return INVALID;
    }
    let pitch = (cols * dst + 3) & !3;
    if src == dst && input == pitch && !matches!(format, 34 | 36) {
        return 0;
    }
    pitch as i32
}

// Match system/floats.js fromHalf, including signed zero and canonical NaN.
fn expand_half(word: u16) -> f32 {
    let sign = (word as u32 & 0x8000) << 16;
    let frac = word as u32 & 1023;
    let exponent = (word as u32 >> 10) & 31;
    if exponent == 31 && frac != 0 {
        return f32::NAN;
    }
    let bits = match exponent {
        0 => (frac as f32 * (1.0 / 16777216.0)).to_bits(),
        31 => 0x7f800000,
        _ => ((exponent + 112) << 23) | (frac << 13),
    };
    f32::from_bits(sign | bits)
}

fn pack_target_row(format: u32, src: &[u8], dst: &mut [u8]) {
    match format {
        111 => dst[..src.len()].copy_from_slice(src),
        114..=116 => {
            for (p, out) in src.chunks_exact(2).zip(dst.chunks_exact_mut(4)) {
                let v = expand_half(u16::from_le_bytes([p[0], p[1]]));
                out.copy_from_slice(&v.to_le_bytes());
            }
        }
        34 | 36 | 81 => {
            let step = if format == 81 { 8 } else { 2 };
            for (p, out) in src.chunks_exact(step).zip(dst.chunks_exact_mut(2)) {
                let v = expand_half(u16::from_le_bytes([p[0], p[1]]));
                // Use the reference's double precision for rounding half up.
                let value = if v > 0.0 { (v.min(1.0) as f64 * 65535.0 + 0.5) as u16 } else { 0 };
                out.copy_from_slice(&value.to_le_bytes());
            }
        }
        28 | 50 | 52 => {
            for (p, out) in src.chunks_exact(4).zip(dst) {
                *out = match format {
                    28 => p[3],
                    50 => p[2],
                    _ => (p[3] & 0xf0) | (p[2] >> 4),
                };
            }
        }
        _ => {
            for (p, out) in src.chunks_exact(4).zip(dst.chunks_exact_mut(2)) {
                let c = u32::from_le_bytes(p.try_into().unwrap());
                let bits = match format {
                    23 => ((c >> 8) & 0xf800) | ((c >> 5) & 0x7e0) | ((c >> 3) & 31),
                    24 | 25 => ((c >> 16) & 0x8000) | ((c >> 9) & 0x7c00)
                        | ((c >> 6) & 0x3e0) | ((c >> 3) & 31),
                    26 | 30 => ((c >> 16) & 0xf000) | ((c >> 12) & 0xf00)
                        | ((c >> 8) & 0xf0) | ((c >> 4) & 15),
                    51 => c >> 16,
                    _ => c, // Low two bytes of V8U8/L6V5U5.
                };
                out.copy_from_slice(&(bits as u16).to_le_bytes());
            }
        }
    }
}

// One bounded stripe, using the existing upload scratch in the reverse direction.
#[no_mangle]
pub unsafe extern "C" fn target_pixels(format: u32, cols: usize, rows: usize, bytes: usize) -> i32 {
    let pitch = target_pitch(format, cols, rows, bytes);
    if pitch <= 0 || bytes > CHUNK || rows > (CHUNK * 8) / pitch as usize {
        return INVALID;
    }
    let pitch = pitch as usize;
    let src = &(&*addr_of!(SRC))[..bytes];
    let dst = &mut (&mut *addr_of_mut!(DST))[..pitch * rows];
    let used = match format {
        28 | 50 | 52 => cols,
        34 | 36 | 114..=116 => pitch,
        _ => cols * 2,
    };
    for (input, output) in src.chunks_exact(bytes / rows).zip(dst.chunks_exact_mut(pitch)) {
        pack_target_row(format, input, output);
        output[used..].fill(0);
    }
    addr_of!(DST).cast::<u8>() as i32
}

// Keep the native 5/6-bit endpoints until after interpolation. The JS
// decoder rounds each resulting colour once, including the endpoints.
fn palette(a: u16, b: u16, four: bool) -> [[u8; 4]; 4] {
    let mut colors = [[255; 4]; 4];
    if !four {
        colors[3] = [0; 4];
    }
    for (channel, (shift, max)) in [(11, 31u16), (5, 63), (0, 31)].into_iter().enumerate() {
        let x = (a >> shift) & max;
        let y = (b >> shift) & max;
        let scale = |v: u16, count: u16| {
            let d = count * max;
            ((v * 255 + d / 2) / d) as u8
        };
        colors[0][channel] = scale(x, 1);
        colors[1][channel] = scale(y, 1);
        if four {
            colors[2][channel] = scale(2 * x + y, 3);
            colors[3][channel] = scale(x + 2 * y, 3);
        } else {
            colors[2][channel] = scale(x + y, 2);
        }
    }
    colors
}
fn alpha(block: &[u8], i: usize) -> u8 {
    let bits = u64::from_le_bytes(block[..8].try_into().unwrap());
    let a = (bits & 255) as u32;
    let b = ((bits >> 8) & 255) as u32;
    let n = ((bits >> (16 + 3 * i)) & 7) as u32;
    match n {
        0 => a as u8,
        1 => b as u8,
        _ if a > b => (((8 - n) * a + (n - 1) * b + 3) / 7) as u8,
        6 => 0,
        7 => 255,
        _ => (((6 - n) * a + (n - 1) * b + 2) / 5) as u8,
    }
}
fn decode(block: &[u8], mode: u32, out: &mut [u8], pitch: usize) {
    if mode == 10 || mode == 11 {
        for i in 0..16 {
            let at = (i / 4) * pitch + (i % 4) * 4;
            let first = alpha(block, i);
            let value = if mode == 11 {
                [first; 4]
            } else {
                [alpha(&block[8..], i), first, 255, 255]
            };
            out[at..at + 4].copy_from_slice(&value);
        }
        return;
    }
    let pos = if mode == 7 { 0 } else { 8 };
    let col = &block[pos..];
    let a = u16::from_le_bytes([col[0], col[1]]);
    let b = u16::from_le_bytes([col[2], col[3]]);
    let colors = palette(a, b, mode != 7 || a > b);
    for i in 0..16 {
        let at = (i / 4) * pitch + (i % 4) * 4;
        let dst = &mut out[at..at + 4];
        let n = (col[4 + i / 4] >> (2 * (i % 4))) & 3;
        let mut value = colors[n as usize];
        if mode == 8 {
            value[3] = ((block[i / 2] >> (4 * (i % 2))) & 15) * 17;
        }
        if mode == 9 {
            value[3] = alpha(block, i);
        }
        dst.copy_from_slice(&value);
    }
}
// Match the JS upload table's bit replication. Colour goes to BGRA,
// signed bump channels to RGBA8Snorm, with +1 in each missing channel.
fn packed_texel(mode: u32, word: u16) -> [u8; 4] {
    let five = |bits: u16| {
        let v = (bits & 31) as u8;
        v << 3 | v >> 2
    };
    let four = |bits: u16| (bits as u8 & 15) * 17;
    match mode {
        23 => {
            let g = ((word >> 5) & 63) as u8;
            [five(word), g << 2 | g >> 4, five(word >> 11), 255]
        }
        24 | 25 => [
            five(word),
            five(word >> 5),
            five(word >> 10),
            if mode == 24 || word & 0x8000 != 0 {
                255
            } else {
                0
            },
        ],
        26 | 30 => [
            four(word),
            four(word >> 4),
            four(word >> 8),
            if mode == 30 { 255 } else { four(word >> 12) },
        ],
        _ => {
            let signed = |bits: u16| {
                let v = (bits << 11) as i16 >> 11;
                ((v * 127 + v.signum() * 7) / 15).max(-127) as u8
            };
            [
                signed(word),
                signed(word >> 5),
                (((word >> 10) * 127 + 31) / 63) as u8,
                127,
            ]
        }
    }
}

// IEEE-754 binary32 to binary16, ties to even. Keep signed zero and
// canonicalize NaNs exactly as system/floats.js does.
fn half(bits: u32) -> u16 {
    let sign = (bits >> 16) & 0x8000;
    let exponent = ((bits >> 23) & 255) as i32 - 112;
    if exponent >= 31 {
        return if bits & 0x7fff_ffff > 0x7f80_0000 {
            0x7e00
        } else {
            (sign | 0x7c00) as u16
        };
    }
    if exponent < -10 {
        return sign as u16;
    }
    let shift = (14 - exponent).max(13);
    let full = bits & 0x7fffff | 0x800000;
    let rounded = (full + (1 << (shift - 1)) - 1 + ((full >> shift) & 1)) >> shift;
    let base = ((exponent - 1).max(0) as u32) << 10;
    (sign | (base + rounded)) as u16
}

#[no_mangle]
pub extern "C" fn converted_unit(mode: u32) -> u32 {
    match mode {
        12 | 114 => 2,
        36 | 81 | 116 => 8,
        _ => 4,
    }
}

fn wide(mode: u32, src: &[u8], dst: &mut [u8]) {
    if mode >= 114 {
        for (channel, out) in src.chunks_exact(4).zip(dst.chunks_exact_mut(2)) {
            let bits = u32::from_le_bytes([channel[0], channel[1], channel[2], channel[3]]);
            out.copy_from_slice(&half(bits).to_le_bytes());
        }
    } else {
        for (channel, out) in src.chunks_exact(2).zip(dst.chunks_exact_mut(2)) {
            let value = u16::from_le_bytes([channel[0], channel[1]]) as f32 / 65535.;
            out.copy_from_slice(&half(value.to_bits()).to_le_bytes());
        }
        if mode == 81 {
            // L16 expands to (L,L,L,1).
            dst.copy_within(0..2, 2);
            dst.copy_within(0..2, 4);
            dst[6..8].copy_from_slice(&0x3c00u16.to_le_bytes());
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn convert_texels(mode: u32, cols: usize, rows: usize, pitch: usize) -> i32 {
    let unit = match mode {
        1 => 4,
        2 | 3 | 52 => 1,
        23..=26 | 30 | 51 | 60 | 61 => 2,
        81 => 2,
        34 | 35 | 114 => 4,
        36 | 115 => 8,
        116 => 16,
        7 | 11 => 8,
        8..=10 | 12 => 16,
        _ => return UNSUPPORTED,
    };
    if cols == 0
        || cols > 16384
        || rows == 0
        || rows > CHUNK
        || pitch < cols * unit
        || pitch > CHUNK
        || rows > CHUNK / pitch
    {
        return INVALID;
    }
    let stride = converted_unit(mode) as usize;
    let src = &*addr_of!(SRC);
    let dst = &mut *addr_of_mut!(DST);
    for y in 0..rows {
        for x in 0..cols {
            let offset = y * pitch + x * unit;
            let block = &src[offset..offset + unit];
            let index = y * cols + x;
            if matches!(mode, 34 | 36 | 81 | 114..=116) {
                wide(mode, block, &mut dst[index * stride..(index + 1) * stride]);
            } else if mode == 12 {
                // Keep ATI2's G,R order. The existing shader swizzle
                // supplies R,G,1,1 without storing B or A.
                for i in 0..16 {
                    let at = (4 * y + i / 4) * cols * 8 + x * 8 + (i % 4) * 2;
                    dst[at] = alpha(block, i);
                    dst[at + 1] = alpha(&block[8..], i);
                }
            } else if (7..=11).contains(&mode) {
                decode(block, mode, &mut dst[y * cols * 64 + x * 16..], cols * 16);
            } else {
                let value = match mode {
                    1 => [block[0], block[1], block[2], 255],
                    2 => [0, 0, 0, block[0]],
                    3 => [block[0], block[0], block[0], 255],
                    51 => [block[0], block[0], block[0], block[1]],
                    52 => {
                        let l = (block[0] & 15) * 17;
                        [l, l, l, (block[0] >> 4) * 17]
                    }
                    60 => [block[0], block[1], 127, 127],
                    35 => {
                        let bits = u32::from_le_bytes([block[0], block[1], block[2], block[3]]);
                        [
                            (bits >> 2) as u8,
                            (bits >> 12) as u8,
                            (bits >> 22) as u8,
                            (bits >> 30) as u8 * 85,
                        ]
                    }
                    _ => packed_texel(mode, u16::from_le_bytes([block[0], block[1]])),
                };
                dst[index * 4..index * 4 + 4].copy_from_slice(&value);
            }
        }
    }
    addr_of!(DST).cast::<u8>() as i32
}

// Fill one bounded upload stripe in existing texture-conversion storage.
// The host reuses it for every full stripe and the tail of the rectangle.
#[no_mangle]
pub extern "C" fn fill_unit(gpu: u32) -> i32 {
    match gpu {
        1 | 2 | 4 | 6 | 11 => 4,
        5 | 15 => 8,
        14 => 2,
        16 => 16,
        _ => UNSUPPORTED,
    }
}
#[no_mangle]
pub unsafe extern "C" fn fill_color(gpu: u32, argb: u32, bytes: usize) -> i32 {
    let n = fill_unit(gpu);
    if n < 0 {
        return n;
    }
    let n = n as usize;
    if bytes == 0 || bytes > CHUNK || bytes % n != 0 {
        return INVALID;
    }
    let dst = &mut *addr_of_mut!(DST);
    let [b, g, r, a] = argb.to_le_bytes();
    let rgba = [r, g, b, a];
    match gpu {
        1 => dst[..4].copy_from_slice(&argb.to_le_bytes()),
        2 => dst[..4].copy_from_slice(&rgba),
        11 => dst[..4].copy_from_slice(&rgba.map(|v| ((v as u32 * 127 + 127) / 255) as u8)),
        4 | 5 | 14 => {
            for (p, value) in dst[..n].chunks_exact_mut(2).zip(rgba) {
                p.copy_from_slice(&half((value as f32 / 255.).to_bits()).to_le_bytes());
            }
        }
        _ => {
            for (p, value) in dst[..n].chunks_exact_mut(4).zip(rgba) {
                p.copy_from_slice(&(value as f32 / 255.).to_le_bytes());
            }
        }
    }
    let mut filled = n;
    while filled < bytes {
        let copy = filled.min(bytes - filled);
        dst.copy_within(0..copy, filled);
        filled += copy;
    }
    addr_of!(DST).cast::<u8>() as i32
}
