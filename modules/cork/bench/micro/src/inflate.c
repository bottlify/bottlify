/* An archive's unpacking: a bit reader over two-level Huffman tables and copies of what came
 * before, as RFC 1951 codes them, the fast loop that runs far from either end of its buffers.
 * Everything that loop needs is live at once, more than i386 has registers for, and it is
 * entered both where it begins and in its middle - what an archive costs as a game loads. */
typedef unsigned int u32; typedef unsigned short u16; typedef unsigned char u8;
typedef u32 __attribute__((may_alias, aligned(1))) word;

enum { RAW = 48 * 1024, WINDOW = 8 * 1024, CHUNK = 16 * 1024, LITS = 286, DISTS = 30, LIT_ROOT = 9,
    DIST_ROOT = 6, DEEPEST = 15 };
/* What an entry of a table says, in its `op`. */
enum { LITERAL = 0, BASE = 16, END = 32, BAD = 64 };
typedef struct { u8 op, bits; u16 val; } Entry;
typedef struct {
    const u8 *in; u32 inLeft; u8 *out; u32 outLeft, outRoom;
    u32 hold, bits, windowSize, windowHas, windowNext; u8 *window;
    const Entry *lits, *dists; u32 litRoot, distRoot, done, wrong;
} Stream;

static const u16 lengthBase[29] = { 3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,
    115,131,163,195,227,258 };
static const u8 lengthExtra[29] = { 0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0 };
static const u16 distBase[30] = { 1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,
    1537,2049,3073,4097,6145,8193,12289,16385,24577 };
static const u8 distExtra[30] = { 0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,
    13,13 };

static u8 raw[RAW], packed[RAW + 1024], window[WINDOW], chunk[CHUNK];
static Entry litTable[4096], distTable[2048];
static u8 litLen[LITS], distLen[DISTS];
static u16 litCode[LITS], distCode[DISTS];
static u32 packedLen, packHold, packBits;

/* The loop under measure: whole symbols, while neither buffer can run out inside one. */
__attribute__((noinline)) static void fast(Stream *s){
    const u8 *in = s->in, *const inEnd = in + (s->inLeft - 7);
    u8 *out = s->out, *const outEnd = out + (s->outLeft - 257), *const start = out - (s->outRoom - s->outLeft);
    const u32 size = s->windowSize, has = s->windowHas, next = s->windowNext;
    u8 *const win = s->window;
    u32 hold = s->hold, bits = s->bits;
    const Entry *const lits = s->lits, *const dists = s->dists;
    const u32 litMask = (1u << s->litRoot) - 1, distMask = (1u << s->distRoot) - 1;
    do {
        if (bits < 15){ hold += (u32)*in++ << bits; bits += 8; hold += (u32)*in++ << bits; bits += 8; }
        Entry e = lits[hold & litMask];
        for (;;){
            hold >>= e.bits; bits -= e.bits;
            u32 op = e.op;
            if (op == LITERAL){ *out++ = (u8)e.val; break; }
            if (op & BASE){
                u32 len = e.val;
                op &= 15;
                if (op){
                    if (bits < op){ hold += (u32)*in++ << bits; bits += 8; }
                    len += hold & ((1u << op) - 1); hold >>= op; bits -= op;
                }
                if (bits < 15){ hold += (u32)*in++ << bits; bits += 8; hold += (u32)*in++ << bits; bits += 8; }
                e = dists[hold & distMask];
                for (;;){
                    hold >>= e.bits; bits -= e.bits;
                    op = e.op;
                    if (op & BASE) break;
                    if (op & BAD){ s->wrong = 1; goto leave; }
                    e = dists[e.val + (hold & ((1u << op) - 1))];
                }
                u32 dist = e.val;
                op &= 15;
                if (bits < op){ hold += (u32)*in++ << bits; bits += 8;
                    if (bits < op){ hold += (u32)*in++ << bits; bits += 8; } }
                dist += hold & ((1u << op) - 1); hold >>= op; bits -= op;
                u32 back = (u32)(out - start);
                const u8 *from;
                if (dist > back){
                    back = dist - back;
                    if (back > has){ s->wrong = 1; goto leave; }
                    from = win;
                    if (next == 0){
                        from += size - back;
                        if (back < len){ len -= back; do *out++ = *from++; while (--back); from = out - dist; }
                    } else if (next < back){
                        from += size + next - back; back -= next;
                        if (back < len){
                            len -= back; do *out++ = *from++; while (--back);
                            from = win;
                            if (next < len){ back = next; len -= back; do *out++ = *from++; while (--back);
                                from = out - dist; }
                        }
                    } else {
                        from += next - back;
                        if (back < len){ len -= back; do *out++ = *from++; while (--back); from = out - dist; }
                    }
                } else from = out - dist;
                while (len > 2){ out[0] = from[0]; out[1] = from[1]; out[2] = from[2]; out += 3; from += 3; len -= 3; }
                if (len){ *out++ = *from++; if (len > 1) *out++ = *from++; }
                break;
            }
            if (op & END){ s->done = 1; goto leave; }
            if (op & BAD){ s->wrong = 1; goto leave; }
            e = lits[e.val + (hold & ((1u << op) - 1))];
        }
    } while (in < inEnd && out < outEnd);
leave:
    /* Whole bytes not used are given back. */
    in -= bits >> 3; bits &= 7; hold &= (1u << bits) - 1;
    s->inLeft -= (u32)(in - s->in); s->in = in;
    s->outLeft -= (u32)(out - s->out); s->out = out;
    s->hold = hold; s->bits = bits;
}

