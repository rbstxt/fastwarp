// Numbers as text and back, exactly as JavaScript does it. Every number of a text passes here, so both ways avoid
// the general but slow routines: String(x) takes a few steps for whole numbers and short decimals and Raffaello
// Giulietti's Schubfach ("The Schubfach way to render doubles") for the rest; reading takes Daniel Lemire's method
// ("Number Parsing at a Gigabyte per Second"). Both need powers of ten to 128 bits, made from the tables at the end.
// No __int128 here: clang would call a library function for its products that wasm32 does not have.
// `shortest` follows the steps of Drachennest's schubfach.cc (Copyright 2020 Alexander Bolz) and the last part of
// `bwrt_text_number` those of fast_float (Copyright 2021 The fast_float authors), both under the Boost Software
// License 1.0: engine/LICENSES/BSL-1.0.txt.
#include <stdint.h>

typedef struct { uint64_t hi, lo; } u128;

static inline u128 mul64(uint64_t a, uint64_t b) {
    uint64_t al = (uint32_t)a, ah = a >> 32, bl = (uint32_t)b, bh = b >> 32;
    uint64_t ll = al * bl, lh = al * bh, hl = ah * bl, mid = (ll >> 32) + (uint32_t)lh + hl;
    return (u128){ah * bh + (lh >> 32) + (mid >> 32), (mid << 32) | (uint32_t)ll};
}

enum { LOW = -324, HIGH = 324, STEP = 27 };
extern const uint64_t BWRT_POW10[25][2];
extern const uint32_t BWRT_POW10_OFF[41];
static u128 powers[HIGH - LOW + 1];

// The first 128 bits of 10^q, rounded down. The highest bit is set, so 0 means not made yet.
static u128 power(int q) {
    static const uint64_t FIVES[STEP] = {
        1u, 5u, 25u, 125u, 625u, 3125u, 15625u, 78125u, 390625u, 1953125u, 9765625u, 48828125u, 244140625u, 1220703125u,
        6103515625u, 30517578125u, 152587890625u, 762939453125u, 3814697265625u, 19073486328125u, 95367431640625u,
        476837158203125u, 2384185791015625u, 11920928955078125u, 59604644775390625u, 298023223876953125u, 1490116119384765625u,
    };
    uint32_t at = (uint32_t)(q - LOW);
    u128 p = powers[at];
    if (__builtin_expect(p.hi != 0, 1)) return p;
    uint64_t five = FIVES[at % STEP];
    const uint64_t *base = BWRT_POW10[at / STEP];
    u128 a = mul64(base[0], five), b = mul64(base[1], five);
    // hi : mid : low, moved up until its highest bit is set.
    uint64_t mid = a.lo + b.hi, hi = a.hi + (mid < b.hi), low = b.lo;
    if (hi == 0) {
        hi = mid;
        mid = low;
        low = 0;
    }
    int up = __builtin_clzll(hi);
    if (up != 0) {
        hi = hi << up | mid >> (64 - up);
        mid = mid << up | low >> (64 - up);
    }
    p.lo = mid + (BWRT_POW10_OFF[at / 16] >> at % 16 * 2 & 3);
    p.hi = hi + (p.lo < mid);
    return powers[at] = p;
}

typedef struct __attribute__((packed)) { uint64_t v; } any64;
typedef struct __attribute__((packed)) { uint32_t v; } any32;

// Four digits as four UTF-16 units, the first one lowest.
static inline uint64_t four(uint32_t x) {
    uint64_t h = x * 5243u >> 19, two = h | (uint64_t)(x - (uint32_t)h * 100u) << 32;
    uint64_t tens = two * 103 >> 10 & 0x0000000f0000000full;
    return (tens | (two - tens * 10) << 16) + 0x0030003000300030ull;
}

// The last n digits of x, zeros in front included.
static inline void put(uint16_t *to, uint64_t x, uint32_t n) {
    while (n > 8) {
        uint64_t rest = x / 100000000u;
        uint32_t part = (uint32_t)(x - rest * 100000000u), high = part / 10000u;
        ((any64 *)(to + n - 4))->v = four(part - high * 10000u);
        ((any64 *)(to + n - 8))->v = four(high);
        x = rest;
        n -= 8;
    }
    uint32_t y = (uint32_t)x;
    if (n > 4) {
        uint32_t high = y / 10000u;
        ((any64 *)(to + n - 4))->v = four(y - high * 10000u);
        y = high;
        n -= 4;
    }
    uint64_t word = four(y) >> (4 - n) * 16;
    if (n == 4) ((any64 *)to)->v = word;
    else {
        if (n & 2) {
            ((any32 *)to)->v = (uint32_t)word;
            word >>= 32;
            to += 2;
        }
        if (n & 1) *to = (uint16_t)word;
    }
}

