import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const EXT_BY_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
};

function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw && typeof raw === "object" && raw.type === "Buffer" && Array.isArray(raw.data)) {
    return Buffer.from(raw.data);
  }
  return Buffer.alloc(0);
}

/**
 * Convert images captured by `image(...)` inside the Bun REPL child into
 * OpenCode v2 native file content blocks (`{ type: "file", uri, mime, name }`),
 * matching OpenCode's ReadTool media format.
 */
export function finalizeCapturedImages(capturedImages: any[], { outputDir }: { outputDir?: string } = {}) {
  const blocks = [];
  const notes = [];
  const savedPaths = [];

  for (const captured of capturedImages) {
    const buf = toBuffer(captured.bytes);
    const mimeType = captured.mimeType || "image/png";
    if (buf.length === 0) {
      notes.push("Skipped an empty image passed to image().");
      continue;
    }
    if (buf.length > MAX_IMAGE_BYTES) {
      const mb = (buf.length / (1024 * 1024)).toFixed(1);
      notes.push(`Skipped image (${mb} MiB exceeds OpenCode's 20 MiB limit).`);
      continue;
    }

    let sourceName = captured.sourcePath;
    if (!sourceName && outputDir) {
      try {
        mkdirSync(outputDir, { recursive: true });
        const ext = EXT_BY_MIME[mimeType] ?? "png";
        const filePath = join(outputDir, `image-${randomUUID()}.${ext}`);
        writeFileSync(filePath, buf);
        sourceName = filePath;
        savedPaths.push(filePath);
      } catch {
        sourceName = "inline-image";
      }
    }
    const label = sourceName || "inline-image";
    blocks.push(
      { type: "text", text: `Image attached: ${label}` },
      {
        type: "file",
        uri: `data:${mimeType};base64,${buf.toString("base64")}`,
        mime: mimeType,
        name: label,
      },
    );
  }

  return {
    blocks,
    notes,
    savedPaths,
    imageCount: blocks.length / 2,
  };
}
