/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Textures and what is seen of them: what a GPU keeps a format of Direct3D's in, and the image a
//! view of either kind is. One a GPU has as it is, and no other yet (`README.md`).
use crate::frame::Numbers;
use crate::kin::Kin;
use crate::making::Can;
use crate::objects::{Range, Target, View};
use crate::said::{lacks, Said};
use crate::staged::Staged;
use crate::texels::Made;
use crate::table::{self, *};
use crate::wire::Request;
use crate::writes::stored;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

const COPY_SRC: u32 = 1;
const COPY_DST: u32 = 2;
const SAMPLED: u32 = 4;
const STORED: u32 = 8;
const DRAWN: u32 = 16;
/// D3D10_BIND_FLAG.
const BIND_TARGET: u32 = 0x20;
const BIND_DEPTH: u32 = 0x40;
/// D3D11_BIND_UNORDERED_ACCESS.
const BIND_WRITTEN: u32 = 0x80;
/// No flag of Direct3D's: another device may open it.
const BIND_SHARED: u32 = 1 << 31;
/// What sets the serial of a program's texture apart from the numbers the core's own have.
pub const OF_PROGRAM: u32 = 1 << 31;
/// D3D10_RESOURCE_DIMENSION_BUFFER and TEXTURE3D.
const BUFFER: u32 = 1;
const VOLUME: u32 = 4;
/// The blocks of a compressed format are of so many texels a side.
const BLOCK: u32 = 4;

/// What a GPU keeps a texture in.
#[derive(Clone, Copy)]
pub struct Kept {
    pub format: Format,
    /// The one other format a view of it may be: its twin in sRGB, as of a typeless one and of a
    /// back buffer.
    pub twin: Format,
    /// The bytes of a texel, or of a block of `edge` a side: the program's, and as they are `held`.
    pub bytes: u32,
    pub held: u32,
    pub edge: u32,
    pub made: Made,
}
impl Kept {
    fn name(&self) -> &'static str {
        Format::NAMES[self.format as usize]
    }
    pub fn depth(&self) -> bool {
        self.name().starts_with("depth")
    }
}

/// What a texture is, wherever its texels lie.
#[derive(Clone, Copy)]
pub struct Shape {
    pub kept: Kept,
    pub size: Size,
    pub volume: bool,
    pub levels: u32,
    pub samples: u32,
    /// The DXGI format and the D3D10_BIND_FLAGs the program asked for.
    pub asked: u32,
    pub bind: u32,
}
/// What a refusal says of a texture: its formats, and apart its sides, which are many.
impl core::fmt::Display for Shape {
    fn fmt(&self, to: &mut core::fmt::Formatter) -> core::fmt::Result {
        let Self { kept, asked, bind, samples, .. } = self;
        let held = if kept.format == Format::None { "the program's memory" } else { kept.name() };
        write!(to, "DXGI format {asked} kept in {held}, bound as {bind:#x}, samples {samples}")
    }
}
impl Shape {
    /// About how many bytes the GPU has of it.
    pub fn room(&self) -> u64 {
        // Blocks kept as the texels they make are of texels.
        let edge = if matches!(self.kept.made, Made::Blocks { .. }) { 1 } else { self.kept.edge as u64 };
        let [width, height, deep] = self.size.map(u64::from);
        let all = width.div_ceil(edge) * height.div_ceil(edge) * deep * self.samples as u64
            * self.kept.held as u64;
        if self.levels > 1 { all + all / 3 } else { all }
    }
    /// Whether another device may have it too.
    pub fn is_shared(&self) -> bool {
        self.bind & BIND_SHARED != 0
    }
    pub fn sides(&self) -> String {
        let [width, height, depth] = self.size;
        format!("{width}x{height}x{depth}{}, levels {}", if self.volume { " a volume" } else { "" },
            self.levels)
    }
    /// A side of a level: the third is a volume's, or how many layers there are.
    pub fn side(&self, level: u32, at: usize) -> u32 {
        (self.size[at] >> level).max(1)
    }
    pub fn depth(&self, level: u32) -> u32 {
        if self.volume { self.side(level, 2) } else { 1 }
    }
    /// Whether its texels are the program's bytes, which a GPU copies by way of a buffer.
    pub fn carried(&self) -> bool {
        self.samples == 1 && self.kept.made == Made::AsTheyAre && !self.kept.depth()
    }
    pub fn subresources(&self) -> u32 {
        if self.volume { self.levels } else { self.levels * self.size[2] }
    }
    /// A part's sides as the GPU has them: blocks kept as texels end where the level does.
    pub fn own_size(&self, part: &Part) -> Size {
        let Made::Blocks { .. } = self.kept.made else { return part.size };
        let side = |at: usize| part.size[at].min(self.side(part.level, at) - part.corner[at]);
        [side(0), side(1), part.size[2]]
    }
    /// The bytes of a level's row and its rows, one after another as the program has them.
    pub fn rows(&self, level: u32) -> (u32, u32) {
        let Kept { bytes, edge, .. } = self.kept;
        (self.side(level, 0).div_ceil(edge) * bytes, self.side(level, 1).div_ceil(edge))
    }
    /// A buffer's bytes: texels of one.
    fn bytes(size: u32) -> Self {
        Self { kept: Kept { format: Format::None, twin: Format::None, bytes: 1, held: 1,
            edge: 1, made: Made::AsTheyAre },
            size: [size, 1, 1], volume: false, levels: 1, samples: 1, asked: 0, bind: 0 }
    }
}

