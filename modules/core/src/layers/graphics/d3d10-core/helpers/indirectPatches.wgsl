@group(0) @binding(0) var<storage, read_write> io: array<u32>;
@group(0) @binding(1) var<uniform> given: array<vec4u, 80>;

fn givenWord(i: u32) -> u32 {
    return given[i / 4u][i % 4u];
}

@compute @workgroup_size(1)
fn indirectPatches() {
    for (var i = 8u; i < 128u; i++) {
        io[i] = givenWord(i);
    }
    let points = givenWord(192u);
    let indexed = givenWord(193u);
    let room = givenWord(194u);
    let count = io[328u];
    let instances = io[329u];
    let start = io[330u];
    var base = 0u;
    var first = io[331u];
    if (indexed != 0u) {
        base = io[331u];
        first = io[332u];
    }
    let perInstance = count / points;
    var asked = 0u;
    if (perInstance != 0u && instances != 0u) {
        asked = select(perInstance * instances, 0xffffffffu,
            instances > 0xffffffffu / perInstance);
    }
    let patches = min(asked, room);
    io[0] = patches * points;
    io[1] = perInstance * points;
    io[2] = givenWord(2u);
    io[3] = givenWord(3u);
    io[4] = start;
    io[5] = base;
    io[6] = first;
    io[7] = 0u;
    io[128] = patches;
    io[129] = perInstance;
    io[130] = min(givenWord(197u), patches * givenWord(195u));
    io[131] = min(givenWord(198u), patches * givenWord(196u));
    io[192] = patches;
    io[193] = 0u;
    io[256] = patches;
    io[257] = 1u;
    io[320u] = (patches * points + 63u) / 64u;
    io[321u] = 1u;
    io[322u] = 1u;
    io[324u] = (patches + 63u) / 64u;
    io[325u] = 1u;
    io[326u] = 1u;
    io[336u] = asked;
}
