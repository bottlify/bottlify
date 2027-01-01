fn cubeFaceSlope(c: vec3<f32>, d: vec3<f32>) -> vec2<f32> {
    let a = abs(c);
    var major = c.z; var moved = d.z; var minor = c.xy; var slid = d.xy;
    if (a.x >= a.y && a.x >= a.z) { major = c.x; moved = d.x; minor = c.yz; slid = d.yz; }
    else if (a.y >= a.z) { major = c.y; moved = d.y; minor = c.xz; slid = d.xz; }
    return (slid * major - minor * moved) / (major * major);
}