/// A texture the GPU has.
pub struct Image {
    pub gpu: Number,
    /// A number no other texture had.
    pub serial: u32,
    pub shape: Shape,
    /// Whether it can be drawn into.
    pub drawn: bool,
    /// The last frame whose commands read it or wrote into it.
    pub touched: u32,
    pub kin: Kin,
}
impl core::ops::Deref for Image {
    type Target = Shape;
    fn deref(&self) -> &Shape {
        &self.shape
    }
}

/// The format a typeless one is kept as: that which a view most often names, or the family's depth
/// format where it is bound as one.
fn typed(format: u32, depth: bool) -> u32 {
    match (format, depth) {
        (19 | 21 | 22, true) => 20,
        (39, true) => 40,
        (44 | 46 | 47, true) => 45,
        (53, true) => 55,
        (1 | 5 | 9 | 15 | 23 | 27 | 33 | 48 | 53 | 60 | 70 | 73 | 76 | 79 | 82 | 94 | 97, _) => {
            format + 1
        }
        (39, _) => 41,
        (90, _) => 87,
        (92, _) => 88,
        _ => format,
    }
}

/// What a DXGI format is on a GPU, and the bytes of its texel or of its block.
fn of_gpu(format: u32) -> Option<(Format, u32)> {
    use Format::*;
    Some(match format {
        2 => (Rgba32Float, 16),
        3 => (Rgba32Uint, 16),
        4 => (Rgba32Sint, 16),
        10 => (Rgba16Float, 8),
        11 => (Rgba16Unorm, 8),
        12 => (Rgba16Uint, 8),
        13 => (Rgba16Snorm, 8),
        14 => (Rgba16Sint, 8),
        16 => (Rg32Float, 8),
        17 => (Rg32Uint, 8),
        18 => (Rg32Sint, 8),
        20 => (Depth32Stencil8, 8),
        // The one of them with a bias keeps its bits as they are, without it (decision A83).
        24 | 89 => (Rgb10a2Unorm, 4),
        25 => (Rgb10a2Uint, 4),
        26 => (Rg11b10, 4),
        28 => (Rgba8Unorm, 4),
        29 => (Rgba8UnormSrgb, 4),
        30 => (Rgba8Uint, 4),
        31 => (Rgba8Snorm, 4),
        32 => (Rgba8Sint, 4),
        34 => (Rg16Float, 4),
        35 => (Rg16Unorm, 4),
        36 => (Rg16Uint, 4),
        37 => (Rg16Snorm, 4),
        38 => (Rg16Sint, 4),
        40 => (Depth32, 4),
        41 => (R32Float, 4),
        42 => (R32Uint, 4),
        43 => (R32Sint, 4),
        45 => (Depth24Stencil8, 4),
        49 => (Rg8Unorm, 2),
        50 => (Rg8Uint, 2),
        51 => (Rg8Snorm, 2),
        52 => (Rg8Sint, 2),
        54 => (R16Float, 2),
        55 => (Depth16, 2),
        56 => (R16Unorm, 2),
        57 => (R16Uint, 2),
        58 => (R16Snorm, 2),
        59 => (R16Sint, 2),
        61 => (R8Unorm, 1),
        62 => (R8Uint, 1),
        63 => (R8Snorm, 1),
        64 => (R8Sint, 1),
        67 => (Rgb9e5, 4),
        71 => (Bc1, 8),
        72 => (Bc1Srgb, 8),
        74 => (Bc2, 16),
        75 => (Bc2Srgb, 16),
        77 => (Bc3, 16),
        78 => (Bc3Srgb, 16),
        80 => (Bc4, 8),
        81 => (Bc4Snorm, 8),
        83 => (Bc5, 16),
        84 => (Bc5Snorm, 16),
        87 | 88 => (Bgra8Unorm, 4),
        91 | 93 => (Bgra8UnormSrgb, 4),
        95 => (Bc6Unsigned, 16),
        96 => (Bc6, 16),
        98 => (Bc7, 16),
        99 => (Bc7Srgb, 16),
        _ => return Option::None,
    })
}

