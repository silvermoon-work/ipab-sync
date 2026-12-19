import { createHash } from "node:crypto";

/** ABI §4.1 fixed constants */
export const CODEC_RAW = 0x55;
export const CODEC_DAG_PB = 0x70;
export const CODEC_DAG_CBOR = 0x71;
export const MULTIHASH_SHA2_256 = 0x12;

export const CHUNK_SIZE = 262_144;
export const MAX_CHILDREN_PER_NODE = 174;
export const HAMT_SPLIT_THRESHOLD_BYTES = 262_144;
export const HAMT_FANOUT = 256;
export const HAMT_HASH_TYPE_MURMUR3_X64_64 = 0x22;
export const MAX_BLOCK_BYTES = 2 * 1024 * 1024;
export const MAX_GRAPH_DEPTH = 1024;

const MAX_U64 = (1n << 64n) - 1n;
const MASK_64 = (1n << 64n) - 1n;

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE32_LOOKUP = new Map<string, number>();
for (let i = 0; i < BASE32_ALPHABET.length; i += 1) {
  BASE32_LOOKUP.set(BASE32_ALPHABET[i]!, i);
}

function encodeBase32Lower(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f]!;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]!;
  }
  return out;
}

function decodeBase32Lower(str: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (let i = 0; i < str.length; i += 1) {
    const idx = BASE32_LOOKUP.get(str[i]!);
    if (idx === undefined) {
      throw new Error(`Invalid base32 character in CID: ${str[i]}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

export function encodeVarint(value: bigint): Uint8Array {
  if (value < 0n || value > MAX_U64) {
    throw new Error(`Varint out of U64 range: ${value.toString()}`);
  }
  const bytes: number[] = [];
  let v = value;
  while (true) {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) {
      byte |= 0x80;
    }
    bytes.push(byte);
    if (v === 0n) break;
  }
  return Uint8Array.from(bytes);
}

function checkedAddU64(a: bigint, b: bigint, context: string): bigint {
  const sum = a + b;
  if (sum > MAX_U64) {
    throw new Error(`U64 overflow in ${context}`);
  }
  return sum;
}

export function computeCidBytes(codec: number, data: Uint8Array): Uint8Array {
  const digest = createHash("sha256").update(data).digest();
  const out = new Uint8Array(4 + digest.length);
  out[0] = 0x01; // CIDv1
  out[1] = codec;
  out[2] = MULTIHASH_SHA2_256;
  out[3] = digest.length; // 32
  out.set(digest, 4);
  return out;
}

export function computeCid(codec: number, data: Uint8Array): string {
  return `b${encodeBase32Lower(computeCidBytes(codec, data))}`;
}

export function cidToBytes(cid: string): Uint8Array {
  if (!cid.startsWith("b") || cid.length < 2) {
    throw new Error(`CID must be lowercase base32 multibase ('b' prefix): ${cid}`);
  }
  const bytes = decodeBase32Lower(cid.slice(1));
  if (
    bytes.length !== 36 ||
    bytes[0] !== 0x01 ||
    bytes[2] !== MULTIHASH_SHA2_256 ||
    bytes[3] !== 32
  ) {
    throw new Error(`Unsupported or malformed CIDv1 sha2-256: ${cid}`);
  }
  return bytes;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function compareUtf8Bytes(a: string, b: string): number {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return Buffer.compare(ba, bb);
}

const enum UnixFsType {
  Raw = 0,
  Directory = 1,
  File = 2,
  HamtShard = 5,
}

interface PbLink {
  readonly hash: Uint8Array;
  readonly name: string | null;
  readonly tsize: bigint;
}

interface UnixFsData {
  readonly dataType: UnixFsType;
  readonly data?: Uint8Array;
  readonly filesize?: bigint;
  readonly blocksizes?: readonly bigint[];
  readonly hashType?: bigint;
  readonly fanout?: bigint;
}

function encodeUnixFsData(data: UnixFsData): Uint8Array {
  const parts: Uint8Array[] = [];
  // Field 1: Type (varint, tag 0x08)
  parts.push(Uint8Array.of(0x08), encodeVarint(BigInt(data.dataType)));
  // Field 2: Data (bytes, tag 0x12)
  if (data.data !== undefined) {
    parts.push(Uint8Array.of(0x12), encodeVarint(BigInt(data.data.length)), data.data);
  }
  // Field 3: filesize (varint, tag 0x18)
  if (data.filesize !== undefined) {
    parts.push(Uint8Array.of(0x18), encodeVarint(data.filesize));
  }
  // Field 4: blocksizes (repeated unpacked varint, tag 0x20)
  if (data.blocksizes) {
    for (const bs of data.blocksizes) {
      parts.push(Uint8Array.of(0x20), encodeVarint(bs));
    }
  }
  // Field 5: hashType (varint, tag 0x28)
  if (data.hashType !== undefined) {
    parts.push(Uint8Array.of(0x28), encodeVarint(data.hashType));
  }
  // Field 6: fanout (varint, tag 0x30)
  if (data.fanout !== undefined) {
    parts.push(Uint8Array.of(0x30), encodeVarint(data.fanout));
  }
  return concatBytes(parts);
}

function encodePbNode(links: readonly PbLink[], data: Uint8Array, measureOnly = false): Uint8Array {
  const parts: Uint8Array[] = [];
  // Canonical DAG-PB: Links (field 2) before Data (field 1).
  for (const link of links) {
    const innerParts: Uint8Array[] = [];
    // Field 1: Hash (tag 0x0a)
    innerParts.push(Uint8Array.of(0x0a), encodeVarint(BigInt(link.hash.length)), link.hash);
    // Field 2: Name (tag 0x12)
    if (link.name !== null) {
      const nameBytes = Buffer.from(link.name, "utf8");
      innerParts.push(Uint8Array.of(0x12), encodeVarint(BigInt(nameBytes.length)), nameBytes);
    }
    // Field 3: Tsize (tag 0x18)
    innerParts.push(Uint8Array.of(0x18), encodeVarint(link.tsize));
    const inner = concatBytes(innerParts);
    parts.push(Uint8Array.of(0x12), encodeVarint(BigInt(inner.length)), inner);
  }
  // Field 1: Data (tag 0x0a)
  parts.push(Uint8Array.of(0x0a), encodeVarint(BigInt(data.length)), data);
  const encoded = concatBytes(parts);
  if (!measureOnly && encoded.length > MAX_BLOCK_BYTES) {
    throw new Error(`DAG-PB block size ${encoded.length} exceeds 2 MiB limit`);
  }
  return encoded;
}

export interface EncodedUnixFsFile {
  readonly rootCid: string;
  readonly rootBytes: Uint8Array;
  readonly filesize: bigint;
  readonly tsize: bigint;
  readonly blocks: ReadonlyMap<string, Uint8Array>;
}

interface FileChildMeta {
  readonly cid: string;
  readonly logicalSize: bigint;
  readonly tsize: bigint;
}

function buildFileParentNode(children: readonly FileChildMeta[]): {
  cid: string;
  bytes: Uint8Array;
  meta: FileChildMeta;
} {
  const links: PbLink[] = [];
  const blocksizes: bigint[] = [];
  let filesize = 0n;
  let childTsizeSum = 0n;

  for (const child of children) {
    filesize = checkedAddU64(filesize, child.logicalSize, "file filesize");
    childTsizeSum = checkedAddU64(childTsizeSum, child.tsize, "file child tsize");
    blocksizes.push(child.logicalSize);
    links.push({
      hash: cidToBytes(child.cid),
      name: "",
      tsize: child.tsize,
    });
  }

  const data = encodeUnixFsData({
    dataType: UnixFsType.File,
    filesize,
    blocksizes,
  });
  const bytes = encodePbNode(links, data);
  const cid = computeCid(CODEC_DAG_PB, bytes);
  const tsize = checkedAddU64(BigInt(bytes.length), childTsizeSum, "file node tsize");
  return {
    cid,
    bytes,
    meta: { cid, logicalSize: filesize, tsize },
  };
}

/**
 * Encode bytes into a canonical ABI §4.1 UnixFS v1 file DAG.
 * Always wraps at least one File layer (never reduces single leaf to raw CID — avoids ISS-001).
 */
export function encodeUnixFsFile(content: Uint8Array): EncodedUnixFsFile {
  const blocks = new Map<string, Uint8Array>();
  let level: FileChildMeta[] = [];

  for (let offset = 0; offset < content.length; offset += CHUNK_SIZE) {
    const chunk = content.subarray(offset, Math.min(offset + CHUNK_SIZE, content.length));
    const cid = computeCid(CODEC_RAW, chunk);
    blocks.set(cid, chunk);
    const len = BigInt(chunk.length);
    level.push({ cid, logicalSize: len, tsize: len });
  }

  if (level.length === 0) {
    const empty = buildFileParentNode([]);
    blocks.set(empty.cid, empty.bytes);
    return {
      rootCid: empty.cid,
      rootBytes: empty.bytes,
      filesize: 0n,
      tsize: empty.meta.tsize,
      blocks,
    };
  }

  let rootBytes: Uint8Array = new Uint8Array();
  while (true) {
    const nextLevel: FileChildMeta[] = [];
    for (let i = 0; i < level.length; i += MAX_CHILDREN_PER_NODE) {
      const group = level.slice(i, i + MAX_CHILDREN_PER_NODE);
      const node = buildFileParentNode(group);
      if (level.length <= MAX_CHILDREN_PER_NODE) {
        rootBytes = node.bytes;
      }
      blocks.set(node.cid, node.bytes);
      nextLevel.push(node.meta);
    }
    level = nextLevel;
    if (level.length === 1) {
      const root = level[0]!;
      return {
        rootCid: root.cid,
        rootBytes,
        filesize: root.logicalSize,
        tsize: root.tsize,
        blocks,
      };
    }
  }
}

export function validatePathSegment(name: string): void {
  const bytes = Buffer.from(name, "utf8");
  if (bytes.length === 0 || bytes.length > 255) {
    throw new Error(`Invalid path segment length: "${name}"`);
  }
  if (name === "." || name === "..") {
    throw new Error(`Forbidden dot segment: "${name}"`);
  }
  if (/\p{Surrogate}/u.test(name) || name.normalize("NFC") !== name) {
    throw new Error(`Path segment must be NFC normalized: "${name}"`);
  }
  for (let i = 0; i < name.length; i += 1) {
    const cp = name.charCodeAt(i);
    if (name[i] === "/" || name[i] === "\\" || cp < 0x20 || cp === 0x7f) {
      throw new Error(`Forbidden character in path segment: "${name}"`);
    }
  }
}

function rotl64(x: bigint, r: bigint): bigint {
  return ((x << r) | (x >> (64n - r))) & MASK_64;
}

function fmix64(k: bigint): bigint {
  k ^= k >> 33n;
  k = (k * 0xff51afd7ed558ccdn) & MASK_64;
  k ^= k >> 33n;
  k = (k * 0xc4ceb9fe1a85ec53n) & MASK_64;
  k ^= k >> 33n;
  return k;
}

function readU64LE(buf: Uint8Array, offset: number): bigint {
  let out = 0n;
  for (let i = 0; i < 8; i += 1) {
    out |= BigInt(buf[offset + i]!) << BigInt(i * 8);
  }
  return out;
}

/**
 * Exact 8-byte `murmur3-x64-64` hash prefix matching `ipab-kernel` UnixFS HAMTShard (ABI §4.1).
 */
export function murmur3X64_64(nameBytes: Uint8Array): Uint8Array {
  const C1 = 0x87c37b91114253d5n;
  const C2 = 0x4cf5ad432745937fn;

  let h1 = 0n;
  let h2 = 0n;
  const nblocks = Math.floor(nameBytes.length / 16);

  for (let i = 0; i < nblocks; i += 1) {
    const base = i * 16;
    let k1 = readU64LE(nameBytes, base);
    let k2 = readU64LE(nameBytes, base + 8);

    k1 = (rotl64((k1 * C1) & MASK_64, 31n) * C2) & MASK_64;
    h1 ^= k1;
    h1 = (((rotl64(h1, 27n) + h2) & MASK_64) * 5n + 0x52dce729n) & MASK_64;

    k2 = (rotl64((k2 * C2) & MASK_64, 33n) * C1) & MASK_64;
    h2 ^= k2;
    h2 = (((rotl64(h2, 31n) + h1) & MASK_64) * 5n + 0x38495ab5n) & MASK_64;
  }

  const tailOffset = nblocks * 16;
  const tailLen = nameBytes.length - tailOffset;
  let k1 = 0n;
  let k2 = 0n;
  for (let idx = 0; idx < tailLen; idx += 1) {
    const b = BigInt(nameBytes[tailOffset + idx]!);
    if (idx < 8) {
      k1 |= b << BigInt(idx * 8);
    } else {
      k2 |= b << BigInt((idx - 8) * 8);
    }
  }
  if (tailLen > 8) {
    k2 = (rotl64((k2 * C2) & MASK_64, 33n) * C1) & MASK_64;
    h2 ^= k2;
  }
  if (tailLen > 0) {
    k1 = (rotl64((k1 * C1) & MASK_64, 31n) * C2) & MASK_64;
    h1 ^= k1;
  }

  const len = BigInt(nameBytes.length);
  h1 ^= len;
  h2 ^= len;
  h1 = (h1 + h2) & MASK_64;
  h2 = (h2 + h1) & MASK_64;
  h1 = fmix64(h1);
  h2 = fmix64(h2);
  h1 = (h1 + h2) & MASK_64;

  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i += 1) {
    out[7 - i] = Number((h1 >> BigInt(i * 8)) & 0xffn);
  }
  return out;
}

function encodeHamtBitfield(occupiedBuckets: readonly number[]): Uint8Array {
  const full = new Uint8Array(32);
  for (const b of occupiedBuckets) {
    const byteIdx = 31 - Math.floor(b / 8);
    const bitIdx = b % 8;
    full[byteIdx] = full[byteIdx]! | (1 << bitIdx);
  }
  let firstNonZero = 0;
  while (firstNonZero < 32 && full[firstNonZero] === 0) {
    firstNonZero += 1;
  }
  return full.subarray(firstNonZero);
}

export interface DirEntryInput {
  readonly name: string;
  readonly cid: string;
  readonly tsize: bigint;
}

export interface EncodedUnixFsDirectory {
  readonly rootCid: string;
  readonly rootBytes: Uint8Array;
  readonly tsize: bigint;
  readonly flatBlockBytes: number;
  readonly layout: "directory" | "hamt-shard";
  readonly blocks: ReadonlyMap<string, Uint8Array>;
}

function buildHamtNode(
  items: ReadonlyArray<{ readonly entry: DirEntryInput; readonly hash: Uint8Array }>,
  depth: number,
  blocks: Map<string, Uint8Array>,
): { cid: string; bytes: Uint8Array; tsize: bigint } {
  if (depth >= 8) {
    throw new Error("HAMTShard exceeded 8-byte murmur3-x64-64 hash depth");
  }

  const buckets = new Map<
    number,
    Array<{ readonly entry: DirEntryInput; readonly hash: Uint8Array }>
  >();
  for (const item of items) {
    const bucketIdx = item.hash[depth]!;
    let list = buckets.get(bucketIdx);
    if (!list) {
      list = [];
      buckets.set(bucketIdx, list);
    }
    list.push(item);
  }

  const sortedBucketIds = [...buckets.keys()].sort((a, b) => a - b);
  const bitfield = encodeHamtBitfield(sortedBucketIds);
  const links: PbLink[] = [];
  let childTsizeSum = 0n;

  for (const bucketIdx of sortedBucketIds) {
    const hex = bucketIdx.toString(16).toUpperCase().padStart(2, "0");
    const bucketItems = buckets.get(bucketIdx)!;
    if (bucketItems.length === 1) {
      const { entry } = bucketItems[0]!;
      childTsizeSum = checkedAddU64(childTsizeSum, entry.tsize, "HAMT leaf tsize");
      links.push({
        hash: cidToBytes(entry.cid),
        name: `${hex}${entry.name}`,
        tsize: entry.tsize,
      });
    } else {
      const sub = buildHamtNode(bucketItems, depth + 1, blocks);
      childTsizeSum = checkedAddU64(childTsizeSum, sub.tsize, "HAMT sub-shard tsize");
      links.push({
        hash: cidToBytes(sub.cid),
        name: hex,
        tsize: sub.tsize,
      });
    }
  }

  const data = encodeUnixFsData({
    dataType: UnixFsType.HamtShard,
    data: bitfield,
    hashType: BigInt(HAMT_HASH_TYPE_MURMUR3_X64_64),
    fanout: BigInt(HAMT_FANOUT),
  });
  const bytes = encodePbNode(links, data);
  const cid = computeCid(CODEC_DAG_PB, bytes);
  const tsize = checkedAddU64(BigInt(bytes.length), childTsizeSum, "HAMT node tsize");
  blocks.set(cid, bytes);
  return { cid, bytes, tsize };
}

/**
 * Encode logical directory entries into a canonical ABI §4.1 flat Directory (<= 256 KiB)
 * or HAMTShard (> 256 KiB).
 */
export function encodeUnixFsDirectory(
  entries: readonly DirEntryInput[],
): EncodedUnixFsDirectory {
  const sorted = [...entries];
  for (const entry of sorted) {
    validatePathSegment(entry.name);
  }
  sorted.sort((a, b) => compareUtf8Bytes(a.name, b.name));
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i - 1]!.name === sorted[i]!.name) {
      throw new Error(`Duplicate directory entry: "${sorted[i]!.name}"`);
    }
  }

  const links: PbLink[] = [];
  let childTsizeSum = 0n;
  for (const entry of sorted) {
    childTsizeSum = checkedAddU64(childTsizeSum, entry.tsize, "directory child tsize");
    links.push({
      hash: cidToBytes(entry.cid),
      name: entry.name,
      tsize: entry.tsize,
    });
  }
  const flatData = encodeUnixFsData({ dataType: UnixFsType.Directory });
  // The hypothetical flat form is not a stored block when sharding.
  const flatBytes = encodePbNode(links, flatData, true);
  const flatBlockBytes = flatBytes.length;

  if (flatBlockBytes <= HAMT_SPLIT_THRESHOLD_BYTES) {
    const rootCid = computeCid(CODEC_DAG_PB, flatBytes);
    const tsize = checkedAddU64(BigInt(flatBlockBytes), childTsizeSum, "directory tsize");
    const blocks = new Map<string, Uint8Array>([[rootCid, flatBytes]]);
    return {
      rootCid,
      rootBytes: flatBytes,
      tsize,
      flatBlockBytes,
      layout: "directory",
      blocks,
    };
  }

  const hashed = sorted.map((entry) => ({
    entry,
    hash: murmur3X64_64(Buffer.from(entry.name, "utf8")),
  }));
  const blocks = new Map<string, Uint8Array>();
  const root = buildHamtNode(hashed, 0, blocks);
  return {
    rootCid: root.cid,
    rootBytes: root.bytes,
    tsize: root.tsize,
    flatBlockBytes,
    layout: "hamt-shard",
    blocks,
  };
}

/**
 * Encode canonical DAG-CBOR CARv1 header `{ roots: [rootCid], version: 1 }`.
 * Key order follows RFC 8949 / DAG-CBOR canonical map sorting ("roots" len 5 before "version" len 7).
 */
export function encodeCarV1Header(rootCid: string): Uint8Array {
  const cidBytes = cidToBytes(rootCid);
  const taggedLink = new Uint8Array(1 + cidBytes.length);
  taggedLink[0] = 0x00; // Multibase identity prefix required by DAG-CBOR tag 42
  taggedLink.set(cidBytes, 1);

  const rootsKey = Buffer.from("roots", "utf8");
  const versionKey = Buffer.from("version", "utf8");

  return concatBytes([
    Uint8Array.of(0xa2), // CBOR map(2)
    Uint8Array.of(0x60 + rootsKey.length), // text(5) "roots"
    rootsKey,
    Uint8Array.of(0x81), // array(1)
    Uint8Array.of(0xd8, 0x2a), // tag(42)
    Uint8Array.of(0x58, taggedLink.length), // bytes(37)
    taggedLink,
    Uint8Array.of(0x60 + versionKey.length), // text(7) "version"
    versionKey,
    Uint8Array.of(0x01), // unsigned(1)
  ]);
}

/**
 * Encode a single-root CARv1 archive from a root CID and block map.
 */
export function encodeCarV1(
  rootCid: string,
  blocks: ReadonlyMap<string, Uint8Array>,
): Uint8Array {
  const header = encodeCarV1Header(rootCid);
  const parts: Uint8Array[] = [encodeVarint(BigInt(header.length)), header];

  // Emit root block first if present, then remaining blocks in deterministic CID order.
  const orderedCids: string[] = [];
  if (blocks.has(rootCid)) {
    orderedCids.push(rootCid);
  }
  const rest = [...blocks.keys()].filter((c) => c !== rootCid).sort();
  orderedCids.push(...rest);

  for (const cid of orderedCids) {
    const data = blocks.get(cid)!;
    const cidBytes = cidToBytes(cid);
    const sectionLen = BigInt(cidBytes.length + data.length);
    parts.push(encodeVarint(sectionLen), cidBytes, data);
  }
  return concatBytes(parts);
}

/**
 * Encode a nested in-memory directory tree of files into a canonical ABI §4.1 UnixFS DAG.
 * Keys in `files` are relative paths like `".bundle.yaml"`, `"entry.mjs"`, `"sub/file.txt"`.
 */
export interface EncodedTreeDag {
  readonly rootCid: string;
  readonly tsize: bigint;
  readonly blocks: ReadonlyMap<string, Uint8Array>;
}

interface DirBuilderNode {
  readonly files: Map<string, Uint8Array>;
  readonly dirs: Map<string, DirBuilderNode>;
}

function createDirBuilder(): DirBuilderNode {
  return { files: new Map(), dirs: new Map() };
}

export function encodeFilesToUnixFsDag(
  files: ReadonlyMap<string, Uint8Array>,
): EncodedTreeDag {
  const root = createDirBuilder();

  for (const [rawPath, content] of files) {
    const trimmed = rawPath.replace(/^\/+/, "");
    if (!trimmed) {
      throw new Error("Empty file path in UnixFS tree");
    }
    const segments = trimmed.split("/");
    if (segments.length > MAX_GRAPH_DEPTH) {
      throw new Error(`Path depth exceeds ${MAX_GRAPH_DEPTH}: "${rawPath}"`);
    }
    let current = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      validatePathSegment(seg);
      if (current.files.has(seg)) {
        throw new Error(`Path collision between file and directory at "${seg}"`);
      }
      let next = current.dirs.get(seg);
      if (!next) {
        next = createDirBuilder();
        current.dirs.set(seg, next);
      }
      current = next;
    }
    const leaf = segments[segments.length - 1]!;
    validatePathSegment(leaf);
    if (current.dirs.has(leaf) || current.files.has(leaf)) {
      throw new Error(`Duplicate or colliding path "${rawPath}"`);
    }
    current.files.set(leaf, content);
  }

  const allBlocks = new Map<string, Uint8Array>();

  function buildDir(node: DirBuilderNode, depth: number): { cid: string; tsize: bigint } {
    if (depth > MAX_GRAPH_DEPTH) {
      throw new Error(`Physical directory depth exceeded ${MAX_GRAPH_DEPTH}`);
    }
    const entries: DirEntryInput[] = [];
    for (const [name, content] of node.files) {
      const encodedFile = encodeUnixFsFile(content);
      for (const [cid, bytes] of encodedFile.blocks) {
        allBlocks.set(cid, bytes);
      }
      entries.push({ name, cid: encodedFile.rootCid, tsize: encodedFile.tsize });
    }
    for (const [name, childDir] of node.dirs) {
      const built = buildDir(childDir, depth + 1);
      entries.push({ name, cid: built.cid, tsize: built.tsize });
    }
    const encodedDir = encodeUnixFsDirectory(entries);
    for (const [cid, bytes] of encodedDir.blocks) {
      allBlocks.set(cid, bytes);
    }
    return { cid: encodedDir.rootCid, tsize: encodedDir.tsize };
  }

  const builtRoot = buildDir(root, 0);
  return {
    rootCid: builtRoot.cid,
    tsize: builtRoot.tsize,
    blocks: allBlocks,
  };
}

/**
 * Exact 5-field Sync App Bundle manifest (ABI §4.1 + M2 packaging policy: NO host extensions).
 */
export interface SyncBundleManifest {
  readonly title: string;
  readonly description: string;
  readonly entry: string;
  readonly type: string;
  readonly preview: string;
}

const FORBIDDEN_BUNDLE_PATH_CHARS = /[:%*?"<>|#]/;

function validateBundleRelativePath(field: string, value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Bundle manifest "${field}" must be a non-empty relative path`);
  }
  if (value.startsWith("/") || value.endsWith("/") || value.length > 1024) {
    throw new Error(`Invalid bundle relative path for "${field}": "${value}"`);
  }
  if (FORBIDDEN_BUNDLE_PATH_CHARS.test(value)) {
    throw new Error(`Forbidden character in bundle path "${field}": "${value}"`);
  }
  const segments = value.split("/");
  for (const seg of segments) {
    validatePathSegment(seg);
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      throw new Error(`Bundle path segment cannot end with dot or space: "${seg}"`);
    }
  }
}

