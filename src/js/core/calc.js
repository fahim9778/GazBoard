/*
 * The calculator's arithmetic (the card itself is ui/calculator.js).
 *
 * A wrong answer in front of a class is worse than no calculator, so this does
 * not lean on the computer's own numbers, where 0.1 + 0.2 is 0.30000000000000004.
 * Everything + − × ÷, whole powers, percent and factorials can reach is worked
 * out exactly, as a fraction of two whole numbers of any length. Only what has
 * no exact answer (√2, sin 20°, π) falls back to ordinary numbers, and such an
 * answer says so: it is marked inexact, and shown with ≈.
 *
 * A sum is a list of keys: '7', '.', '+', 'sin(', 'π' ... and an earlier answer,
 * { v: value, s: 'how it reads' }, which keeps its exact value.
 */

export class CalcError extends Error { constructor(code) { super(code); this.code = code; } }
const fail = (code) => { throw new CalcError(code); };

/* ---- numbers: { n, d } exact (BigInt, d > 0, lowest terms) or { f } inexact ---- */
const abs = (a) => (a < 0n ? -a : a);
const gcd = (a, b) => { a = abs(a); b = abs(b); while (b) [a, b] = [b, a % b]; return a; };
const LONGEST = 10n ** 330n;                       // past this an exact number is only slow
const big = (v) => abs(v) > LONGEST;
export function exact(n, d = 1n) {
  if (d === 0n) fail('zero');
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d) || 1n;
  n /= g; d /= g;
  if (big(n) || big(d)) return inexact(ratio(n, d));
  return { n, d };
}
export function inexact(f) {
  if (Number.isNaN(f)) fail('real');
  if (!Number.isFinite(f)) fail('big');
  return { f };
}
/** n / d as an ordinary number, without either overflowing on the way. */
function ratio(n, d) {
  const shift = Math.max(0, abs(n).toString().length - 300, d.toString().length - 300);
  if (!shift) return Number(n) / Number(d);
  const k = 10n ** BigInt(shift);
  const dn = d / k;
  return dn === 0n ? (n < 0n ? -Infinity : Infinity) : Number(n / k) / Number(dn);
}
const isExact = (a) => a.n !== undefined;
const num = (a) => (isExact(a) ? ratio(a.n, a.d) : a.f);
const isZero = (a) => (isExact(a) ? a.n === 0n : a.f === 0);
const isWhole = (a) => isExact(a) && a.d === 1n;
const neg = (a) => (isExact(a) ? { n: -a.n, d: a.d } : { f: -a.f });

function add(a, b) {
  if (isExact(a) && isExact(b)) return exact(a.n * b.d + b.n * a.d, a.d * b.d);
  const x = num(a), y = num(b), r = x + y;
  // two inexact numbers meant to be equal leave dust behind when taken apart: √2 × √2 − 2 is 0
  return Math.abs(r) < 1e-14 * Math.max(Math.abs(x), Math.abs(y)) ? { f: 0 } : inexact(r);
}
const sub = (a, b) => add(a, neg(b));
function mul(a, b) {
  if (isExact(a) && isExact(b)) return exact(a.n * b.n, a.d * b.d);
  if (isZero(a) || isZero(b)) return exact(0n);
  return inexact(num(a) * num(b));
}
function div(a, b) {
  if (isZero(b)) fail('zero');
  if (isExact(a) && isExact(b)) return exact(a.n * b.d, a.d * b.n);
  return inexact(num(a) / num(b));
}
/** The whole k-th root of v, or null when it has none. */
function wholeRoot(v, k) {
  if (v < 0n) return null;
  if (v < 2n) return v;
  let x = 1n << BigInt(Math.ceil(v.toString(2).length / k));
  const K = BigInt(k);
  for (;;) { const y = ((K - 1n) * x + v / x ** (K - 1n)) / K; if (y >= x) break; x = y; }
  return x ** K === v ? x : null;
}
function root(a, k = 2) {
  if (isExact(a)) {
    const minus = a.n < 0n;
    if (minus && k % 2 === 0) fail('real');
    const n = wholeRoot(abs(a.n), k), d = wholeRoot(a.d, k);
    if (n !== null && d !== null) return exact(minus ? -n : n, d);
  }
  const x = num(a);
  if (x < 0 && k % 2 === 0) fail('real');
  return inexact(k === 2 ? Math.sqrt(x) : Math.sign(x) * Math.pow(Math.abs(x), 1 / k));
}
function pow(a, b) {
  if (isZero(b)) { if (isZero(a)) fail('undefined'); return exact(1n); }
  if (isZero(a)) { if (num(b) < 0) fail('zero'); return exact(0n); }
  if (isExact(a) && isExact(b)) {
    if (b.d === 1n) {
      const e = abs(b.n);
      const size = Math.max(abs(a.n).toString().length, a.d.toString().length);
      if (e <= 4096n && size * Number(e) <= 1400) {
        const n = a.n ** e, d = a.d ** e;
        return b.n < 0n ? exact(d, n) : exact(n, d);
      }
    } else if (b.d <= 64n && abs(b.n) <= 64n) {
      const r = root(a, Number(b.d));              // 8^(2/3): the root first, then the power
      if (isExact(r)) return pow(r, exact(b.n));
    }
  }
  const x = num(a), y = num(b);
  if (x < 0 && isExact(b) && b.d % 2n === 1n) return inexact((b.n % 2n ? -1 : 1) * Math.pow(-x, y));
  return inexact(Math.pow(x, y));
}
function factorial(a) {
  if (!isWhole(a) || a.n < 0n) fail('factorial');
  if (a.n > 170n) fail('big');
  let r = 1n;
  for (let i = 2n; i <= a.n; i++) r *= i;
  return exact(r);
}