/// A format's twin: the same in sRGB, or not in it. None where there is no such.
fn twin(format: Format) -> Format {
    match format {
        Format::Rgba8Unorm => Format::Rgba8UnormSrgb,
        Format::Bgra8Unorm => Format::Bgra8UnormSrgb,
        Format::Bc1 => Format::Bc1Srgb,
        Format::Bc2 => Format::Bc2Srgb,
        Format::Bc3 => Format::Bc3Srgb,
        Format::Bc7 => Format::Bc7Srgb,
        Format::Rgba8UnormSrgb => Format::Rgba8Unorm,
        Format::Bgra8UnormSrgb => Format::Bgra8Unorm,
        Format::Bc1Srgb => Format::Bc1,
        Format::Bc2Srgb => Format::Bc2,
        Format::Bc3Srgb => Format::Bc3,
        Format::Bc7Srgb => Format::Bc7,
        _ => Format::None,
    }
}

/// Whether a format is a GPU's only with texture-formats-tier1, to be at all or to be drawn into.
fn of_tier1(format: Format) -> bool {
    use Format::*;
    matches!(format, R16Unorm | Rg16Unorm | Rgba16Unorm | R16Snorm | Rg16Snorm | Rgba16Snorm)
}
pub fn drawn_into(format: Format, can: &Can) -> bool {
    match format {
        Format::R8Snorm | Format::Rg8Snorm | Format::Rgba8Snorm => can.tier1,
        Format::Rg11b10 => can.draws_rg11b10 || can.tier1,
        _ => can.tier1 || !of_tier1(format),
    }
}

