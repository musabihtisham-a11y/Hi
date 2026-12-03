"""Pure-Python stand-in for the slice of `cryptography` that pdfminer uses.

pdfminer only needs AES in CBC mode (no padding) to read encrypted PDFs,
including the common ones that open without a password. The real
`cryptography` package is native code with no browser build here, so this
module provides `Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()`
and `.encryptor()` with the same calls pdfminer makes.
"""

# --- AES core (FIPS-197), table-driven ---------------------------------------

_SBOX = [0] * 256
_INV = [0] * 256


def _build_sbox():
    p = q = 1
    while True:
        # p *= 3 in GF(2^8)
        p = p ^ ((p << 1) & 0xFF) ^ (0x1B if p & 0x80 else 0)
        # q /= 3
        q ^= q << 1
        q ^= q << 2
        q ^= q << 4
        q &= 0xFF
        if q & 0x80:
            q ^= 0x09
        x = q ^ (((q << 1) | (q >> 7)) & 0xFF) ^ (((q << 2) | (q >> 6)) & 0xFF) \
            ^ (((q << 3) | (q >> 5)) & 0xFF) ^ (((q << 4) | (q >> 4)) & 0xFF)
        _SBOX[p] = x ^ 0x63
        if p == 1:
            break
    _SBOX[0] = 0x63
    for i, v in enumerate(_SBOX):
        _INV[v] = i


_build_sbox()


def _xt(a):
    return ((a << 1) ^ 0x1B) & 0xFF if a & 0x80 else a << 1


def _mul(a, b):
    r = 0
    while b:
        if b & 1:
            r ^= a
        a = _xt(a)
        b >>= 1
    return r


def _tables(box, c):
    t0 = []
    for x in range(256):
        s = box[x]
        t0.append((_mul(s, c[0]) << 24) | (_mul(s, c[1]) << 16) | (_mul(s, c[2]) << 8) | _mul(s, c[3]))
    rot = lambda v, n: ((v >> n) | (v << (32 - n))) & 0xFFFFFFFF  # noqa: E731
    return t0, [rot(v, 8) for v in t0], [rot(v, 16) for v in t0], [rot(v, 24) for v in t0]


_TE = _tables(_SBOX, (2, 1, 1, 3))
_TD = _tables(_INV, (14, 9, 13, 11))


def _expand(key):
    nk = len(key) // 4
    if nk not in (4, 6, 8):
        raise ValueError("AES key must be 16, 24 or 32 bytes")
    rounds = nk + 6
    w = [int.from_bytes(key[4 * i:4 * i + 4], "big") for i in range(nk)]
    rcon = 1
    for i in range(nk, 4 * (rounds + 1)):
        t = w[i - 1]
        if i % nk == 0:
            t = ((t << 8) | (t >> 24)) & 0xFFFFFFFF
            t = (_SBOX[t >> 24] << 24) | (_SBOX[(t >> 16) & 255] << 16) | (_SBOX[(t >> 8) & 255] << 8) | _SBOX[t & 255]
            t ^= rcon << 24
            rcon = _xt(rcon)
        elif nk > 6 and i % nk == 4:
            t = (_SBOX[t >> 24] << 24) | (_SBOX[(t >> 16) & 255] << 16) | (_SBOX[(t >> 8) & 255] << 8) | _SBOX[t & 255]
        w.append(w[i - nk] ^ t)
    enc = [w[4 * r:4 * r + 4] for r in range(rounds + 1)]
    # Decryption keys: reverse order, InvMixColumns on the middle rounds.
    d0, d1, d2, d3 = _TD
    dec = [enc[rounds]]
    for r in range(rounds - 1, 0, -1):
        dec.append([d0[_SBOX[k >> 24]] ^ d1[_SBOX[(k >> 16) & 255]] ^ d2[_SBOX[(k >> 8) & 255]] ^ d3[_SBOX[k & 255]]
                    for k in enc[r]])
    dec.append(enc[0])
    return rounds, enc, dec


def _crypt(block, rounds, keys, t, box, inverse):
    t0, t1, t2, t3 = t
    s = [int.from_bytes(block[i:i + 4], "big") ^ keys[0][i // 4] for i in (0, 4, 8, 12)]
    # Column order differs between encryption (shift left) and decryption (shift right).
    o = (1, 2, 3) if not inverse else (3, 2, 1)
    for r in range(1, rounds):
        k = keys[r]
        s = [t0[s[c] >> 24] ^ t1[(s[(c + o[0]) % 4] >> 16) & 255] ^ t2[(s[(c + o[1]) % 4] >> 8) & 255]
             ^ t3[s[(c + o[2]) % 4] & 255] ^ k[c] for c in range(4)]
    k = keys[rounds]
    out = bytearray()
    for c in range(4):
        v = ((box[s[c] >> 24] << 24) | (box[(s[(c + o[0]) % 4] >> 16) & 255] << 16)
             | (box[(s[(c + o[1]) % 4] >> 8) & 255] << 8) | box[s[(c + o[2]) % 4] & 255]) ^ k[c]
        out += v.to_bytes(4, "big")
    return bytes(out)


class _CBC:
    def __init__(self, key, iv, decrypt):
        self._rounds, self._enc, self._dec = _expand(bytes(key))
        self._prev = bytes(iv)
        self._decrypt = decrypt
        self._buf = b""

    def update(self, data):
        data = self._buf + bytes(data)
        n = len(data) - len(data) % 16
        self._buf = data[n:]
        out = bytearray()
        prev = self._prev
        for i in range(0, n, 16):
            block = data[i:i + 16]
            if self._decrypt:
                plain = _crypt(block, self._rounds, self._dec, _TD, _INV, True)
                out += bytes(a ^ b for a, b in zip(plain, prev))
                prev = block
            else:
                mixed = bytes(a ^ b for a, b in zip(block, prev))
                prev = _crypt(mixed, self._rounds, self._enc, _TE, _SBOX, False)
                out += prev
        self._prev = prev
        return bytes(out)

    def finalize(self):
        return b""


# --- the `cryptography` API surface pdfminer touches --------------------------

class _AES:
    def __init__(self, key):
        self.key = key


class _CBCMode:
    def __init__(self, iv):
        self.iv = iv


class Cipher:
    def __init__(self, algorithm, mode, backend=None):
        self._key = algorithm.key
        self._iv = mode.iv

    def decryptor(self):
        return _CBC(self._key, self._iv, True)

    def encryptor(self):
        return _CBC(self._key, self._iv, False)


def default_backend():
    return None


def install():
    """Register this module as `cryptography.hazmat...` in sys.modules."""
    import sys
    import types

    def mod(name, **attrs):
        m = types.ModuleType(name)
        m.__dict__.update(attrs)
        sys.modules[name] = m
        return m

    algorithms = mod("cryptography.hazmat.primitives.ciphers.algorithms", AES=_AES)
    modes = mod("cryptography.hazmat.primitives.ciphers.modes", CBC=_CBCMode)
    ciphers = mod("cryptography.hazmat.primitives.ciphers", Cipher=Cipher, algorithms=algorithms, modes=modes)
    primitives = mod("cryptography.hazmat.primitives", ciphers=ciphers)
    backends = mod("cryptography.hazmat.backends", default_backend=default_backend)
    hazmat = mod("cryptography.hazmat", primitives=primitives, backends=backends)
    mod("cryptography", hazmat=hazmat)