/* Angles. In degrees the ones every class knows come out exact: sin 30° is 1/2, tan 90° is undefined. */
const HALF = { n: 1n, d: 2n }, ONE = { n: 1n, d: 1n }, ZERO = { n: 0n, d: 1n };
const dust = (f) => (Math.abs(f) < 1e-15 ? 0 : f);
function sinDeg(a) {
  if (!isExact(a)) return inexact(dust(Math.sin((num(a) % 360) * Math.PI / 180)));
  const full = 360n * a.d;
  let n = ((a.n % full) + full) % full;            // 0 up to 360, exactly
  let sign = 1n;
  if (n >= 180n * a.d) { n -= 180n * a.d; sign = -1n; }
  if (n > 90n * a.d) n = 180n * a.d - n;           // 0 up to 90
  const known = n === 0n ? ZERO : n === 30n * a.d ? HALF : n === 90n * a.d ? ONE : null;
  if (known) return exact(sign * known.n, known.d);
  return inexact(Number(sign) * Math.sin(ratio(n, a.d) * Math.PI / 180));
}
const cosDeg = (a) => sinDeg(add(a, exact(90n)));
function tanDeg(a) {
  const c = cosDeg(a);
  if (isZero(c)) fail('undefined');
  if (isExact(a)) {
    const r = ((a.n % (180n * a.d)) + 180n * a.d) % (180n * a.d);
    if (r === 45n * a.d) return exact(1n);
    if (r === 135n * a.d) return exact(-1n);
  }
  return div(sinDeg(a), c);
}
function trig(name, a, deg) {
  if (deg) return name === 'sin' ? sinDeg(a) : name === 'cos' ? cosDeg(a) : tanDeg(a);
  if (isZero(a)) return name === 'cos' ? exact(1n) : exact(0n);
  const x = num(a), c = dust(Math.cos(x));
  if (name === 'cos') return inexact(c);
  if (name === 'sin') return inexact(dust(Math.sin(x)));
  if (c === 0) fail('undefined');
  return inexact(dust(Math.tan(x)));
}
const ANGLES = { asin: [[-1, -90], [-0.5, -30], [0, 0], [0.5, 30], [1, 90]], acos: [[-1, 180], [-0.5, 120], [0, 90], [0.5, 60], [1, 0]], atan: [[-1, -45], [0, 0], [1, 45]] };
function inverse(name, a, deg) {
  const x = num(a);
  if (name !== 'atan' && Math.abs(x) > 1) fail('real');
  if (deg && isExact(a)) { const hit = ANGLES[name].find(([v]) => v === x); if (hit) return exact(BigInt(hit[1])); }
  if (!deg && isExact(a) && ((name !== 'acos' && x === 0) || (name === 'acos' && x === 1))) return exact(0n);
  return inexact(Math[name](x) * (deg ? 180 / Math.PI : 1));
}
function log(a, ten) {
  const x = num(a);
  if (x <= 0) fail('log');
  if (isExact(a)) {
    if (a.n === a.d) return exact(0n);
    if (ten) {
      const s = a.d === 1n ? a.n.toString() : a.n === 1n ? a.d.toString() : '';
      if (/^10*$/.test(s)) return exact(BigInt(s.length - 1) * (a.d === 1n ? 1n : -1n));
    }
  }
  return inexact(ten ? Math.log10(x) : Math.log(x));
}

