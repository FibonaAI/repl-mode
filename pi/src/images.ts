import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ResizedImage } from "@earendil-works/pi-coding-agent";

export type SupportedImageMimeType =
	| "image/png"
	| "image/jpeg"
	| "image/gif"
	| "image/webp"
	| "image/bmp";

export type InlineImageMimeType = Exclude<SupportedImageMimeType, "image/bmp">;

const IMAGE_EXTENSIONS: Record<InlineImageMimeType, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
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

export interface ImageProcessors {
	convertToPng?: (base64Data: string, mimeType: string) => Promise<{ data: string; mimeType: string } | null>;
	resizeImage?: (inputBytes: Uint8Array, mimeType: string, options?: unknown) => Promise<ResizedImage | null>;
	formatDimensionNote?: (result: ResizedImage) => string | undefined;
}

export interface FinalizeImageOptions {
	outputDir: string;
	autoResizeImages?: boolean;
	blockImages?: boolean;
	resizeOptions?: unknown;
	processors?: ImageProcessors;
	modelId?: string;
	modelSupportsImages?: boolean;
}

export interface FinalizedImagesResult {
	contentBlocks: Array<TextContent | ImageContent>;
	savedImages: string[];
	imageCount: number;
	imageUnsupportedByModel?: string;
}

/**
 * Convert, resize, spill in-memory images to disk, and format tool-result blocks
 * using Pi's native image processors and settings.
 */
export async function finalizeCapturedImages(
	images: readonly CapturedImage[],
	options: FinalizeImageOptions,
): Promise<FinalizedImagesResult> {
	if (images.length === 0) {
		return { contentBlocks: [], savedImages: [], imageCount: 0 };
	}

	if (options.blockImages) {
		return {
			contentBlocks: images.map((img) => ({
				type: "text",
				text: img.sourcePath
					? `[Image omitted by images.blockImages setting: ${img.sourcePath} (${img.mimeType})]`
					: `[Image omitted by images.blockImages setting (${img.mimeType}, ${formatBytes(img.bytes.length)})]`,
			})),
			savedImages: [],
			imageCount: 0,
		};
	}

	const autoResize = options.autoResizeImages ?? true;
	const processors = options.processors;

	type PreparedImage =
		| { omittedText: string }
		| {
				sourcePath?: string;
				finalData: string;
				finalBytes?: Buffer;
				finalMimeType: InlineImageMimeType;
				finalSizeBytes: number;
				hints: string[];
		  };

	const preparedList: PreparedImage[] = await Promise.all(
		images.map(async (captured): Promise<PreparedImage> => {
			let bytes = captured.bytes;
			let mimeType: InlineImageMimeType;
			const hints: string[] = [];

			if (captured.mimeType === "image/bmp") {
				const converted = processors?.convertToPng
					? await processors.convertToPng(bytes.toString("base64"), "image/bmp")
					: null;
				if (!converted) {
					return {
						omittedText: captured.sourcePath
							? `[Image omitted: could not convert ${captured.sourcePath} (image/bmp) to PNG.]`
							: "[Image omitted: could not convert image/bmp to PNG.]",
					};
				}
				bytes = Buffer.from(converted.data, "base64");
				mimeType = "image/png";
				hints.push("[Image converted from image/bmp to image/png.]");
			} else {
				mimeType = captured.mimeType;
			}

			if (autoResize && processors?.resizeImage) {
				const resized = await processors.resizeImage(bytes, mimeType, options.resizeOptions);
				if (!resized) {
					return {
						omittedText: captured.sourcePath
							? `[Image omitted: could not resize ${captured.sourcePath} below the inline image size limit.]`
							: "[Image omitted: could not resize image below the inline image size limit.]",
					};
				}
				const finalMimeType = (
					resized.mimeType in IMAGE_EXTENSIONS ? resized.mimeType : mimeType
				) as InlineImageMimeType;
				const dimNote = processors.formatDimensionNote?.(resized);
				if (dimNote) hints.push(dimNote);
				return {
					sourcePath: captured.sourcePath,
					finalData: resized.data,
					finalMimeType,
					finalSizeBytes: Buffer.byteLength(resized.data, "base64"),
					hints,
				};
			}

			return {
				sourcePath: captured.sourcePath,
				finalData: bytes.toString("base64"),
				finalBytes: bytes,
				finalMimeType: mimeType,
				finalSizeBytes: bytes.length,
				hints,
			};
		}),
	);

	const contentBlocks: Array<TextContent | ImageContent> = [];
	const savedImages: string[] = [];
	const savedByDigest = new Map<string, string>();
	let ensuredOutputDir = false;
	let imageCount = 0;

	for (const prepared of preparedList) {
		if ("omittedText" in prepared) {
			contentBlocks.push({ type: "text", text: prepared.omittedText });
			continue;
		}
		const { sourcePath, finalData, finalMimeType, finalSizeBytes, hints } = prepared;
		const kind = `${finalMimeType}, ${formatBytes(finalSizeBytes)}`;
		let label: string;
		if (sourcePath) {
			label = `[Image: ${sourcePath} (${kind})]`;
		} else {
			const rawBytes = prepared.finalBytes ?? Buffer.from(finalData, "base64");
			const digest = `${finalMimeType}:${createHash("sha256").update(rawBytes).digest("hex")}`;
			let savedPath = savedByDigest.get(digest);
			if (!savedPath) {
				try {
					if (!ensuredOutputDir) {
						mkdirSync(options.outputDir, { recursive: true });
						ensuredOutputDir = true;
					}
					const targetPath = join(
						options.outputDir,
						`pi-repl-image-${randomUUID()}${IMAGE_EXTENSIONS[finalMimeType]}`,
					);
					writeFileSync(targetPath, rawBytes, { mode: 0o600, flag: "wx" });
					savedPath = targetPath;
					savedByDigest.set(digest, savedPath);
					savedImages.push(savedPath);
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					label = `[Image (${kind}) could not be saved: ${reason}]`;
					if (hints.length > 0) label += `\n${hints.join("\n")}`;
					contentBlocks.push({ type: "text", text: label }, { type: "image", data: finalData, mimeType: finalMimeType });
					imageCount++;
					continue;
				}
			}
			label = `[Image saved to ${savedPath} (${kind})]`;
		}

		if (hints.length > 0) label += `\n${hints.join("\n")}`;
		contentBlocks.push({ type: "text", text: label }, { type: "image", data: finalData, mimeType: finalMimeType });
		imageCount++;
	}

	const imageUnsupportedByModel =
		imageCount > 0 && options.modelSupportsImages === false && options.modelId
			? options.modelId
			: undefined;

	return {
		contentBlocks,
		savedImages,
		imageCount,
		...(imageUnsupportedByModel ? { imageUnsupportedByModel } : {}),
	};
}
