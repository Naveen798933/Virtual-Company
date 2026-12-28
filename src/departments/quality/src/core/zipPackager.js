import zlib from 'node:zlib';
import { normalizeRelativePath } from '../contracts.js';

const SENSITIVE_ARCHIVE_PATTERNS = [
  /(^|\/)\.env(\..+)?$/i,
  /\.(pem|key|pfx|p12|keystore)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i
];

export function isSensitiveArchivePath(relPath) {
  return SENSITIVE_ARCHIVE_PATTERNS.some(re => re.test(relPath));
}

export function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Zero-dependency PKZIP archive builder with Zip-Slip protection & sensitive-file exclusion.
 * @param {Array<{ path: string, content: string|Buffer }>} files
 * @param {Object} [options]
 * @param {boolean} [options.excludeSensitive=true]
 */
export function buildZipBuffer(files, options = {}) {
  const excludeSensitive = options.excludeSensitive !== false;
  const maxBytes = options.maxTotalBytes || 200 * 1024 * 1024;
  const entries = [];
  const excluded = [];
  let offset = 0;
  let totalBytes = 0;

  for (const file of files) {
    const cleanPath = normalizeRelativePath(file.path);
    if (excludeSensitive && isSensitiveArchivePath(cleanPath)) {
      excluded.push(cleanPath);
      continue;
    }
    const nameBuf = Buffer.from(cleanPath, 'utf8');
    const raw = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content ?? '', 'utf8');
    totalBytes += raw.length;
    if (totalBytes > maxBytes) {
      throw new Error(`Archive exceeds maximum uncompressed limit (${maxBytes} bytes)`);
    }

    const compressed = zlib.deflateRawSync(raw);
    const sum = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const chunk = Buffer.concat([local, nameBuf, compressed]);
    entries.push({ cleanPath, nameBuf, rawSize: raw.length, compSize: compressed.length, sum, offset, chunk });
    offset += chunk.length;
  }

  const centralChunks = [];
  let centralSize = 0;
  for (const e of entries) {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(e.sum, 16);
    cd.writeUInt32LE(e.compSize, 20);
    cd.writeUInt32LE(e.rawSize, 24);
    cd.writeUInt16LE(e.nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((0o100644 * 65536) >>> 0, 38);
    cd.writeUInt32LE(e.offset, 42);

    const c = Buffer.concat([cd, e.nameBuf]);
    centralChunks.push(c);
    centralSize += c.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return {
    buffer: Buffer.concat([...entries.map(e => e.chunk), ...centralChunks, eocd]),
    includedFiles: entries.map(e => e.cleanPath),
    excludedFiles: excluded,
    uncompressedBytes: totalBytes
  };
}
