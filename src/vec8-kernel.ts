/**
 * Integer dot products for the 8-bit vector blocks (vec8.ts): one query against up to 256 rows per call.
 *
 * JavaScript has no way to reach the processor's vector instructions except WebAssembly. The module below is the whole of
 * it: one function, no imports but the memory. It is written out as bytes so that an install needs no toolchain; this is
 * the text they were assembled from:
 *
 *   (module
 *     (import "m" "m" (memory 1))
 *     (func (export "dots") (param $q i32) (param $v i32) (param $rows i32) (param $width i32) (param $out i32)
 *       (local $i i32) (local $a v128) (local $b v128)
 *       (loop $row
 *         (local.set $a (i32x4.splat (i32.const 0)))
 *         (local.set $b (i32x4.splat (i32.const 0)))
 *         (local.set $i (i32.const 0))
 *         (loop $step                                   ;; 32 values: 4 x 8, added up in $a, $b, $a, $b
 *           ;; $a += dot_i16x8_s(q[i+k .. i+k+8], extend_i8x8_s(v[i+k .. i+k+8]))   k = 0, 16
 *           ;; $b += the same                                                        k = 8, 24
 *           (br_if $step (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 32))) (local.get $width))))
 *         (i32.store (local.get $out) (sum of the lanes of $a + $b))
 *         (local.set $out (i32.add (local.get $out) (i32.const 4)))
 *         (local.set $v (i32.add (local.get $v) (local.get $width)))
 *         (br_if $row (local.tee $rows (i32.sub (local.get $rows) (i32.const 1)))))))
 *
 * `$q` holds int16 values, `$v` int8 rows of `$width` values (a multiple of 32), `$out` int32 sums. The caller keeps
 * |q| * |v| * width below 2^31. An engine without SIMD refuses to compile it; `vec8Kernel()` is then null and vector
 * search takes the native route.
 */

const uleb = (n: number): number[] => {
  const out: number[] = [];
  do { let b = n & 127; n >>>= 7; if (n) b |= 128; out.push(b); } while (n);
  return out;
};
const section = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body];

function moduleBytes(): Uint8Array<ArrayBuffer> {
  const get = (local: number) => [0x20, local], set = (local: number) => [0x21, local], tee = (local: number) => [0x22, local];
  const i32 = (n: number) => [0x41, n], add = 0x6a;
  const [q, v, rows, width, out, i, a, b] = [0, 1, 2, 3, 4, 5, 6, 7];
  /** acc += dot_i16x8_s(load(q + 2i + 2k), load8x8_s(v + i + k)) */
  const step = (k: number, acc: number) => [
    ...get(acc),
    ...get(q!), ...get(i!), ...i32(1), 0x74, add, 0xfd, 0x00, 0x02, ...uleb(2 * k),
    ...get(v!), ...get(i!), add, 0xfd, 0x01, 0x00, ...uleb(k),
    0xfd, 0xba, 0x01, 0xfd, 0xae, 0x01, ...set(acc),
  ];
  const lane = (n: number) => [...get(a!), 0xfd, 0x1b, n];
  const zero = [...i32(0), 0xfd, 0x11];
  const code = [
    2, 1, 0x7f, 2, 0x7b,                                                    // locals: i32, two v128
    0x03, 0x40,                                                             // loop $row
    ...zero, ...set(a!), ...zero, ...set(b!), ...i32(0), ...set(i!),
    0x03, 0x40,                                                             // loop $step
    ...step(0, a!), ...step(8, b!), ...step(16, a!), ...step(24, b!),
    ...get(i!), ...i32(32), add, ...tee(i!), ...get(width!), 0x49, 0x0d, 0, 0x0b,
    ...get(a!), ...get(b!), 0xfd, 0xae, 0x01, ...set(a!),
    ...get(out!), ...lane(0), ...lane(1), add, ...lane(2), add, ...lane(3), add, 0x36, 2, 0,
    ...get(out!), ...i32(4), add, ...set(out!),
    ...get(v!), ...get(width!), add, ...set(v!),
    ...get(rows!), ...i32(1), 0x6b, ...tee(rows!), 0x0d, 0, 0x0b,
    0x0b,
  ];
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0]),           // (i32 x 5) -> ()
    ...section(2, [1, 1, 0x6d, 1, 0x6d, 2, 0, 1]),                          // import memory "m" "m"
    ...section(3, [1, 0]),
    ...section(7, [1, 4, 0x64, 0x6f, 0x74, 0x73, 0, 0]),                    // export "dots"
    ...section(10, [1, ...uleb(code.length), ...code]),
  ]);
}

