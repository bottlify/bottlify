/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The one narrow table under the drawing cores (`roadmap/gpu-calls.md`): what a core asks of a
//! GPU, in words. `README.md` has every form. The other side plays them and decides nothing, so
//! that it can be written again over another API.
use alloc::vec::Vec;

/// A GPU object by its number. Zero is none. One a core makes has a number of the core's; one made
/// outside it has its maker's, with the top bit set.
pub type Number = u32;
pub const NONE: Number = 0;
pub const MADE_OUTSIDE: Number = 1 << 31;

#[link(wasm_import_module = "gpu")]
extern "C" {
    fn make(kind: u32, number: Number, at: *const u32);
    fn drop(kind: u32, number: Number);
    fn write(buffer: Number, offset: u32, at: *const u8, bytes: u32);
    fn write_image(at: *const u32, texels: *const u8, bytes: u32);
    fn run(at: *const u32, words: u32);
    fn compile(kind: u32, number: Number, at: *const u32);
    fn show(image: Number);
    fn read(buffer: Number, offset: u32, at: *mut u8, bytes: u32);
}

/// Names both sides know by their place here. Zero is none, where there can be none.
macro_rules! names {
    ($($(#[$doc:meta])* $list:ident { $($name:ident = $text:literal),* $(,)? })*) => {
        $(
            $(#[$doc])*
            #[derive(Clone, Copy, PartialEq, Eq, Debug)]
            #[repr(u32)]
            pub enum $list { $($name),* }
            impl $list {
                pub const NAMES: &'static [&'static str] = &[$($text),*];
                /// By what WebGPU calls it.
                pub fn named(text: &str) -> Option<Self> {
                    const ALL: &[$list] = &[$($list::$name),*];
                    Self::NAMES.iter().position(|one| *one == text).map(|at| ALL[at])
                }
                /// By its place.
                pub fn at(place: u32) -> Option<Self> {
                    const ALL: &[$list] = &[$($list::$name),*];
                    ALL.get(place as usize).copied()
                }
            }
        )*
        /// Every list, for a test to hold the other side's to.
        pub const LISTS: &[(&str, &[&str])] = &[$((stringify!($list), $list::NAMES)),*];
    };
}

names! {
    Format {
        None = "", R8Unorm = "r8unorm", R8Snorm = "r8snorm", R8Uint = "r8uint", R8Sint = "r8sint",
        R16Uint = "r16uint", R16Sint = "r16sint", R16Float = "r16float", R16Unorm = "r16unorm",
        R16Snorm = "r16snorm", Rg8Unorm = "rg8unorm", Rg8Snorm = "rg8snorm", Rg8Uint = "rg8uint",
        Rg8Sint = "rg8sint", R32Uint = "r32uint", R32Sint = "r32sint", R32Float = "r32float",
        Rg16Uint = "rg16uint", Rg16Sint = "rg16sint", Rg16Float = "rg16float",
        Rg16Unorm = "rg16unorm", Rg16Snorm = "rg16snorm", Rgba8Unorm = "rgba8unorm",
        Rgba8UnormSrgb = "rgba8unorm-srgb", Rgba8Snorm = "rgba8snorm", Rgba8Uint = "rgba8uint",
        Rgba8Sint = "rgba8sint", Bgra8Unorm = "bgra8unorm", Bgra8UnormSrgb = "bgra8unorm-srgb",
        Rgb9e5 = "rgb9e5ufloat", Rgb10a2Uint = "rgb10a2uint", Rgb10a2Unorm = "rgb10a2unorm",
        Rg11b10 = "rg11b10ufloat", Rg32Uint = "rg32uint", Rg32Sint = "rg32sint",
        Rg32Float = "rg32float", Rgba16Uint = "rgba16uint", Rgba16Sint = "rgba16sint",
        Rgba16Float = "rgba16float", Rgba16Unorm = "rgba16unorm", Rgba16Snorm = "rgba16snorm",
        Rgba32Uint = "rgba32uint", Rgba32Sint = "rgba32sint", Rgba32Float = "rgba32float",
        Stencil8 = "stencil8", Depth16 = "depth16unorm", Depth24 = "depth24plus",
        Depth24Stencil8 = "depth24plus-stencil8", Depth32 = "depth32float",
        Depth32Stencil8 = "depth32float-stencil8", Bc1 = "bc1-rgba-unorm",
        Bc1Srgb = "bc1-rgba-unorm-srgb", Bc2 = "bc2-rgba-unorm", Bc2Srgb = "bc2-rgba-unorm-srgb",
        Bc3 = "bc3-rgba-unorm", Bc3Srgb = "bc3-rgba-unorm-srgb", Bc4 = "bc4-r-unorm",
        Bc4Snorm = "bc4-r-snorm", Bc5 = "bc5-rg-unorm", Bc5Snorm = "bc5-rg-snorm",
        Bc6Unsigned = "bc6h-rgb-ufloat", Bc6 = "bc6h-rgb-float", Bc7 = "bc7-rgba-unorm",
        Bc7Srgb = "bc7-rgba-unorm-srgb", Astc4x4 = "astc-4x4-unorm",
        Astc4x4Srgb = "astc-4x4-unorm-srgb",
    }
    VertexFormat {
        Uint8 = "uint8", Uint8x2 = "uint8x2", Uint8x4 = "uint8x4", Sint8 = "sint8",
        Sint8x2 = "sint8x2", Sint8x4 = "sint8x4", Unorm8 = "unorm8", Unorm8x2 = "unorm8x2",
        Unorm8x4 = "unorm8x4", Snorm8 = "snorm8", Snorm8x2 = "snorm8x2", Snorm8x4 = "snorm8x4",
        Uint16 = "uint16", Uint16x2 = "uint16x2", Uint16x4 = "uint16x4", Sint16 = "sint16",
        Sint16x2 = "sint16x2", Sint16x4 = "sint16x4", Unorm16 = "unorm16", Unorm16x2 = "unorm16x2",
        Unorm16x4 = "unorm16x4", Snorm16 = "snorm16", Snorm16x2 = "snorm16x2",
        Snorm16x4 = "snorm16x4", Float16 = "float16", Float16x2 = "float16x2",
        Float16x4 = "float16x4", Float32 = "float32", Float32x2 = "float32x2",
        Float32x3 = "float32x3", Float32x4 = "float32x4", Uint32 = "uint32", Uint32x2 = "uint32x2",
        Uint32x3 = "uint32x3", Uint32x4 = "uint32x4", Sint32 = "sint32", Sint32x2 = "sint32x2",
        Sint32x3 = "sint32x3", Sint32x4 = "sint32x4", Unorm10 = "unorm10-10-10-2",
        Unorm8x4Bgra = "unorm8x4-bgra",
    }
    ViewDimension {
        One = "1d", Two = "2d", TwoArray = "2d-array", Cube = "cube", CubeArray = "cube-array",
        Three = "3d",
    }
    Aspect { All = "all", Depth = "depth-only", Stencil = "stencil-only" }
    Address { Clamp = "clamp-to-edge", Repeat = "repeat", Mirror = "mirror-repeat" }
    Filter { Nearest = "nearest", Linear = "linear" }
    /// In Direct3D's order, and OpenGL's.
    Compare {
        None = "", Never = "never", Less = "less", Equal = "equal", LessEqual = "less-equal",
        Greater = "greater", NotEqual = "not-equal", GreaterEqual = "greater-equal",
        Always = "always",
    }
    StencilOp {
        Keep = "keep", Zero = "zero", Replace = "replace", IncrementClamp = "increment-clamp",
        DecrementClamp = "decrement-clamp", Invert = "invert", IncrementWrap = "increment-wrap",
        DecrementWrap = "decrement-wrap",
    }
    BlendOp {
        Add = "add", Subtract = "subtract", ReverseSubtract = "reverse-subtract", Min = "min",
        Max = "max",
    }
    BlendFactor {
        Zero = "zero", One = "one", Src = "src", OneMinusSrc = "one-minus-src",
        SrcAlpha = "src-alpha", OneMinusSrcAlpha = "one-minus-src-alpha", Dst = "dst",
        OneMinusDst = "one-minus-dst", DstAlpha = "dst-alpha",
        OneMinusDstAlpha = "one-minus-dst-alpha", SrcAlphaSaturated = "src-alpha-saturated",
        Constant = "constant", OneMinusConstant = "one-minus-constant", Src1 = "src1",
        OneMinusSrc1 = "one-minus-src1", Src1Alpha = "src1-alpha",
        OneMinusSrc1Alpha = "one-minus-src1-alpha",
    }
    Topology {
        Points = "point-list", Lines = "line-list", LineStrip = "line-strip",
        Triangles = "triangle-list", TriangleStrip = "triangle-strip",
    }
    Cull { None = "none", Front = "front", Back = "back" }
    IndexFormat { None = "", Uint16 = "uint16", Uint32 = "uint32" }
    BufferBinding {
        Uniform = "uniform", Storage = "storage", ReadOnly = "read-only-storage",
    }
    Sampled {
        Float = "float", Unfilterable = "unfilterable-float", Depth = "depth", Sint = "sint",
        Uint = "uint",
    }
    SamplerBinding {
        Filtering = "filtering", NonFiltering = "non-filtering", Comparison = "comparison",
    }
    Access { Write = "write-only", Read = "read-only", ReadWrite = "read-write" }
}

/// What can be made, by its first word.
#[derive(Clone, Copy)]
#[repr(u32)]
pub enum Kind {
    Buffer,
    Texture,
    View,
    Sampler,
    Shader,
    Layout,
    Pipeline,
    Compute,
    Group,
    Counts,
}

/// Words being put together: an object's description, or a frame's commands.
#[derive(Default)]
pub struct Words(pub Vec<u32>);

impl Words {
    pub fn word(&mut self, word: u32) -> &mut Self {
        self.0.push(word);
        self
    }
    pub fn words(&mut self, words: &[u32]) -> &mut Self {
        self.0.extend_from_slice(words);
        self
    }
    pub fn floats(&mut self, floats: &[f32]) -> &mut Self {
        self.0.extend(floats.iter().map(|one| one.to_bits()));
        self
    }
    /// How many, and then each.
    pub fn list<T>(&mut self, all: &[T], mut each: impl FnMut(&mut Self, &T)) -> &mut Self {
        self.word(all.len() as u32);
        all.iter().for_each(|one| each(self, one));
        self
    }
    /// Text lies where it is: its place, and its bytes.
    fn text(&mut self, text: &str) -> &mut Self {
        self.words(&[text.as_ptr() as u32, text.len() as u32])
    }
}

/// What a binding of a group is, seen by the stages of `visibility` (1 vertex, 2 fragment, 4
/// compute).
pub struct LayoutEntry {
    pub binding: u32,
    pub visibility: u32,
    pub kind: Binding,
}
pub enum Binding {
    /// The least bytes it has, zero where that is not said, and whether each draw gives its offset.
    Buffer(BufferBinding, u32, bool),
    Storage(Access, ViewDimension, Format),
    /// Whether it has several samples.
    Texture(Sampled, ViewDimension, bool),
    Sampler(SamplerBinding),
}

/// What is bound: a part of a buffer, zero bytes for the rest of it, or a view or a sampler.
pub enum Bound {
    Buffer(Number, u32, u32),
    Object(Number),
}

pub struct Attribute {
    pub location: u32,
    pub offset: u32,
    pub format: VertexFormat,
}
pub struct Stream<'a> {
    pub stride: u32,
    pub instanced: bool,
    pub attributes: &'a [Attribute],
}
/// The operation, and the factors of what is drawn and of what is there.
pub type Part = (BlendOp, BlendFactor, BlendFactor);
pub struct Target {
    pub format: Format,
    pub mask: u32,
    /// Of the colour and of the alpha.
    pub blend: Option<(Part, Part)>,
}
/// A face's test, and what is done as it fails, as the depth's does and as both pass.
#[derive(Clone, Copy)]
pub struct Face {
    pub compare: Compare,
    pub fail: StencilOp,
    pub depth_fail: StencilOp,
    pub pass: StencilOp,
}
pub struct DepthState {
    pub format: Format,
    pub writes: bool,
    pub compare: Compare,
    pub faces: [Face; 2],
    pub read_mask: u32,
    pub write_mask: u32,
    pub bias: i32,
    pub slope: f32,
    pub clamp: f32,
}
/// A pipeline of drawing. Each shader has one entry point, which is not named.
pub struct Pipeline<'a> {
    pub layouts: &'a [Number],
    pub vertex: Number,
    /// Or none, where nothing but depth is written.
    pub fragment: Number,
    pub streams: &'a [Stream<'a>],
    pub targets: &'a [Option<Target>],
    pub topology: Topology,
    /// A strip's, to know its cut by.
    pub strip: IndexFormat,
    pub cull: Cull,
    pub counter_clockwise: bool,
    pub unclipped: bool,
    pub depth: Option<DepthState>,
    pub samples: u32,
    pub sample_mask: u32,
    pub alpha_to_coverage: bool,
}