/// What keeps a format a GPU has not, or not so that it is filtered: the format, the bytes of the
/// program's texel and of its own, and how the one is made of the other.
fn wider(format: u32, can: &Can) -> Option<(Format, u32, u32, Made)> {
    const ONE: u32 = 0x3f80_0000;
    let sixteen = |channels: u32, signed| {
        // One sampled unfiltered alone, as its own format is with that feature, is no use to a
        // filtering sampler: halves, which every GPU filters, are.
        let half = !can.filters_floats;
        let format = match (channels, half) {
            (1, false) => Format::R32Float,
            (2, false) => Format::Rg32Float,
            (_, false) => Format::Rgba32Float,
            (1, true) => Format::R16Float,
            (2, true) => Format::Rg16Float,
            (_, true) => Format::Rgba16Float,
        };
        Some((format, channels * 2, channels * if half { 2 } else { 4 },
            Made::Sixteen { signed, half }))
    };
    match format {
        6 => Some((Format::Rgba32Float, 12, 16, Made::Three { one: ONE })),
        7 => Some((Format::Rgba32Uint, 12, 16, Made::Three { one: 1 })),
        8 => Some((Format::Rgba32Sint, 12, 16, Made::Three { one: 1 })),
        11 => sixteen(4, false),
        13 => sixteen(4, true),
        35 => sixteen(2, false),
        37 => sixteen(2, true),
        56 => sixteen(1, false),
        58 => sixteen(1, true),
        65 => Some((Format::Rgba8Unorm, 1, 4, Made::Alpha)),
        88 => Some((Format::Bgra8Unorm, 4, 4, Made::Opaque)),
        93 => Some((Format::Bgra8UnormSrgb, 4, 4, Made::Opaque)),
        _ => None,
    }
}

/// What a GPU samples blocks of a format as that has none of them, and the bytes of a texel.
fn decoded(format: u32) -> (Format, u32) {
    match format {
        72 | 75 | 78 | 99 => (Format::Rgba8UnormSrgb, 4),
        80 => (Format::R8Unorm, 1),
        81 => (Format::R8Snorm, 1),
        83 => (Format::Rg8Unorm, 2),
        84 => (Format::Rg8Snorm, 2),
        95 | 96 => (Format::Rgba16Float, 8),
        _ => (Format::Rgba8Unorm, 4),
    }
}

/// What a texture is kept in, or none where a GPU has nothing like it.
fn kept(asked: u32, bind: u32, volume: bool, can: &Can) -> Option<Kept> {
    let own = typed(asked, bind & BIND_DEPTH != 0);
    if let Some((format, bytes, held, made)) = wider(own, can) {
        return Some(Kept { format, twin: twin(format), bytes, held, edge: 1, made });
    }
    // A depth's family is a depth's whatever binds it: a copy of a depth buffer is read as one.
    let (mut on_gpu, bytes) = of_gpu(own)
        .or_else(|| if volume { None } else { of_gpu(typed(asked, true)) })?;
    if on_gpu == Format::Depth32Stencil8 && !can.depth32_stencil {
        on_gpu = Format::Depth24Stencil8;
    }
    let compressed = Format::NAMES[on_gpu as usize].starts_with("bc");
    // Blocks in a volume are a feature of their own.
    if compressed && !(can.compressed && (!volume || can.compressed_volumes)) {
        let (format, texel) = decoded(own);
        return Some(Kept { format, twin: twin(format), bytes, held: texel, edge: BLOCK,
            // One in sRGB is of the same blocks.
            made: Made::Blocks { format: own - matches!(own, 72 | 75 | 78 | 99) as u32,
                block: bytes, texel } });
    }
    Some(Kept { format: on_gpu, twin: twin(on_gpu), bytes, held: bytes,
        edge: if compressed { BLOCK } else { 1 }, made: Made::AsTheyAre })
}

/// What a description says of a texture: its dimension, sides, depth, levels, layers and format.
fn shape(request: &mut Request, bind: impl FnOnce(&mut Request) -> (u32, u32), can: &Can) -> Shape {
    let [dimension, width, height, depth, levels, layers, format] = request.some();
    let (samples, bind) = bind(request);
    if dimension == BUFFER {
        return Shape::bytes(width);
    }
    let volume = dimension == VOLUME;
    let kept = kept(format, bind, volume, can).unwrap_or_else(|| {
        lacks(&format!("a texture of format {format}, which this GPU has no such texels of, bound \
            as {bind:#x}, dimension {dimension}; {width}x{height}x{depth}, levels {levels}, layers \
            {layers}"));
        Kept { format: Format::Rgba8Unorm, twin: Format::None, bytes: 4, held: 4, edge: 1,
            made: Made::AsTheyAre }
    });
    let most = width.max(height).max(if volume { depth } else { 1 }).max(1);
    let levels = if levels == 0 { most.ilog2() + 1 } else { levels };
    let size = [width, height, if volume { depth } else { layers }].map(|side| side.max(1));
    Shape { kept, size, volume, levels, samples: samples.max(1), asked: format, bind }
}

