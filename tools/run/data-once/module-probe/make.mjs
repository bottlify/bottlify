import { writeFileSync } from 'node:fs';
import { regionsOf } from '../../../../modules/cork/src/testing/image-batches.js';
import { emitBatch } from '../../../../modules/cork/src/runtime/emit-built.js';
import { HOST } from '../../../lib/emit-corpus.mjs';
import { ownLayout, placedLayout } from '../../../../modules/cork/src/runtime/layout.js';
const layout = placedLayout(ownLayout({ ramSize: 16 << 20, ramBase: 0, stateAt: 32 << 20, processors: 2 }));
const { regions } = regionsOf(32, 'lua-x87.bin');
const out = [];
for (const n of [1, 4, 12, 40, 120, 360, 800]) {
  const jobs = Array.from({ length: n }, (_, i)=>({ region: regions[(i * 7) % regions.length], entryTop: 0, checked: true, copies: i % 3 === 0 }));
  const { module, bodies } = emitBatch(jobs, layout, HOST, { hash: true, callReturn: true, memory: { shared: true, maxPages: 65536 } });
  out.push({ n, bytes: Buffer.from(module).toString('base64'), length: module.length, bodies });
  console.log(n, module.length, bodies?.length, Math.max(...(bodies ?? [{ bytes: 0 }]).map(b=>b.bytes)));
}
writeFileSync(new URL('./modules.json', import.meta.url), JSON.stringify(out)); process.exit(0);