pub struct Texture<'a> {
    pub format: Format,
    pub volume: bool,
    /// Its sides, and its layers or its depth.
    pub size: Size,
    pub levels: u32,
    pub samples: u32,
    /// By WebGPU's bits.
    pub usage: u32,
    /// The formats it is seen as beside its own.
    pub views: &'a [Format],
}
pub struct View {
    pub texture: Number,
    /// None is the texture's own.
    pub format: Format,
    pub shape: ViewDimension,
    /// The first, and how many.
    pub levels: (u32, u32),
    pub layers: (u32, u32),
    pub aspect: Aspect,
}
pub struct Sampler {
    pub address: [Address; 3],
    pub magnify: Filter,
    pub minify: Filter,
    /// Between two levels.
    pub between: Filter,
    pub least: f32,
    pub most: f32,
    pub compare: Compare,
    pub anisotropy: u32,
}

impl Words {
    pub fn layout(entries: &[LayoutEntry]) -> Self {
        let mut words = Self::default();
        words.list(entries, |words, one| {
            words.words(&[one.binding, one.visibility]).words(&match one.kind {
                Binding::Buffer(ty, least, offset) => [0, ty as u32, least, offset as u32],
                Binding::Storage(access, shape, format) =>
                    [1, access as u32, shape as u32, format as u32],
                Binding::Texture(sampled, shape, multisampled) =>
                    [2, sampled as u32, shape as u32, multisampled as u32],
                Binding::Sampler(ty) => [3, ty as u32, 0, 0],
            });
        });
        words
    }
    /// A group of a layout: each binding, and what is bound there.
    pub fn group(layout: Number, entries: &[(u32, Bound)]) -> Self {
        let mut words = Self::default();
        words.word(layout).list(entries, |words, (binding, bound)| {
            words.word(*binding).words(&match *bound {
                Bound::Buffer(buffer, offset, bytes) => [1, buffer, offset, bytes],
                Bound::Object(object) => [0, object, 0, 0],
            });
        });
        words
    }
    fn part(&mut self, part: &Part) -> &mut Self {
        self.words(&[part.0 as u32, part.1 as u32, part.2 as u32])
    }
    fn face(&mut self, face: &Face) -> &mut Self {
        self.words(&[face.compare as u32, face.fail as u32, face.depth_fail as u32,
            face.pass as u32])
    }
    pub fn pipeline(of: &Pipeline) -> Self {
        let mut words = Self::default();
        words.list(of.layouts, |words, &layout| {
            words.word(layout);
        }).words(&[of.vertex, of.fragment]);
        words.list(of.streams, |words, one| {
            words.words(&[one.stride, one.instanced as u32]).list(one.attributes, |words, one| {
                words.words(&[one.location, one.offset, one.format as u32]);
            });
        });
        words.list(of.targets, |words, target| {
            const KEPT: Part = (BlendOp::Add, BlendFactor::One, BlendFactor::Zero);
            let Some(Target { format, mask, blend }) = target else {
                words.words(&[0; 9]);
                return;
            };
            let (colour, alpha) = blend.unwrap_or((KEPT, KEPT));
            words.words(&[*format as u32, *mask, blend.is_some() as u32]).part(&colour)
                .part(&alpha);
        });
        words.words(&[of.topology as u32, of.strip as u32, of.cull as u32,
            of.counter_clockwise as u32, of.unclipped as u32]);
        match &of.depth {
            None => words.words(&[0; 16]),
            Some(depth) => words.words(&[depth.format as u32, depth.writes as u32,
                depth.compare as u32]).face(&depth.faces[0]).face(&depth.faces[1])
                .words(&[depth.read_mask, depth.write_mask, depth.bias as u32])
                .floats(&[depth.slope, depth.clamp]),
        };
        words.words(&[of.samples, of.sample_mask, of.alpha_to_coverage as u32]);
        words
    }
    /// A pipeline of a compute stage: its layouts, and its module.
    pub fn compute(layouts: &[Number], module: Number) -> Self {
        let mut words = Self::default();
        words.list(layouts, |words, &layout| {
            words.word(layout);
        }).word(module);
        words
    }
    /// A buffer's bytes, and what it is used for, by WebGPU's bits.
    pub fn buffer(bytes: u32, usage: u32) -> Self {
        Self([bytes, usage].into())
    }
    pub fn texture(of: &Texture) -> Self {
        let mut words = Self::default();
        words.words(&[of.format as u32, if of.volume { 3 } else { 2 }]).words(&of.size)
            .words(&[of.levels, of.samples, of.usage]).list(of.views, |words, &format| {
                words.word(format as u32);
            });
        words
    }
    pub fn view(of: &View) -> Self {
        Self([of.texture, of.format as u32, of.shape as u32, of.levels.0, of.levels.1,
            of.layers.0, of.layers.1, of.aspect as u32].into())
    }
    /// A set of so many counts of samples.
    pub fn counts(places: u32) -> Self {
        Self([places].into())
    }
    pub fn sampler(of: &Sampler) -> Self {
        let mut words = Self::default();
        words.words(&of.address.map(|one| one as u32)).words(&[of.magnify as u32,
            of.minify as u32, of.between as u32]).floats(&[of.least, of.most])
            .words(&[of.compare as u32, of.anisotropy]);
        words
    }
    pub fn shader(text: &str) -> Self {
        let mut words = Self::default();
        words.text(text);
        words
    }
}

