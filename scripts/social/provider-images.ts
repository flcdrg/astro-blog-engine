import sharp from "sharp";
import type { MastodonInstanceLimits } from "./provider-mastodon.ts";

async function resolveSocialImagePath(distDir: string, imagePath: string, provider: string): Promise<string> {
  if (!imagePath.startsWith("/")) throw new Error(`${provider} image path is not a deployed asset path`);
  const { realpath, stat } = await import("node:fs/promises");
  const { resolve, sep } = await import("node:path");
  const root = await realpath(distDir);
  const candidate = resolve(root, `.${imagePath}`);
  const resolved = await realpath(candidate);
  if (!resolved.startsWith(`${root}${sep}`)) {
    throw new Error("Image path resolves outside the deployed dist directory");
  }
  const file = await stat(resolved);
  if (!file.isFile()) throw new Error(`${provider} image path is not a file`);
  return resolved;
}

export async function prepareLinkedInImage(distDir: string, imagePath: string): Promise<Buffer> {
  const resolved = await resolveSocialImagePath(distDir, imagePath, "LinkedIn");
  const pixelLimit = 36_152_319;
  const inputPixelLimit = Math.max(pixelLimit, 100_000_000);
  const source = sharp(resolved, { limitInputPixels: inputPixelLimit });
  const metadata = await source.metadata();
  if (!metadata.width || !metadata.height) throw new Error("LinkedIn image has invalid dimensions");

  let width = metadata.width;
  let height = metadata.height;
  if (width * height > pixelLimit) {
    const scale = Math.sqrt(pixelLimit / (width * height));
    width = Math.max(1, Math.floor(width * scale));
    height = Math.max(1, Math.floor(height * scale));
  }

  return sharp(resolved, { limitInputPixels: inputPixelLimit })
    .rotate()
    .resize({ width, height, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#fff" })
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer();
}

export async function prepareMastodonImage(
  distDir: string,
  imagePath: string,
  limits: Pick<MastodonInstanceLimits, "imageSizeLimit" | "imageMatrixLimit">,
): Promise<Buffer> {
  if (!limits.imageSizeLimit || !limits.imageMatrixLimit) {
    throw new Error("Mastodon did not report image size and pixel limits");
  }

  const resolved = await resolveSocialImagePath(distDir, imagePath, "Mastodon");

  const inputPixelLimit = Math.max(limits.imageMatrixLimit, 100_000_000);
  const source = sharp(resolved, { limitInputPixels: inputPixelLimit });
  const metadata = await source.metadata();
  if (!metadata.width || !metadata.height) throw new Error("Mastodon image has invalid dimensions");
  let width = Math.min(metadata.width, Math.floor(Math.sqrt(limits.imageMatrixLimit)));
  let height = Math.min(metadata.height, Math.floor(Math.sqrt(limits.imageMatrixLimit)));
  if (width * height > limits.imageMatrixLimit) {
    const scale = Math.sqrt(limits.imageMatrixLimit / (width * height));
    width = Math.max(1, Math.floor(width * scale));
    height = Math.max(1, Math.floor(height * scale));
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const output = await sharp(resolved, { limitInputPixels: inputPixelLimit })
      .rotate()
      .resize({ width, height, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: Math.max(45, 85 - attempt * 8), mozjpeg: true })
      .toBuffer();
    if (output.byteLength <= limits.imageSizeLimit) return output;
    width = Math.max(1, Math.floor(width * 0.8));
    height = Math.max(1, Math.floor(height * 0.8));
  }
  throw new Error("Mastodon image could not be reduced within the instance upload size limit");
}
