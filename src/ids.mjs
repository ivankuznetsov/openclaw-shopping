import { createHash, randomBytes as cryptoRandomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_ULID_TIME = 0xffffffffffff;

function encodeTime(ms) {
  let out = "";
  let v = BigInt(ms);
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[Number(v & 31n)] + out;
    v >>= 5n;
  }
  return out;
}

function encodeRandom(value) {
  let out = "";
  let v = value;
  for (let i = 0; i < 16; i++) {
    out = ALPHABET[Number(v & 31n)] + out;
    v >>= 5n;
  }
  return out;
}

function bytesToBigInt(buf) {
  let v = 0n;
  for (const b of buf) v = (v << 8n) | BigInt(b);
  return v & ((1n << 80n) - 1n);
}

export function isUlid(str) {
  return typeof str === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(str);
}

export function createIdGenerator({ now, random, seed } = {}) {
  const nowFn = now || (() => Date.now());
  let counter = 0;
  let lastTime = -1;
  let lastRandom = 0n;
  function nextRandom() {
    if (seed !== undefined && seed !== null && seed !== "") {
      const digest = createHash("sha256").update(`${seed}-${counter++}`).digest();
      return bytesToBigInt(digest.subarray(0, 10));
    }
    if (random) {
      const buf = random();
      return bytesToBigInt(Buffer.from(buf).subarray(0, 10));
    }
    return bytesToBigInt(cryptoRandomBytes(10));
  }
  return function generateId() {
    const rawNow = nowFn();
    let t = typeof rawNow === "string" ? Date.parse(rawNow) : rawNow;
    if (!Number.isFinite(t) || t < 0 || t > MAX_ULID_TIME) t = Date.now();
    t = Math.floor(t);
    let rand;
    if (t <= lastTime) {
      t = lastTime;
      rand = lastRandom + 1n;
      if (rand >= 1n << 80n) {
        t = lastTime + 1;
        if (t > MAX_ULID_TIME) throw new RangeError("ULID timestamp overflow");
        rand = nextRandom();
      }
    } else {
      rand = nextRandom();
    }
    lastTime = t;
    lastRandom = rand;
    return encodeTime(t) + encodeRandom(rand);
  };
}

const defaultGen = createIdGenerator();
export function generateUlid() {
  return defaultGen();
}