/// Makes an object of a description. What it names must have been made.
pub fn make_object(kind: Kind, number: Number, words: &Words) {
    unsafe { make(kind as u32, number, words.0.as_ptr()) };
}
/// A pipeline made aside: the core's `done(kind, number, whether)` is called as it can be named, or
/// as it never can. Until then nothing names it and it is not let go of.
pub fn compile_pipeline(kind: Kind, number: Number, words: &Words) {
    unsafe { compile(kind as u32, number, words.0.as_ptr()) };
}
/// A picture, as the runs before left it, put where it is seen.
pub fn show_image(image: Number) {
    unsafe { show(image) };
}
/// Bytes of a buffer that is mapped for reading, after every run before; `done` is called of the
/// buffer as they lie there.
///
/// # Safety
/// `to` has room for them, and lies still until then.
pub unsafe fn read_buffer(buffer: Number, offset: u32, to: *mut u8, bytes: u32) {
    read(buffer, offset, to, bytes);
}
/// Lets go of one: no command to come names it.
pub fn drop_object(kind: Kind, number: Number) {
    unsafe { drop(kind as u32, number) };
}
/// Bytes into a buffer, ahead of every command of the next `run_commands`, whenever it is asked.
/// Bytes that are to follow a draw lie in an upload buffer, and a copy of the run takes them.
pub fn write_buffer(buffer: Number, offset: u32, bytes: &[u8]) {
    unsafe { write(buffer, offset, bytes.as_ptr(), bytes.len() as u32) };
}