/// A resource the program maps and nothing draws with: what it is, and where its bytes lie.
pub fn staged(request: &mut Request, can: &Can) -> Staged {
    let mut shape = shape(request, |_| (1, 0), can);
    // Its texels are the program's alone, and bytes: no GPU keeps them.
    shape.kept.format = Format::None;
    Staged { shape, place: request.place(), waits: 0, frame: 0, read: 0 }
}

/// A texture of its description, which goes on with its samples and what it is bound as.
pub fn image(request: &mut Request, serial: u32, given: Option<Number>, can: &Can,
    numbers: &mut Numbers, said: &mut Said) -> Option<Image>
{
    let shape = shape(request, |request| (request.word(), request.word()), can);
    let [width, height, deep] = shape.size;
    let (most, layers) = if shape.volume { (can.volume_side, can.volume_side) }
        else { (can.side, can.layers) };
    if width.max(height) > most || deep > layers {
        // Asked of a GPU, it is refused with the frame it is in and every one after that uses it.
        said.lose(&format!("a {} texture of {width}x{height}x{deep}, past its {most} texels a side \
            and {layers} {} cannot be made", shape.kept.name(),
            if shape.volume { "deep" } else { "layers" }));
        return None;
    }
    let (gpu, drawn) = match given {
        Some(gpu) => (gpu, drawn_by(&shape, can)),
        None => made(&shape, can, numbers, said),
    };
    Some(Image { gpu, serial, shape, drawn, touched: 0, kin: Kin::of(serial) })
}

/// Whether a texture of a shape is made to be drawn into.
fn drawn_by(shape: &Shape, can: &Can) -> bool {
    let Shape { kept, samples, bind, .. } = *shape;
    // One written through a view that a GPU stores none of is cleared as it is drawn into, and one
    // shared another device may draw into.
    let unstored = bind & BIND_WRITTEN != 0 && !stored(kept.format);
    // A depth's texels are drawn into it, whoever gives them.
    (bind & (BIND_TARGET | BIND_DEPTH | BIND_SHARED) != 0 || samples > 1 || unstored || kept.depth())
        && drawn_into(kept.format, can)
}

/// A texture of a shape on the GPU, and whether it can be drawn into.
pub fn made(shape: &Shape, can: &Can, numbers: &mut Numbers, said: &mut Said) -> (Number, bool) {
    let Shape { kept, size, volume, levels, samples, bind, .. } = *shape;
    let bound = bind & (BIND_TARGET | BIND_WRITTEN) != 0;
    if let (true, Made::Sixteen { signed, .. }) = (bound, kept.made) {
        said.diverge(&format!("a {}16{}norm target is kept in {}, which this GPU filters: what is drawn \
            into it is not held to its range nor rounded to sixteen bits until it is read back",
            ["r", "rg", "rgba"][kept.bytes as usize / 4], if signed { "s" } else { "u" },
            kept.name()));
    }
    let drawn = drawn_by(shape, can);
    let gpu = numbers.make(Kind::Texture, &Words::texture(&Texture {
        format: kept.format,
        volume,
        size,
        levels,
        samples,
        usage: COPY_SRC | COPY_DST | SAMPLED | if drawn { DRAWN } else { 0 }
            | if bind & BIND_WRITTEN != 0 && samples == 1 && stored(kept.format) { STORED } else { 0 },
        views: if kept.twin == Format::None { &[] } else { core::slice::from_ref(&kept.twin) },
    }));
    (gpu, drawn)
}