export interface Vec8Kernel {
  /** Make room for rows of `width` values and `queries` queries. The views below are valid until the next call. */
  reserve(width: number, rowsPerBlock: number, queries: number): { query(index: number): Int16Array; rows: Uint8Array };
  /** The dot products of query `index` with the first `count` rows; the view is overwritten by the next call. */
  dots(index: number, count: number): Int32Array;
}

type Dots = (q: number, v: number, rows: number, width: number, out: number) => void;

function build(): Vec8Kernel {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const instance = new WebAssembly.Instance(new WebAssembly.Module(moduleBytes()), { m: { m: memory } });
  const dots = instance.exports.dots as Dots;
  let width = 0, rowsPerBlock = 0, rowsAt = 0, outAt = 0;
  return {
    reserve(w, r, queries) {
      if (w <= 0 || w % 32 !== 0 || r <= 0 || queries <= 0) throw new Error(`vec8 kernel: width ${w}, rows ${r}, queries ${queries}`);
      width = w; rowsPerBlock = r;
      rowsAt = queries * w * 2;
      outAt = rowsAt + r * w;
      const missing = outAt + r * 4 - memory.buffer.byteLength;
      if (missing > 0) memory.grow(Math.ceil(missing / 65536));
      return { query: (index) => new Int16Array(memory.buffer, index * w * 2, w), rows: new Uint8Array(memory.buffer, rowsAt, r * w) };
    },
    dots(index, count) {
      if (count <= 0 || count > rowsPerBlock) throw new Error(`vec8 kernel: ${count} rows of ${rowsPerBlock}`);
      dots(index * width * 2, rowsAt, count, width, outAt);
      return new Int32Array(memory.buffer, outAt, count);
    },
  };
}

/** The largest inputs, both signs, against a plain loop. */
function selfCheck(kernel: Vec8Kernel): boolean {
  const width = 64, rows = 3;
  const views = kernel.reserve(width, rows, 2);
  const v = new Int8Array(views.rows.buffer, views.rows.byteOffset, width * rows);
  for (let i = 0; i < v.length; i++) v[i] = i % 7 === 0 ? -127 : ((i * 37) % 255) - 127;
  for (const index of [0, 1]) {
    const q = views.query(index);
    for (let i = 0; i < width; i++) q[i] = i % 5 === index ? -1023 : ((i * 389) % 2047) - 1023;
    const got = kernel.dots(index, rows);
    for (let r = 0; r < rows; r++) {
      let want = 0;
      for (let i = 0; i < width; i++) want += q[i]! * v[r * width + i]!;
      if (got[r] !== want) return false;
    }
  }
  return true;
}

let cached: Vec8Kernel | null | undefined;

/** The kernel, or null when this engine cannot run it. Compiled and checked once per process. */
export function vec8Kernel(): Vec8Kernel | null {
  if (cached !== undefined) return cached;
  try {
    const kernel = build();
    cached = selfCheck(kernel) ? kernel : null;
  } catch {
    cached = null;
  }
  return cached;
}

/** TEST-ONLY: `null` plays an engine without SIMD; `undefined` forgets the verdict. */
export function setVec8KernelForTests(kernel: Vec8Kernel | null | undefined): void { cached = kernel; }