/// A part of a texture: a level, where in it, and the aspect of a depth texture.
#[derive(Clone, Copy, PartialEq)]
pub struct Place {
    pub texture: Number,
    pub level: u32,
    pub x: u32,
    pub y: u32,
    /// The layer, or the slice of a texture of three dimensions.
    pub z: u32,
    pub aspect: Aspect,
}
/// How texels lie in bytes: from where, bytes a row, and rows of blocks a layer.
#[derive(Clone, Copy)]
pub struct Rows {
    pub offset: u32,
    pub bytes: u32,
    pub rows: u32,
}
pub type Size = [u32; 3];

impl Words {
    fn place(&mut self, place: &Place) -> &mut Self {
        self.words(&[place.texture, place.level, place.x, place.y, place.z, place.aspect as u32])
    }
    fn rows(&mut self, rows: &Rows) -> &mut Self {
        self.words(&[rows.offset, rows.bytes, rows.rows])
    }
}

/// Texels into a texture, ahead of the next run as a buffer's bytes are.
pub fn write_texels(to: &Place, rows: &Rows, size: Size, texels: &[u8]) {
    let mut words = Words::default();
    words.place(to).rows(rows).words(&size);
    unsafe { write_image(words.0.as_ptr(), texels.as_ptr(), texels.len() as u32) };
}

