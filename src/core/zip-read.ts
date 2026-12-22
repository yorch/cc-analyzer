/**
 * Reading a zip's entries, without the `unzip` command: `export --force` looks
 * inside an archive before replacing it. Only plain archives are read (no zip64,
 * no encryption); anything else is `undefined`, which callers treat as "not ours".
 */

import { readSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const END_SIZE = 22;
const MAX_COMMENT = 0xffff;

export interface ZipEntry {
  name: string;
  /** The entry's content; throws when it is damaged or in an unknown format. */
  read(): Buffer;
}

function readAt(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buffer, done, length - done, offset + done);
    if (n === 0) throw new Error("unexpected end of zip");
    done += n;
  }
  return buffer;
}

/** The entries of the zip open at `fd`, or undefined when it is not one we can read. */
export function zipEntries(fd: number, size: number): ZipEntry[] | undefined {
  if (size < END_SIZE) return undefined;
  const tailStart = Math.max(0, size - END_SIZE - MAX_COMMENT);
  const tail = readAt(fd, tailStart, size - tailStart);
  let end = tail.length - END_SIZE;
  while (
    end >= 0 &&
    !(
      tail.readUInt32LE(end) === END_OF_DIRECTORY &&
      end + END_SIZE + tail.readUInt16LE(end + 20) === tail.length
    )
  )
    end--;
  if (end < 0) return undefined;

  const count = tail.readUInt16LE(end + 10);
  const directorySize = tail.readUInt32LE(end + 12);
  const directoryStart = tail.readUInt32LE(end + 16);
  // Also false for zip64, whose real values live elsewhere.
  if (directoryStart + directorySize !== tailStart + end) return undefined;

  const directory = readAt(fd, directoryStart, directorySize);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > directory.length || directory.readUInt32LE(at) !== DIRECTORY_ENTRY)
      return undefined;
    const method = directory.readUInt16LE(at + 10);
    const packed = directory.readUInt32LE(at + 20);
    const unpacked = directory.readUInt32LE(at + 24);
    const nameLength = directory.readUInt16LE(at + 28);
    const local = directory.readUInt32LE(at + 42);
    const name = directory.toString("utf-8", at + 46, at + 46 + nameLength);
    entries.push({
      name,
      read() {
        const header = readAt(fd, local, 30);
        if (header.readUInt32LE(0) !== LOCAL_ENTRY) throw new Error("damaged zip entry");
        const start = local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
        if (start + packed > size) throw new Error("damaged zip entry");
        const data = readAt(fd, start, packed);
        if (method === 0) return data;
        if (method !== 8) throw new Error("unknown zip compression");
        // Bounded by the declared size, so a bomb fails instead of filling memory.
        return inflateRawSync(data, { maxOutputLength: Math.max(1, unpacked) });
      },
    });
    at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
  }
  return at === directory.length ? entries : undefined;
}