export function renderBundleManifestYaml(manifest: SyncBundleManifest): string {
  const keys = Object.keys(manifest);
  const expected = ["title", "description", "entry", "type", "preview"];
  if (
    keys.length !== expected.length ||
    !expected.every((k) => Object.hasOwn(manifest, k))
  ) {
    throw new Error(
      "Bundle manifest must contain exactly the 5 ABI fields: title, description, entry, type, preview",
    );
  }
  if (typeof manifest.title !== "string" || manifest.title.trim().length === 0) {
    throw new Error("Bundle manifest title must be a non-blank string");
  }
  if (typeof manifest.description !== "string") {
    throw new Error("Bundle manifest description must be a string");
  }
  validateBundleRelativePath("entry", manifest.entry);
  validateBundleRelativePath("type", manifest.type);
  validateBundleRelativePath("preview", manifest.preview);

  const paths = [manifest.entry, manifest.type, manifest.preview, ".bundle.yaml", ".bundle-ignore"]
    .map(path => path.toLowerCase());
  for (const [i, path] of paths.entries()) {
    if (paths.some((other, j) => i !== j && (other === path || other.startsWith(`${path}/`)))) {
      throw new Error("Bundle paths must not collide or be ancestors");
    }
  }
  if (/\p{Surrogate}/u.test(manifest.title) || /\p{Surrogate}/u.test(manifest.description)) {
    throw new Error("Invalid Unicode in Bundle manifest");
  }
  const yaml = [
    `title: ${JSON.stringify(manifest.title)}`,
    `description: ${JSON.stringify(manifest.description)}`,
    `entry: ${JSON.stringify(manifest.entry)}`,
    `type: ${JSON.stringify(manifest.type)}`,
    `preview: ${JSON.stringify(manifest.preview)}`,
    "",
  ].join("\n");
  if (Buffer.byteLength(yaml) > 65536) throw new Error("Bundle manifest exceeds 64 KiB");
  return yaml;
}