/* How deep each symbol lies: Huffman's tree by the two lightest, flattened until it fits. */
static void depths(u32 *count, u32 n, u8 *len){
    static u32 weight[2 * LITS]; static u16 up[2 * LITS]; static u8 taken[2 * LITS];
    for (;;){
        u32 nodes = n, deepest = 0;
        for (u32 i = 0; i < n; i++){ weight[i] = count[i] ? count[i] : 1; taken[i] = 0; }
        for (; nodes < 2 * n - 1; nodes++){
            u32 a = ~0u, b = ~0u;
            for (u32 i = 0; i < nodes; i++) if (!taken[i]){
                if (a == ~0u || weight[i] < weight[a]){ b = a; a = i; }
                else if (b == ~0u || weight[i] < weight[b]) b = i;
            }
            taken[a] = taken[b] = 1; up[a] = up[b] = (u16)nodes;
            weight[nodes] = weight[a] + weight[b]; taken[nodes] = 0;
        }
        for (u32 i = 0; i < n; i++){
            u32 d = 0; for (u32 at = i; at != nodes - 1; at = up[at]) d++;
            len[i] = (u8)d; if (d > deepest) deepest = d;
        }
        if (deepest <= DEEPEST) return;
        for (u32 i = 0; i < n; i++) count[i] = (count[i] >> 1) + 1;
    }
}
static u32 mirrored(u32 code, u32 n){ u32 r = 0; while (n--){ r = r << 1 | (code & 1); code >>= 1; } return r; }
/* Codes in order of depth, and the tables that read them: a root, and a table past it a prefix. */
static void tables(const u8 *len, u32 n, u16 *code, Entry *table, u32 root, int isDist){
    u32 next = 0, free = 1u << root;
    u8 deep[1 << LIT_ROOT];
    for (u32 i = 0; i < 1u << root; i++) deep[i] = 0;
    for (u32 d = 1; d <= DEEPEST; d++, next <<= 1)
        for (u32 i = 0; i < n; i++) if (len[i] == d) code[i] = (u16)mirrored(next++, d);
    for (u32 i = 0; i < n; i++) if (len[i] > root){
        u32 at = code[i] & ((1u << root) - 1); if (len[i] - root > deep[at]) deep[at] = (u8)(len[i] - root);
    }
    for (u32 i = 0; i < 1u << root; i++) if (deep[i]){
        table[i] = (Entry){ deep[i], (u8)root, (u16)free }; free += 1u << deep[i];
    }
    for (u32 i = 0; i < n; i++){
        Entry e;
        if (isDist) e = (Entry){ (u8)(BASE | distExtra[i]), 0, distBase[i] };
        else if (i < 256) e = (Entry){ LITERAL, 0, (u16)i };
        else if (i == 256) e = (Entry){ END, 0, 0 };
        else e = (Entry){ (u8)(BASE | lengthExtra[i - 257]), 0, lengthBase[i - 257] };
        u32 l = len[i], c = code[i], room = root, at = 0;
        if (l > root){ Entry sub = table[c & ((1u << root) - 1)]; at = sub.val; room = sub.op; c >>= root; l -= root; }
        e.bits = (u8)l;
        for (; c < 1u << room; c += 1u << l) table[at + c] = e;
    }
}

