import { readFileSync } from 'node:fs';
const R = '/tmp/claude-0/s/767380309069/scratchpad/rust-tree/modules/cork/src/';
await import(R + 'testing/workspace.preload.js');
const { formRegion } = await import(R + 'region.js');
const exe = readFileSync('/tmp/claude-0/s/767380309069/scratchpad/web-tree/bundles/doom3-demo/entry');
const pe = exe.readUInt32LE(0x3c), base = exe.readUInt32LE(pe + 24 + 28), n = exe.readUInt16LE(pe + 6), so = pe + 24 + exe.readUInt16LE(pe + 20);
const secs = Array.from({ length: n }, (_, i)=>{ const o = so + i * 40; return { va: base + exe.readUInt32LE(o + 12), size: exe.readUInt32LE(o + 16), at: exe.readUInt32LE(o + 20) }; });
const read = a=>{ const s = secs.find(x=>a >= x.va && a < x.va + x.size); return s ? exe[s.at + a - s.va] : 0; };
const rows = [];
for (const line of readFileSync('/tmp/claude-0/s/767380309069/scratchpad/walk/room.txt', 'utf8').trim().split('\n')) { const [a, runs] = line.split(' '); const at = Number(a); if (!secs.some(x=>at >= x.va && at < x.va + x.size)) { rows.push([a, runs, 'not in Doom3.exe']); continue; } try { const r = formRegion(read, at, {}); const seen = r.blocks.map(b=>b.end - b.start); rows.push([a, runs, seen.reduce((x, y)=>x + y, 0), r.blocks.length, r.blocks.reduce((x, b)=>x + (b.instructions?.length ?? b.count), 0)]); } catch (e) { rows.push([a, runs, String(e).slice(0, 60)]); } }
rows.sort((x, y)=>(Number(y[2]) || 0) - (Number(x[2]) || 0)); console.log('entry\truns of 4\tbytes\tblocks\tinstructions'); for (const r of rows) console.log(r.join('\t'));