// A number below 10000 without zeros in front; returns its length. Writes four units.
static inline uint32_t put_small(uint16_t *to, uint32_t x) {
    uint64_t word = four(x);
    uint32_t zeros = (uint32_t)__builtin_ctzll((word ^ 0x0030003000300030ull) | 1ull << 48) >> 4;
    ((any64 *)to)->v = word >> zeros * 16;
    return 4 - zeros;
}

static const uint64_t TENS[20] = {
    1u, 10u, 100u, 1000u, 10000u, 100000u, 1000000u, 10000000u, 100000000u, 1000000000u, 10000000000u, 100000000000u,
    1000000000000u, 10000000000000u, 100000000000000u, 1000000000000000u, 10000000000000000u, 100000000000000000u,
    1000000000000000000u, 10000000000000000000u,
};

static inline uint32_t digits_of(uint64_t x) {
    // 1233 / 4096 is a little more than log10(2).
    uint32_t n = (uint32_t)(64 - __builtin_clzll(x | 1)) * 1233 >> 12;
    return n + (x >= TENS[n]) + (x == 0);
}

// The whole part of a product of three words that has two words behind the point; its lowest bit says whether there
// is more behind it.
static inline uint64_t to_odd(uint64_t whole, uint64_t part) { return whole | (part > 1); }

// The shortest digits that read back as c * 2^q (the nearest ones if there are several), times 10^k.
static uint64_t shortest(uint64_t c, int q, int closer, int *k_out) {
    int even = !(c & 1), k = (q * 1262611 - (closer ? 524031 : 0)) >> 22, h = q + (-k * 1741647 >> 19) + 1;
    u128 g = power(-k);
    if (-k < 0 || -k > 55) {
        g.lo++;
        g.hi += g.lo == 0;
    }
    // g times 4c * 2^h, and the same with 4c - 2 (or - 1) and 4c + 2 by a subtraction and an addition.
    u128 x = mul64(g.lo, 4 * c << h), y = mul64(g.hi, 4 * c << h);
    uint64_t p0 = x.lo, p1 = y.lo + x.hi, p2 = y.hi + (p1 < x.hi);
    int by = h + 1 - closer;
    uint64_t d0 = g.lo << by, d1 = g.hi << by | g.lo >> (64 - by), d2 = g.hi >> (64 - by);
    uint64_t borrow = p0 < d0, l1 = p1 - d1, l2 = p2 - d2 - (p1 < d1) - (l1 < borrow);
    uint64_t lower = to_odd(l2, l1 - borrow) + !even, v = to_odd(p2, p1), s = v / 4;
    d0 = g.lo << (h + 1), d1 = g.hi << (h + 1) | g.lo >> (63 - h), d2 = g.hi >> (63 - h);
    uint64_t carry = p0 + d0 < d0, u1 = p1 + d1, u2 = p2 + d2 + (u1 < d1);
    u2 += u1 + carry < carry;
    uint64_t upper = to_odd(u2, u1 + carry) - !even;
    if (s >= 10) {
        uint64_t t = s / 10;
        int down = lower <= 40 * t, up = 40 * t + 40 <= upper;
        if (down != up) {
            *k_out = k + 1;
            return t + up;
        }
    }
    *k_out = k;
    int down = lower <= 4 * s, up = 4 * s + 4 <= upper;
    if (down != up) return s + up;
    return s + (v > 4 * s + 2 || (v == 4 * s + 2 && (s & 1)));
}

