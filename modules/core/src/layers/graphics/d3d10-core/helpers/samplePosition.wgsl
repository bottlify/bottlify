fn samplePosition(count: u32, index: u32) -> vec2<f32> {
    if (index >= count) { return vec2<f32>(0.0); }
    var two = array<vec2<i32>, 2>(vec2<i32>(4, 4), vec2<i32>(-4, -4));
    var four = array<vec2<i32>, 4>(vec2<i32>(-2, -6), vec2<i32>(6, -2), vec2<i32>(-6, 2), vec2<i32>(2, 6));
    var eight = array<vec2<i32>, 8>(vec2<i32>(1, -3), vec2<i32>(-1, 3), vec2<i32>(5, 1), vec2<i32>(-3, -5), vec2<i32>(-5, 5), vec2<i32>(-7, -1), vec2<i32>(3, 7), vec2<i32>(7, -7));
    var sixteen = array<vec2<i32>, 16>(vec2<i32>(1, 1), vec2<i32>(-1, -3), vec2<i32>(-3, 2), vec2<i32>(4, -1), vec2<i32>(-5, -2), vec2<i32>(2, 5), vec2<i32>(5, 3), vec2<i32>(3, -5), vec2<i32>(-2, 6), vec2<i32>(0, -7), vec2<i32>(-4, -6), vec2<i32>(-6, 4), vec2<i32>(-8, 0), vec2<i32>(7, -4), vec2<i32>(6, 7), vec2<i32>(-7, -8));
    var at = vec2<i32>(0, 0);
    if (count == 2u) { at = two[index]; }
    else if (count == 4u) { at = four[index]; }
    else if (count == 8u) { at = eight[index]; }
    else if (count == 16u) { at = sixteen[index]; }
    return vec2<f32>(at) / 16.0;
}