/* ---- reading a sum ---- */
const FUNCS = {
  'sin(': (a, o) => trig('sin', a, o.deg), 'cos(': (a, o) => trig('cos', a, o.deg), 'tan(': (a, o) => trig('tan', a, o.deg),
  'sin⁻¹(': (a, o) => inverse('asin', a, o.deg), 'cos⁻¹(': (a, o) => inverse('acos', a, o.deg), 'tan⁻¹(': (a, o) => inverse('atan', a, o.deg),
  'ln(': (a) => log(a, false), 'log(': (a) => log(a, true), '√(': (a) => root(a, 2), '(': (a) => a
};
export const OPENERS = Object.keys(FUNCS);
const DIGIT = /^[0-9.]$/;

/** Digits and points joined into numbers. */
function parts(keys) {
  const out = [];
  for (const k of keys) {
    const last = out[out.length - 1];
    if (typeof k === 'string' && DIGIT.test(k)) {
      if (last && last.num !== undefined) last.num += k; else out.push({ num: k });
    } else out.push(typeof k === 'string' ? { op: k } : { val: k.v });
  }
  return out;
}
function decimal(s) {
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) fail('sum');
  const [i, f = ''] = s.split('.');
  return exact(BigInt((i || '0') + f), 10n ** BigInt(f.length));
}

/**
 * Work a sum out. Throws CalcError with a code: 'sum' (not finished, or makes no sense), 'zero'
 * (divided by nought), 'real' (√ of a negative), 'log', 'factorial', 'undefined' (tan 90°, 0^0), 'big'.
 * Brackets left open at the end are taken as closed.
 */
export function evaluate(keys, { deg = true } = {}) {
  const list = parts(keys), o = { deg };
  let i = 0;
  const op = () => (list[i] ? list[i].op : undefined);
  const starts = () => { const p = list[i]; return !!p && (p.num !== undefined || p.val !== undefined || p.op === 'π' || p.op === 'e' || !!FUNCS[p.op]); };

  const sum = () => {
    let a = product();
    while (op() === '+' || op() === '−') {
      const plus = list[i++].op === '+';
      const from = i, b = product();
      // "200 + 10%" means ten per cent OF the 200, as on every calculator with a % key
      const share = list[i - 1].op === '%' && i - from >= 2 && alone(from, i - 1);
      const step = share ? mul(a, b) : b;
      a = plus ? add(a, step) : sub(a, step);
    }
    return a;
  };
  // is what stands before a % one single thing (10% or (5+5)%), not a product of its own (2×10%)?
  const alone = (from, to) => {
    let depth = 0;
    for (let j = from; j < to; j++) {
      const k = list[j].op;
      if (FUNCS[k]) depth++;
      else if (k === ')') depth--;
      else if (!depth && (k === '×' || k === '÷')) return false;
      if (!depth && j + 1 < to && (list[j + 1].num !== undefined || list[j + 1].val !== undefined || FUNCS[list[j + 1].op] || list[j + 1].op === 'π' || list[j + 1].op === 'e') && !['−', '^'].includes(k)) return false;
    }
    return true;
  };
  const product = () => {
    let a = signed();
    for (;;) {
      if (op() === '×') { i++; a = mul(a, signed()); }
      else if (op() === '÷') { i++; a = div(a, signed()); }
      else if (starts()) a = mul(a, power());       // 2π, 3(4+5), 2√9
      else return a;
    }
  };
  const signed = () => {
    if (op() === '−') { i++; return neg(signed()); }  // −3² is −9: the power first, then the sign
    if (op() === '+') { i++; return signed(); }
    return power();
  };
  const power = () => {
    const a = tail();
    if (op() === '^') { i++; return pow(a, signed()); } // 2^3^2 is 2^(3^2)
    return a;
  };
  const tail = () => {
    let a = thing();
    for (;;) {
      const k = op();
      if (k === '!') { i++; a = factorial(a); }
      else if (k === '²') { i++; a = pow(a, exact(2n)); }
      else if (k === '%') { i++; a = div(a, exact(100n)); }
      else return a;
    }
  };
  const thing = () => {
    const p = list[i];
    if (!p) fail('sum');
    i++;
    if (p.num !== undefined) return decimal(p.num);
    if (p.val !== undefined) return p.val;
    if (p.op === 'π') return { f: Math.PI };
    if (p.op === 'e') return { f: Math.E };
    const fn = FUNCS[p.op];
    if (!fn) fail('sum');
    const a = sum();
    if (op() === ')') i++; else if (i < list.length) fail('sum');
    return fn(a, o);
  };

  if (!list.length) fail('sum');
  const v = sum();
  if (i < list.length) fail('sum');
  return v;
}