// String(x) for a finite x that is not 0, into `to`, which has room for 32 units. Returns the length.
uint64_t bwrt_number_text(uint64_t bits, uint64_t at) {
    uint16_t *start = (uint16_t *)(uintptr_t)at, *to = start;
    if (bits >> 63) *to++ = '-';
    bits &= ~0ull >> 1;
    double x;
    __builtin_memcpy(&x, &bits, 8);
    uint64_t whole, part;
    uint32_t places;
    if (x < 1e15) {
        // Below 2^63, where the signed conversions are one instruction each.
        whole = (uint64_t)(int64_t)x;
        if ((double)(int64_t)whole == x) {
            uint32_t n;
            if (whole < 10000) n = put_small(to, (uint32_t)whole);
            else put(to, whole, n = digits_of(whole));
            return (uint64_t)(to + n - start);
        }
        // A decimal of at most 15 digits that reads back as x is the shortest one without its last zeros.
        if (x >= 1e-6 && x < 1e12) {
            uint64_t m = (uint64_t)(int64_t)(x * 1000.0 + 0.5);
            if ((double)(int64_t)m / 1000.0 == x) {
                whole = m / 1000u;
                part = m - whole * 1000u;
                places = 3;
                goto decimal;
            }
        }
    }
    {
        int k, e = (int)(bits >> 52);
        uint64_t f = bits & 0xfffffffffffffull;
        uint64_t d = e ? shortest(f | 1ull << 52, e - 1075, f == 0 && e > 1, &k) : shortest(f, -1074, 0, &k);
        // Times the inverse of 10 (of 5, then a turn by one bit) a multiple of ten gets small, any other number big.
        for (;;) {
            uint64_t r = d * 0xcccccccccccccccdull;
            r = r >> 1 | r << 63;
            if (r > ~0ull / 10) break;
            d = r;
            k++;
        }
        int n = (int)digits_of(d), point = n + k;
        if (k >= 0 && point <= 21) {
            put(to, d, (uint32_t)n);
            for (to += n; k > 0; k--) *to++ = '0';
            return (uint64_t)(to - start);
        }
        if (point > 0 && point <= 21) {
            whole = d / TENS[-k];
            part = d - whole * TENS[-k];
            places = (uint32_t)-k;
            put(to, whole, (uint32_t)point);
            to += point;
            *to = '.';
            put(to + 1, part, places);
            return (uint64_t)(to + 1 + places - start);
        }
        if (point > -6 && point <= 0) {
            ((any64 *)to)->v = 0x00300030002e0030ull;
            ((any64 *)(to + 4))->v = 0x0030003000300030ull;
            to += 2 - point;
            put(to, d, (uint32_t)n);
            return (uint64_t)(to + n - start);
        }
        // 1.234e+56: the digits one place further on, then the first of them moved before the point.
        put(to + 1, d, (uint32_t)n);
        to[0] = to[1];
        if (n > 1) {
            to[1] = '.';
            to += n + 1;
        } else to++;
        int away = point - 1;
        to[0] = 'e';
        to[1] = away < 0 ? '-' : '+';
        to += 2;
        uint32_t a = (uint32_t)(away < 0 ? -away : away), an = digits_of(a);
        put(to, a, an);
        return (uint64_t)(to + an - start);
    }
decimal:
    {
        uint32_t n;
        if (whole < 10000) n = put_small(to, (uint32_t)whole);
        else put(to, whole, n = digits_of(whole));
        to += n;
        uint64_t word = four((uint32_t)part * 10u);
        to[0] = '.';
        ((any64 *)(to + 1))->v = word;
        places = 4 - (uint32_t)(__builtin_clzll(word ^ 0x0030003000300030ull) >> 4);
        return (uint64_t)(to + 1 + places - start);
    }
}

// The number of a plain decimal text of n units (a sign, digits with a point, an exponent), as its bits. The bits of a
// NaN mean that it is something else, or one that the general reader has to decide.
uint64_t bwrt_text_number(uint64_t at, uint64_t n) {
    const uint64_t other = 0x7ff8000000000000ull;
    const uint16_t *s = (const uint16_t *)(uintptr_t)at, *end = s + n;
    if (n == 0 || n > 400) return other;
    uint64_t sign = 0, m = 0;
    if (*s > '9') return other;
    if (*s == '-' || *s == '+') sign = (uint64_t)(*s++ == '-') << 63;
    const uint16_t *first = s;
    uint32_t c;
    while (s < end && (c = (uint32_t)*s - '0') < 10) m = m * 10 + c, s++;
    int count = (int)(s - first), e = 0;
    if (s < end && *s == '.') {
        const uint16_t *point = ++s;
        while (s < end && (c = (uint32_t)*s - '0') < 10) m = m * 10 + c, s++;
        e = (int)(point - s);
        count -= e;
    }
    if (count == 0) return other;
    if (count > 19) {
        // Zeros in front are no digits of the number. Of the others 19 fit; more only move the point if they are zeros.
        const uint16_t *z = first;
        while (z < s && (*z == '0' || *z == '.')) count -= *z++ == '0';
        if (count > 19) {
            int past = 0, left = 19;
            m = 0;
            for (; z < s; z++) {
                if (*z == '.') continue;
                c = (uint32_t)*z - '0';
                if (left > 0) m = m * 10 + c, left--;
                else if (c != 0) return other;
                else past++;
            }
            e += past;
        }
    }
    if (s < end) {
        if ((*s | 32) != 'e' || ++s == end) return other;
        int minus = *s == '-', more = 0;
        if (minus || *s == '+') s++;
        if (s == end || end - s > 5) return other;
        for (; s < end; s++) {
            if ((c = (uint32_t)*s - '0') >= 10) return other;
            more = more * 10 + (int)c;
        }
        e += minus ? -more : more;
    }
    if (m == 0) return sign;
    double x;
    uint64_t bits;
    if (m <= 1ull << 53 && e >= -22 && e <= 22) {
        static const double P[23] = {1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22};
        x = e < 0 ? (double)(int64_t)m / P[-e] : (double)(int64_t)m * P[e];
        __builtin_memcpy(&bits, &x, 8);
        return bits | sign;
    }
    // Far from the largest and the smallest numbers there is no overflow and no lost precision to mind.
    if (e < -300 || e > 280) return other;
    int up = __builtin_clzll(m);
    uint64_t w = m << up;
    u128 g = power(e);
    if (e < 0) {
        g.lo++;
        g.hi += g.lo == 0;
    }
    u128 p = mul64(w, g.hi);
    if ((p.hi & 0x1ff) == 0x1ff) {
        uint64_t more = mul64(w, g.lo).hi;
        p.lo += more;
        p.hi += p.lo < more;
        // Still not known on which side of a boundary it lies.
        if (p.lo == ~0ull) return other;
    }
    int high = (int)(p.hi >> 63), shift = high + 9;
    uint64_t r = p.hi >> shift;
    int two = (((152170 + 65536) * e) >> 16) + 63 + high - up + 1023;
    // An exact half goes to the even one.
    if (p.lo <= 1 && e >= -4 && e <= 23 && (r & 3) == 1 && r << shift == p.hi) r &= ~1ull;
    r = (r + (r & 1)) >> 1;
    if (r >= 2ull << 52) {
        r = 1ull << 52;
        two++;
    }
    return sign | (uint64_t)two << 52 | (r & 0xfffffffffffffull);
}

