import multer from "multer";
import { AppError } from "./errorHandler.js";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export const uploadComplaintImage = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      cb(
        new AppError(
          "Invalid image format. Only JPEG, PNG, and WebP images are allowed.",
          400
        )
      );
      return;
    }
    cb(null, true);
  },
});

export function isValidImageBuffer(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return true;
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return true;
  }
  return false;
}

function readUInt16(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

function readUInt32(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function extractJpegExifOrientationAngle(buffer: Buffer): number | undefined {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return undefined;
  }

  let offset = 2;
  while (offset + 4 <= buffer.length && buffer[offset] === 0xff) {
    const marker = buffer[offset + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }

    const segmentLen = buffer.readUInt16BE(offset + 2);
    if (segmentLen < 2 || offset + 2 + segmentLen > buffer.length) break;

    if (
      marker === 0xe1 &&
      segmentLen >= 16 &&
      buffer.subarray(offset + 4, offset + 10).toString("ascii") === "Exif\0\0"
    ) {
      const tiffStart = offset + 10;
      const endianMark = buffer.subarray(tiffStart, tiffStart + 2).toString("ascii");
      if (endianMark !== "II" && endianMark !== "MM") return undefined;
      const littleEndian = endianMark === "II";
      if (tiffStart + 8 > offset + 2 + segmentLen) return undefined;
      const ifd0Offset = readUInt32(buffer, tiffStart + 4, littleEndian);
      const ifd0Pos = tiffStart + ifd0Offset;
      if (ifd0Pos + 2 > offset + 2 + segmentLen) return undefined;
      const entryCount = readUInt16(buffer, ifd0Pos, littleEndian);
      for (let i = 0; i < entryCount; i++) {
        const entryPos = ifd0Pos + 2 + i * 12;
        if (entryPos + 12 > offset + 2 + segmentLen) break;
        const tag = readUInt16(buffer, entryPos, littleEndian);
        if (tag === 0x0112) {
          const orientation = readUInt16(buffer, entryPos + 8, littleEndian);
          if (orientation === 3) return 180;
          if (orientation === 6) return 90;
          if (orientation === 8) return 270;
          return undefined;
        }
      }
      return undefined;
    }

    offset += 2 + segmentLen;
  }
  return undefined;
}

function stripJpegMetadata(buffer: Buffer): Buffer {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return buffer;
  }

  const out: Buffer[] = [buffer.subarray(0, 2)];
  let offset = 2;

  while (offset + 2 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      out.push(buffer.subarray(offset));
      break;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xda || marker === 0xd9) {
      // Start of Scan / EOI: copy rest of image entropy stream untouched
      out.push(buffer.subarray(offset));
      break;
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      out.push(buffer.subarray(offset, offset + 2));
      offset += 2;
      continue;
    }
    if (offset + 4 > buffer.length) {
      out.push(buffer.subarray(offset));
      break;
    }

    const segmentLen = buffer.readUInt16BE(offset + 2);
    const segmentEnd = offset + 2 + segmentLen;
    if (segmentLen < 2 || segmentEnd > buffer.length) {
      out.push(buffer.subarray(offset));
      break;
    }

    // Drop APP1 (EXIF/XMP), APP2..APP15 (ICC/IPTC/etc.), and COM (0xFE) comments
    const isMetadataSegment =
      (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!isMetadataSegment) {
      out.push(buffer.subarray(offset, segmentEnd));
    }
    offset = segmentEnd;
  }

  return Buffer.concat(out);
}

const PNG_METADATA_CHUNKS = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

function stripPngMetadata(buffer: Buffer): Buffer {
  if (buffer.length < 8) return buffer;
  const out: Buffer[] = [buffer.subarray(0, 8)];
  let offset = 8;

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const chunkType = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > buffer.length) {
      out.push(buffer.subarray(offset));
      break;
    }
    if (!PNG_METADATA_CHUNKS.has(chunkType)) {
      out.push(buffer.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
    if (chunkType === "IEND") break;
  }

  return Buffer.concat(out);
}

const WEBP_METADATA_CHUNKS = new Set(["EXIF", "XMP ", "ICCP"]);

function stripWebpMetadata(buffer: Buffer): Buffer {
  if (
    buffer.length < 12 ||
    buffer.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buffer.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return buffer;
  }

  const chunks: Buffer[] = [];
  let offset = 12;

  while (offset + 8 <= buffer.length) {
    const chunkType = buffer.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const paddedSize = chunkSize + (chunkSize % 2);
    const chunkEnd = offset + 8 + paddedSize;
    if (chunkEnd > buffer.length) {
      chunks.push(buffer.subarray(offset));
      break;
    }

    if (!WEBP_METADATA_CHUNKS.has(chunkType)) {
      const slice = Buffer.from(buffer.subarray(offset, chunkEnd));
      // Clear EXIF (bit 3 / 0x08) and XMP (bit 2 / 0x04) & ICCP (bit 5 / 0x20) feature flags in VP8X
      if (chunkType === "VP8X" && slice.length >= 12) {
        slice[8] = slice[8] & ~(0x04 | 0x08 | 0x20);
      }
      chunks.push(slice);
    }

    offset = chunkEnd;
  }

  const payload = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(4 + payload.length, 4);
  header.write("WEBP", 8, "ascii");
  return Buffer.concat([header, payload]);
}

export function sanitizeImageBuffer(buffer: Buffer): {
  buffer: Buffer;
  rotationAngle?: number;
} {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    const rotationAngle = extractJpegExifOrientationAngle(buffer);
    return {
      buffer: stripJpegMetadata(buffer),
      rotationAngle,
    };
  }

  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { buffer: stripPngMetadata(buffer) };
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { buffer: stripWebpMetadata(buffer) };
  }

  return { buffer };
}