/// A texture of one sample and one level as large as another, in a format of its own.
pub fn stand_in(of: &Image, format: Format, numbers: &mut Numbers) -> Image {
    let size = [of.size[0], of.size[1], 1];
    let twin = twin(format);
    let twin = if twin == of.kept.format { twin } else { Format::None };
    let gpu = numbers.make(Kind::Texture, &Words::texture(&Texture { format, volume: false, size,
        levels: 1, samples: 1, usage: COPY_SRC | COPY_DST | SAMPLED | DRAWN,
        views: if twin == Format::None { &[] } else { core::slice::from_ref(&twin) } }));
    let kept = Kept { format, twin, ..of.kept };
    // No number a program's texture has: the GPU's own, below them all.
    Image { gpu, serial: gpu,
        shape: Shape { kept, size, volume: false, levels: 1, samples: 1, ..of.shape },
        drawn: true, touched: 0, kin: Kin::default() }
}

/// Whether a view of a texture as a format is of the texture as it is kept.
pub fn is_seen(image: &Shape, format: u32, can: &Can) -> bool {
    let Kept { format: own, twin, .. } = image.kept;
    image.kept.depth()
        || kept(format, 0, image.volume, can).is_some_and(|one| one.format == own || one.format == twin)
}
/// A texture's shape kept as another format of its family, or none of texels of that size.
pub fn recast(image: &Shape, format: u32, can: &Can) -> Option<Shape> {
    let other = kept(format, image.bind, image.volume, can)?;
    // Of two in one the linear is its own, as of any that is typeless: levels are made in that.
    let (format, twin) = if Format::NAMES[other.format as usize].ends_with("srgb") {
        (other.twin, other.format)
    } else {
        (other.format, other.twin)
    };
    (other.bytes == image.kept.bytes && other.edge == image.kept.edge)
        .then_some(Shape { kept: Kept { format, twin, ..other }, ..*image })
}

/// What a view's format is of a texture, or the half of a depth it reads.
pub fn seen(image: &Image, format: u32, can: &Can) -> (Format, Aspect) {
    let Kept { format: own, twin, .. } = image.kept;
    if image.kept.depth() {
        return match format {
            21 | 41 | 46 | 56 => (Format::None, Aspect::Depth),
            22 | 47 => (Format::None, Aspect::Stencil),
            _ => (own, Aspect::All),
        };
    }
    match kept(format, 0, image.volume, can) {
        Some(Kept { format, .. }) if format == own || format == twin => (format, Aspect::All),
        _ => {
            lacks(&format!("a view as DXGI format {format} of a texture of {}; {}", image.shape,
                image.sides()));
            (own, Aspect::All)
        }
    }
}

fn sampled(format: Format, aspect: Aspect, can: &Can) -> Sampled {
    let name = Format::NAMES[format as usize];
    if aspect == Aspect::Depth || name.starts_with("depth") {
        Sampled::Depth
    } else if aspect == Aspect::Stencil || name.ends_with("uint") {
        Sampled::Uint
    } else if name.ends_with("sint") {
        Sampled::Sint
    } else if name.ends_with("32float") && !can.filters_floats {
        Sampled::Unfilterable
    } else {
        Sampled::Float
    }
}

/// Whether the levels of a format are made by a filtering sampler.
pub fn filtered(format: Format) -> bool {
    use Format::*;
    matches!(format, Rgba8Unorm | Rgba8UnormSrgb | Bgra8Unorm | Bgra8UnormSrgb | Rgba16Float
        | Rg16Float | R16Float | Rgb10a2Unorm | Rg8Unorm | R8Unorm | Rg11b10 | R8Snorm | Rg8Snorm
        | Rgba8Snorm)
}
/// Whether a format is of whole numbers, of which there is no mean.
pub fn whole(format: Format) -> bool {
    Format::NAMES[format as usize].ends_with("int")
}

/// The levels or the layers from one on: all there are, where that is not said.
fn from_on((first, count): (u32, u32), all: u32) -> (u32, u32) {
    (first, count.min(all.saturating_sub(first)).max(1))
}