function encodeCborText(str: string): Uint8Array {
  const bytes = Buffer.from(str, "utf8");
  const len = bytes.length;
  if (len < 24) {
    return concatBytes([Uint8Array.of(0x60 + len), bytes]);
  }
  if (len < 256) {
    return concatBytes([Uint8Array.of(0x78, len), bytes]);
  }
  if (len < 65536) {
    return concatBytes([Uint8Array.of(0x79, (len >> 8) & 0xff, len & 0xff), bytes]);
  }
  throw new Error("CBOR text string exceeds 65535 bytes");
}

/**
 * Compute canonical ABI §4.1 Bundle Type Identifier (`tid`) for a schema-less pure type `{ contentType }`.
 * Vector check: `application/json` -> `bafyreih6dqouekbhhaxm6vzlueav7k3dw37mxjmhsybbn5qzgv37mq57am`.
 */
export function computePureTypeTid(contentType: string): string {
  const cbor = concatBytes([
    Uint8Array.of(0xa1), // map(1)
    encodeCborText("contentType"),
    encodeCborText(contentType),
  ]);
  return computeCid(CODEC_DAG_CBOR, cbor);
}

export interface BuiltBundleCar {
  readonly rootCid: string;
  readonly manifestCid: string;
  readonly carBytes: Uint8Array;
  readonly blocks: ReadonlyMap<string, Uint8Array>;
}