static void put(u32 v, u32 n){
    packHold |= v << packBits; packBits += n;
    while (packBits >= 8){ packed[packedLen++] = (u8)packHold; packHold >>= 8; packBits -= 8; }
}
static u32 rowOf(const u16 *base, u32 n, u32 v){ u32 i = n - 1; while (base[i] > v) i--; return i; }
/* One walk over the text, the symbols counted (`write` 0) or written. */
static void walk(int write, u32 *lits, u32 *dists){
    static u32 last[4096];
    for (u32 i = 0; i < 4096; i++) last[i] = 0;
    for (u32 i = 0; i < RAW;){
        u32 len = 0, dist = 0;
        if (i + 3 <= RAW){
            u32 h = (raw[i] ^ raw[i + 1] << 4 ^ raw[i + 2] << 8) & 4095, was = last[h];
            last[h] = i + 1;
            if (was && i + 1 - was <= WINDOW - 300){
                dist = i + 1 - was;
                while (len < 258 && i + len < RAW && raw[i + len] == raw[was - 1 + len]) len++;
            }
        }
        if (len < 3){
            if (write) put(litCode[raw[i]], litLen[raw[i]]); else lits[raw[i]]++;
            i++; continue;
        }
        u32 l = rowOf(lengthBase, 29, len), d = rowOf(distBase, 30, dist);
        if (write){
            put(litCode[257 + l], litLen[257 + l]); put(len - lengthBase[l], lengthExtra[l]);
            put(distCode[d], distLen[d]); put(dist - distBase[d], distExtra[d]);
        } else { lits[257 + l]++; dists[d]++; }
        i += len;
    }
    if (write){ put(litCode[256], litLen[256]); put(0, 7); }
}
/* A text of words with an index's skew, records repeated and a few stray bytes: what a game's
 * archives hold, short copies most of it. */
static void text(void){
    static u8 words[256][12]; u32 x = 7, at = 0;
#define NEXT (x = x * 1103515245u + 12345u, x >> 16)
    for (u32 w = 0; w < 256; w++) for (u32 k = 0; k < 12; k++) words[w][k] = (u8)('a' + NEXT % 26);
    while (at < RAW){
        u32 kind = NEXT & 15;
        if (kind == 0) for (u32 k = 0; k < 6 && at < RAW; k++) raw[at++] = (u8)NEXT;
        else {
            u32 w = NEXT & 255; w = w * w >> 8; u32 n = 3 + (NEXT & 7);
            for (u32 k = 0; k < n && at < RAW; k++) raw[at++] = words[w][k];
            if (at < RAW) raw[at++] = kind < 4 ? '\n' : ' ';
        }
    }
}
static void setup(void){
    static u32 lits[LITS], dists[DISTS];
    text(); walk(0, lits, dists); lits[256] = 1;
    depths(lits, LITS, litLen); depths(dists, DISTS, distLen);
    tables(litLen, LITS, litCode, litTable, LIT_ROOT, 0);
    tables(distLen, DISTS, distCode, distTable, DIST_ROOT, 1);
    walk(1, 0, 0);
}

static int once;
int main(void){
    if (!once){ setup(); once = 1; }
    Stream s = { packed, packedLen + 8, chunk, CHUNK, CHUNK, 0, 0, WINDOW, 0, 0, window, litTable, distTable,
        LIT_ROOT, DIST_ROOT, 0, 0 };
    u32 sum = 1, total = 0;
    while (!s.done && !s.wrong){
        /* As much as one call may write is unpacked, then summed, and its end kept as the window. */
        fast(&s);
        u32 made = CHUNK - s.outLeft, kept = made < WINDOW ? made : WINDOW;
        const word *words = (const word *)chunk, *tail = (const word *)(chunk + made - kept);
        for (u32 i = 0; i < made >> 2; i++) sum = (sum << 5 | sum >> 27) + words[i];
        for (u32 i = 0; i < kept >> 2; i++) ((word *)window)[i] = tail[i];
        total += made; s.windowHas = kept & ~3u; s.windowNext = kept & (WINDOW - 1) & ~3u;
        s.out = chunk; s.outLeft = CHUNK;
    }
    return s.wrong ? 0xbad : sum ^ total;
}