/// What a shader reads of a texture, by the format, the shape, the levels and the layers a view
/// names.
pub fn view(number: u32, image: &Image, request: &mut Request, can: &Can, numbers: &mut Numbers)
    -> View
{
    let [format, dimension, level, levels, layer, layers] = request.some();
    let (format, aspect) = seen(image, format, can);
    // D3D10_SRV_DIMENSION. What has one dimension is kept as a row of two.
    let (shape, layers) = match dimension {
        3 | 5 | 7 => (ViewDimension::TwoArray, layers),
        8 => (ViewDimension::Three, 1),
        9 => (ViewDimension::Cube, 6),
        10 => (ViewDimension::CubeArray, layers),
        _ => (ViewDimension::Two, 1),
    };
    let levels = from_on((level, levels), image.levels);
    let layers = if image.volume { (0, 1) } else { from_on((layer, layers), image.size[2]) };
    View {
        image: numbers.make(Kind::View, &Words::view(&table::View { texture: image.gpu, format,
            shape, levels, layers, aspect })),
        from: number,
        sampled: sampled(format, aspect, can),
        shape,
        multisampled: image.samples > 1,
        stencil: aspect == Aspect::Stencil,
        of: Range { texture: image.serial, memory: image.kin.memory, volume: image.volume, levels, layers },
    }
}

/// What is drawn into through a view, or the name of the format a GPU does not draw into.
pub fn target(number: u32, image: &Image, request: &mut Request, can: &Can, numbers: &mut Numbers)
    -> Result<(Target, Vec<Number>), &'static str>
{
    let [asked, level, layer, layers, flags] = request.some();
    let (format, _) = seen(image, asked, can);
    if !drawn_into(format, can) {
        return Err(Format::NAMES[format as usize]);
    }
    let side = |side: u32| (side >> level).max(1);
    let (_, layers) = from_on((layer, layers), if image.volume { side(image.size[2]) }
        else { image.size[2] });
    // A slice of a volume is drawn into through an image of the level whole.
    let mut seen = |layer| numbers.make(Kind::View, &Words::view(&table::View { texture: image.gpu,
        format, shape: if image.volume { ViewDimension::Three } else { ViewDimension::Two },
        levels: (level, 1), layers: (if image.volume { 0 } else { layer }, 1),
        aspect: Aspect::All }));
    let first = seen(layer);
    let rest = if image.volume { Vec::new() } else { (layer + 1..layer + layers).map(seen).collect() };
    Ok((Target {
        image: first,
        from: number,
        format,
        width: side(image.size[0]),
        height: side(image.size[1]),
        samples: image.samples,
        slice: image.volume.then_some(layer),
        // The byte of B8G8R8X8 no one uses stays as it is, and A8 has an alpha alone.
        mask: match asked {
            65 => 8,
            88 | 92 | 93 => 7,
            _ => 15,
        },
        of: Range { texture: image.serial, memory: image.kin.memory, volume: image.volume, levels: (level, 1),
            layers: (layer, layers) },
        read_only: flags & 3,
    }, rest))
}

/// A box of a subresource: its corner, and its sides; of a layer or a slice at a time.
#[derive(Clone, Copy)]
pub struct Part {
    pub level: u32,
    pub corner: [u32; 3],
    pub size: Size,
}

/// A subresource's part as the program's box says, its sides filled to whole blocks; or none of it.
pub fn part(image: &Shape, subresource: u32, area: Option<[u32; 6]>) -> Option<Part> {
    let (level, layer) = (subresource % image.levels, subresource / image.levels);
    let side = |at: usize| image.side(level, at);
    let depth = image.depth(level);
    if !image.volume && layer >= image.size[2] {
        return None;
    }
    let [left, top, front, right, bottom, back] = area.unwrap_or([0, 0, 0, side(0), side(1),
        depth]);
    let edge = image.kept.edge;
    let (right, bottom, back) = (right.min(side(0)), bottom.min(side(1)), back.min(depth));
    if left >= right || top >= bottom || front >= back {
        return None;
    }
    Some(Part {
        level,
        corner: [left, top, if image.volume { front } else { layer }],
        size: [(right - left).next_multiple_of(edge), (bottom - top).next_multiple_of(edge),
            back - front],
    })
}