// Made by engine/tools/pow10.mjs, which says what they hold.
const uint64_t BWRT_POW10[25][2] = {
    {0xcf42894a5dce35eau, 0x52064cac828675b9u}, {0xa76c582338ed2621u, 0xaf2af2b80af6f24eu}, {0x873e4f75e2224e68u, 0x5a7744a6e804a291u},
    {0xda7f5bf590966848u, 0xaf39a475506a899eu}, {0xb080392cc4349decu, 0xbd8d794d96aacfb3u}, {0x8e938662882af53eu, 0x547eb47b7282ee9cu},
    {0xe65829b3046b0afau, 0x0cb4a5a3112a5112u}, {0xba121a4650e4ddebu, 0x92f34d62616ce413u}, {0x964e858c91ba2655u, 0x3a6a07f8d510f86fu},
    {0xf2d56790ab41c2a2u, 0xfae27299423fb9c3u}, {0xc428d05aa4751e4cu, 0xaa97e14c3c26b886u}, {0x9e74d1b791e07e48u, 0x775ea264cf55347du},
    {0x8000000000000000u, 0x0000000000000000u}, {0xcecb8f27f4200f3au, 0x0000000000000000u}, {0xa70c3c40a64e6c51u, 0x999090b65f67d924u},
    {0x86f0ac99b4e8dafdu, 0x69a028bb3ded71a3u}, {0xda01ee641a708de9u, 0xe80e6f4820cc9495u}, {0xb01ae745b101e9e4u, 0x5ec05dcff72e7f8fu},
    {0x8e41ade9fbebc27du, 0x14588f13be847307u}, {0xe5d3ef282a242e81u, 0x8f1668c8a86da5fau}, {0xb9a74a0637ce2ee1u, 0x6d953e2bd7173692u},
    {0x95f83d0a1fb69cd9u, 0x4abdaf101564f98eu}, {0xf24a01a73cf2dccfu, 0xbc633b39673c8cecu}, {0xc3b8358109e84f07u, 0x0a862f80ec4700c8u},
    {0x9e19db92b4e31ba9u, 0x6c07a2c26a8346d1u}
};
const uint32_t BWRT_POW10_OFF[41] = {
    0x1501000u, 0x4145050u, 0x50001400u, 0x94454100u, 0x69565555u, 0x54454411u, 0x54105540u, 0x59652555u, 0x51041551u, 0x44105400u,
    0x54010404u, 0x1004001u, 0x0u, 0x95540000u, 0x59551556u, 0x5040116u, 0x40010000u, 0x11505155u, 0x54515544u, 0x45105519u,
    0x45u, 0x0u, 0x0u, 0x0u, 0x0u, 0x55559000u, 0x5969965au, 0x55545550u, 0x15050155u, 0x51454551u,
    0x10555u, 0x11010u, 0x55515541u, 0x44554545u, 0x44415050u, 0x1541u, 0x10000u, 0x40040000u, 0x0u, 0x0u,
    0x0u
};