/// What becomes of an image as a pass begins, and as it ends.
#[derive(Clone, Copy)]
pub enum Begin {
    Load,
    Clear,
}
#[derive(Clone, Copy)]
pub enum Keep {
    Store,
    Discard,
}

pub struct Colour {
    pub view: Number,
    /// Where its samples are made one, or none.
    pub resolve: Number,
    pub begin: Begin,
    pub keep: Keep,
    pub clear: [f32; 4],
    /// Of a volume, the one it is.
    pub slice: Option<u32>,
}

/// One aspect of a depth image, read only where it is none.
pub type Aspects<T> = Option<(Begin, Keep, T)>;

pub struct DepthImage {
    pub view: Number,
    /// The aspect is read only, or the format has none of it: `has` says which.
    pub depth: Aspects<f32>,
    pub stencil: Aspects<u32>,
    pub has_depth: bool,
    pub has_stencil: bool,
}

/// A frame's commands, in the order they are to be done.
#[derive(Default)]
pub struct Commands(pub Words);

#[repr(u32)]
enum Command {
    Pass = 1,
    End,
    Pipeline,
    Group,
    Vertices,
    Indices,
    Viewport,
    Scissor,
    Blend,
    Stencil,
    Draw,
    DrawIndexed,
    DrawIndirect,
    DrawIndexedIndirect,
    Count,
    CountEnd,
    ComputePass,
    Dispatch,
    DispatchIndirect,
    CopyBuffer,
    BufferToImage,
    ImageToBuffer,
    ImageToImage,
    ResolveCounts,
    ClearBuffer,
}