/// Whether a GPU copies texels of one format as those of another: the same, or its twin.
pub fn alike(one: Format, other: Format) -> bool {
    one == other || twin(one) == other
}

/// Two parts of one size, a copy's.
pub struct Copied {
    pub from: Part,
    pub to: Part,
    /// Whether the GPU copies texels of one as texels of the other. Else they go as bytes.
    pub alike: bool,
}

/// What a copy moves: texels one for one, or blocks for as many texels as wide as they are, each
/// side counted in its own; as far as there is room. None where there is none of it.
pub fn copied(from: (&Shape, u32, Option<[u32; 6]>), to: (&Shape, u32, [u32; 3]))
    -> Option<Copied>
{
    let (source, subresource, area) = from;
    let (image, into, [x, y, z]) = to;
    // The program's own bytes go as they are, into and out of what has as many.
    let mapped = source.kept.format == Format::None || image.kept.format == Format::None;
    let alike = alike(source.kept.format, image.kept.format);
    let whole = area.is_none() && [x, y, z] == [0; 3];
    let refused = |what: &str| {
        lacks(&format!("a copy between {what}: from {source} to {image}; of {} subresource \
            {subresource} {area:?} to {} subresource {into} at {x},{y},{z}", source.sides(),
            image.sides()));
        None
    };
    if source.samples != image.samples || (source.samples > 1 && !(whole && alike)) {
        return refused("textures of other samples");
    }
    let depths = [source.kept.depth(), image.kept.depth()];
    // A depth a GPU gives out, to a colour kept as floats.
    let given = matches!(source.kept.format, Format::Depth32 | Format::Depth16) && !depths[1];
    // Between the two kinds its words go by way of a buffer, which has those of no eight bytes.
    let words = depths[0] != depths[1] && source.kept.bytes <= 4
        && source.kept.made == image.kept.made;
    if depths.contains(&true) && !(whole && (alike || mapped || given || words)) {
        return refused("a depth texture and another, or a part of one");
    }
    if source.kept.bytes != image.kept.bytes {
        return refused("texels of other sizes");
    }
    let (level, layer) = (subresource % source.levels, subresource / source.levels);
    let (to_level, to_layer) = (into % image.levels, into / image.levels);
    if (!source.volume && layer >= source.size[2]) || (!image.volume && to_layer >= image.size[2]) {
        return None;
    }
    let sides = [source.side(level, 0), source.side(level, 1), source.depth(level)];
    let [left, top, front, right, bottom, back] = area.unwrap_or([0, 0, 0, sides[0], sides[1],
        sides[2]]);
    let (edge, to_edge) = (source.kept.edge, image.kept.edge);
    let units = |start: u32, end: u32, room: u32, into: u32| {
        end.div_ceil(edge).saturating_sub(start / edge)
            .min(room.div_ceil(to_edge).saturating_sub(into / to_edge))
    };
    let columns = units(left, right.min(sides[0]), image.side(to_level, 0), x);
    let rows = units(top, bottom.min(sides[1]), image.side(to_level, 1), y);
    let slices = back.min(sides[2]).saturating_sub(front)
        .min(image.depth(to_level).saturating_sub(if image.volume { z } else { 0 }));
    if columns == 0 || rows == 0 || slices == 0 {
        return None;
    }
    Some(Copied {
        from: Part { level, corner: [left, top, if source.volume { front } else { layer }],
            size: [columns * edge, rows * edge, slices] },
        to: Part { level: to_level, corner: [x, y, if image.volume { z } else { to_layer }],
            size: [columns * to_edge, rows * to_edge, slices] },
        alike,
    })
}