/* ---- writing numbers ---- */
const SUPER = { '-': '⁻', '−': '⁻', 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
export const raised = (s) => [...String(s)].map((c) => SUPER[c] ?? c).join('');
const EXACT_DIGITS = 15, ROUGH_DIGITS = 10;

/** { text, same }: how a value reads, and whether that is the value itself or only close to it. */
export function format(v) {
  if (isExact(v)) {
    // does it end? Only when the bottom of the fraction is made of twos and fives
    let d = v.d, twos = 0, fives = 0;
    while (d % 2n === 0n) { d /= 2n; twos++; }
    while (d % 5n === 0n) { d /= 5n; fives++; }
    if (d === 1n) {
      const places = Math.max(twos, fives);
      const digits = (abs(v.n) * 10n ** BigInt(places) / v.d).toString();
      if (digits.replace(/0+$/, '').length <= EXACT_DIGITS) return { text: written(v.n < 0n, digits, -places), same: true };
    }
    const f = ratio(v.n, v.d);
    return { text: rough(f), same: false };
  }
  // √2 × √2 and ln e come back as 2 and 1 but for the last dust of a computer number: that IS the answer
  const plain = Number(v.f.toPrecision(3));
  return { text: rough(v.f), same: v.f === 0 || Math.abs(v.f - plain) <= 4e-15 * Math.abs(v.f) };
}
function rough(f) {
  const [m, e] = Math.abs(f).toExponential(ROUGH_DIGITS - 1).split('e');
  return written(f < 0, m.replace('.', ''), Number(e) - (ROUGH_DIGITS - 1));
}
/** digits × 10^exp as people write it: 1500, 0.025, and past fifteen places 1.5 × 10²⁰. */
function written(minus, digits, exp) {
  digits = digits.replace(/^0+/, '');
  if (!digits) return '0';
  while (digits.length > 1 && digits.endsWith('0')) { digits = digits.slice(0, -1); exp++; }
  const point = digits.length + exp;               // where the decimal point falls
  let s;
  if (point > 15 || point < -8) s = digits[0] + (digits.length > 1 ? '.' + digits.slice(1) : '') + ' × 10' + raised(String(point - 1));
  else if (exp >= 0) s = digits + '0'.repeat(exp);
  else if (point > 0) s = digits.slice(0, point) + '.' + digits.slice(point);
  else s = '0.' + '0'.repeat(-point) + digits;
  return (minus ? '−' : '') + s;
}

/** The sum as it reads: 12 × 8, 2¹⁰, sin(30°) stays as its keys. Brackets left open are closed. */
export function spell(keys, { close = false } = {}) {
  let s = '', open = 0, prev = null;
  for (let j = 0; j < keys.length; j++) {
    const k = keys[j], text = typeof k === 'string' ? k : k.s;
    const first = prev === null || (typeof prev === 'string' && (['+', '−', '×', '÷', '^'].includes(prev) || OPENERS.includes(prev)));
    if (text === '^') {
      // a plain whole power is written raised; anything longer keeps its ^
      let m = j + 1, p = '';
      if (keys[m] === '−') p += keys[m++];
      while (m < keys.length && typeof keys[m] === 'string' && /^[0-9]$/.test(keys[m])) p += keys[m++];
      const after = keys[m];
      if (/\d/.test(p) && after !== '.' && after !== '^' && after !== '!' && after !== '²' && after !== '%') { s += raised(p); prev = keys[m - 1]; j = m - 1; continue; }
      s += '^';
    } else if (['+', '×', '÷'].includes(text) || (text === '−' && !first)) s += ` ${text} `;
    else s += text;
    if (OPENERS.includes(text)) open++;
    if (text === ')') open--;
    prev = k;
  }
  return close ? s.trimEnd() + ')'.repeat(Math.max(0, open)) : s;
}