/**
 * Package a self-contained Sync App Bundle into a canonical ABI §4.1 CARv1 archive.
 */
export function buildSyncBundleCar(
  manifest: SyncBundleManifest,
  packageFiles: ReadonlyMap<string, Uint8Array>,
): BuiltBundleCar {
  for (const field of ["entry", "type", "preview"] as const) {
    const relPath = manifest[field];
    if (!packageFiles.has(relPath)) {
      throw new Error(`Bundle manifest references missing file "${relPath}" for "${field}"`);
    }
  }
  if (packageFiles.has(".bundle.yaml")) {
    throw new Error("Do not include .bundle.yaml in packageFiles; it is generated canonically");
  }

  const manifestYamlBytes = Buffer.from(renderBundleManifestYaml(manifest), "utf8");
  const manifestFile = encodeUnixFsFile(manifestYamlBytes);

  const allFiles = new Map<string, Uint8Array>(packageFiles);
  allFiles.set(".bundle.yaml", manifestYamlBytes);

  const dag = encodeFilesToUnixFsDag(allFiles);
  const carBytes = encodeCarV1(dag.rootCid, dag.blocks);

  return {
    rootCid: dag.rootCid,
    manifestCid: manifestFile.rootCid,
    carBytes,
    blocks: dag.blocks,
  };
}
