import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ProcessImageOptions, ProcessImageResult } from "./vendor/pi-codemode/image-process.ts";

export type SupportedImageMimeType =
	| "image/png"
	| "image/jpeg"
	| "image/gif"
	| "image/webp"
	| "image/bmp";

const IMAGE_EXTENSIONS: Record<SupportedImageMimeType, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/bmp": ".bmp",
};

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export interface CapturedImage {
	bytes: Buffer;
	mimeType: SupportedImageMimeType;
	sourcePath?: string;
}

export type ImageProcessor = (
	bytes: Uint8Array,
	mimeType: string,
	options?: ProcessImageOptions,
) => Promise<ProcessImageResult>;

export interface FinalizeImageOptions {
	outputDir: string;
	autoResizeImages?: boolean;
	resizeOptions?: ProcessImageOptions["resizeOptions"];
	processImage?: ImageProcessor;
}

export interface FinalizedImagesResult {
	contentBlocks: Array<TextContent | ImageContent>;
	savedImages: string[];
	imageCount: number;
}

/** Save original bytes once per cell, then prepare inline previews via Pi's synced `processImage`. */
export async function finalizeCapturedImages(
	images: readonly CapturedImage[],
	options: FinalizeImageOptions,
): Promise<FinalizedImagesResult> {
	if (images.length === 0) {
		return { contentBlocks: [], savedImages: [], imageCount: 0 };
	}

	const savedByDigest = new Map<string, string>();
	let ensuredOutputDir = false;
	async function originalLabel({ bytes, mimeType, sourcePath }: CapturedImage): Promise<string> {
		const kind = `${mimeType}, ${formatBytes(bytes.length)}`;
		if (sourcePath) return `[Image: ${sourcePath} (${kind})]`;

		const digest = createHash("sha256").update(bytes).digest("hex");
		let path = savedByDigest.get(digest);
		if (!path) {
			try {
				if (!ensuredOutputDir) {
					await mkdir(options.outputDir, { recursive: true });
					ensuredOutputDir = true;
				}
				path = join(options.outputDir, `pi-repl-image-${randomUUID()}${IMAGE_EXTENSIONS[mimeType]}`);
				await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
				savedByDigest.set(digest, path);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				return `[Image (${kind}) could not be saved: ${reason}]`;
			}
		}
		return `[Image saved to ${path} (${kind})]`;
	}

	// Save originals sequentially first so identical bytes deduplicate deterministically.
	const labels: string[] = [];
	for (const captured of images) {
		labels.push(await originalLabel(captured));
	}

	const previews = await Promise.all(
		images.map(async (captured, index) => {
			const notes = [labels[index]];
			if (!options.processImage) {
				return {
					notes,
					image: { type: "image" as const, data: captured.bytes.toString("base64"), mimeType: captured.mimeType },
				};
			}
			try {
				const processed = await options.processImage(captured.bytes, captured.mimeType, {
					autoResizeImages: options.autoResizeImages,
					resizeOptions: options.resizeOptions,
				});
				if (!processed.ok) {
					notes.push(processed.message);
					return { notes };
				}
				notes.push(...processed.hints);
				return { notes, image: { type: "image" as const, data: processed.data, mimeType: processed.mimeType } };
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				notes.push(`[Image omitted: ${reason}]`);
				return { notes };
			}
		}),
	);

	const contentBlocks: Array<TextContent | ImageContent> = [];
	let imageCount = 0;
	for (const { notes, image } of previews) {
		contentBlocks.push({ type: "text", text: notes.join("\n") });
		if (image) {
			contentBlocks.push(image);
			imageCount++;
		}
	}

	return {
		contentBlocks,
		savedImages: [...savedByDigest.values()],
		imageCount,
	};
}