impl Commands {
    fn begin(&mut self, command: Command) -> &mut Words {
        self.0.word(command as u32)
    }

    /// A pass over images; `counts` is the set its counts of samples go to, or none.
    pub fn pass(&mut self, colours: &[Option<Colour>], depth: Option<&DepthImage>, counts: Number) {
        let words = self.begin(Command::Pass);
        words.word(counts).list(colours, |words, colour| match colour {
            None => {
                words.words(&[NONE; 9]);
            }
            Some(one) => {
                words.words(&[one.view, one.resolve, one.begin as u32, one.keep as u32])
                    .floats(&one.clear).word(one.slice.map_or(0, |slice| slice + 1));
            }
        });
        let Some(depth) = depth else {
            words.words(&[NONE; 9]);
            return;
        };
        // 0 there is none of it, 1 it is read only, 2 it is drawn into.
        fn aspect(has: bool, drawn: bool) -> u32 {
            if drawn { 2 } else { has as u32 }
        }
        let of = depth.depth.map_or([0; 3], |(begin, keep, clear)| {
            [begin as u32, keep as u32, clear.to_bits()]
        });
        words.word(depth.view).word(aspect(depth.has_depth, depth.depth.is_some())).words(&of);
        let of = depth.stencil.map_or([0; 3], |(begin, keep, clear)| {
            [begin as u32, keep as u32, clear]
        });
        words.word(aspect(depth.has_stencil, depth.stencil.is_some())).words(&of);
    }
    /// The end of a pass of either kind.
    pub fn end(&mut self) {
        self.begin(Command::End);
    }
    pub fn pipeline(&mut self, pipeline: Number) {
        self.begin(Command::Pipeline).word(pipeline);
    }
    /// A group, and where each of its bindings with an offset begins.
    pub fn group(&mut self, slot: u32, group: Number, offsets: &[u32]) {
        self.begin(Command::Group).words(&[slot, group])
            .list(offsets, |words, &offset| {
                words.word(offset);
            });
    }
    pub fn vertices(&mut self, slot: u32, buffer: Number, offset: u32, bytes: u32) {
        self.begin(Command::Vertices).words(&[slot, buffer, offset, bytes]);
    }
    pub fn indices(&mut self, buffer: Number, format: IndexFormat, offset: u32, bytes: u32) {
        self.begin(Command::Indices).words(&[buffer, format as u32, offset, bytes]);
    }
    /// Its corner, its size, and the depths of its near and far ends.
    pub fn viewport(&mut self, viewport: &[f32; 6]) {
        self.begin(Command::Viewport).floats(viewport);
    }
    pub fn scissor(&mut self, rectangle: &[u32; 4]) {
        self.begin(Command::Scissor).words(rectangle);
    }
    pub fn blend(&mut self, constant: &[f32; 4]) {
        self.begin(Command::Blend).floats(constant);
    }
    pub fn stencil(&mut self, reference: u32) {
        self.begin(Command::Stencil).word(reference);
    }
    pub fn draw(&mut self, vertices: u32, instances: u32, first: u32, first_instance: u32) {
        self.begin(Command::Draw).words(&[vertices, instances, first, first_instance]);
    }
    pub fn draw_indexed(&mut self, indices: u32, instances: u32, first: u32, base: i32,
        first_instance: u32)
    {
        self.begin(Command::DrawIndexed)
            .words(&[indices, instances, first, base as u32, first_instance]);
    }
    /// Its counts in a buffer.
    pub fn draw_indirect(&mut self, indexed: bool, buffer: Number, offset: u32) {
        let command = if indexed { Command::DrawIndexedIndirect } else { Command::DrawIndirect };
        self.begin(command).words(&[buffer, offset]);
    }
    pub fn count(&mut self, index: u32) {
        self.begin(Command::Count).word(index);
    }
    pub fn count_end(&mut self) {
        self.begin(Command::CountEnd);
    }
    pub fn compute_pass(&mut self) {
        self.begin(Command::ComputePass);
    }
    pub fn dispatch(&mut self, groups: Size) {
        self.begin(Command::Dispatch).words(&groups);
    }
    pub fn dispatch_indirect(&mut self, buffer: Number, offset: u32) {
        self.begin(Command::DispatchIndirect).words(&[buffer, offset]);
    }
    pub fn copy_buffer(&mut self, from: (Number, u32), to: (Number, u32), bytes: u32) {
        self.begin(Command::CopyBuffer).words(&[from.0, from.1, to.0, to.1, bytes]);
    }
    pub fn buffer_to_image(&mut self, from: Number, rows: &Rows, to: &Place, size: Size) {
        self.begin(Command::BufferToImage).word(from).rows(rows).place(to).words(&size);
    }
    pub fn image_to_buffer(&mut self, from: &Place, to: Number, rows: &Rows, size: Size) {
        self.begin(Command::ImageToBuffer).word(to).rows(rows).place(from).words(&size);
    }
    pub fn image_to_image(&mut self, from: &Place, to: &Place, size: Size) {
        self.begin(Command::ImageToImage).place(from).place(to).words(&size);
    }
    pub fn resolve_counts(&mut self, counts: Number, first: u32, count: u32, to: (Number, u32)) {
        self.begin(Command::ResolveCounts).words(&[counts, first, count, to.0, to.1]);
    }
    pub fn clear_buffer(&mut self, buffer: Number, offset: u32, bytes: u32) {
        self.begin(Command::ClearBuffer).words(&[buffer, offset, bytes]);
    }

    /// Has them done, and begins again.
    pub fn run(&mut self) {
        let words = &mut self.0 .0;
        unsafe { run(words.as_ptr(), words.len() as u32) };
        words.clear();
    }
}
