import type { DateTime } from "luxon";
import { formatAnnouncement } from "../../src/scripts/social/format.ts";
import { parseLinkedInPostUrl, type ManifestPost, type Operation } from "../../src/scripts/social/schema.ts";
import { prepareLinkedInImage, type LinkedInWriter } from "./providers.ts";
import {
  errorMessage, getOperation, isDefinitelyRejected, JournalPersistenceError, mergeMapping,
  operationCompleteMapping, setOperation, type PublishOptions, type PublishPostsInput,
} from "./publish-shared.ts";

function getLinkedInUrl(urn: string): string {
  const url = `https://www.linkedin.com/feed/update/${urn}/`;
  parseLinkedInPostUrl(url);
  return url;
}

export async function publishLinkedInPost(
  input: PublishPostsInput,
  post: ManifestPost,
  writer: LinkedInWriter,
  persist: () => Promise<void>,
  now: DateTime,
  options: PublishOptions,
): Promise<{ url: string; warnings: string[] }> {
  const existing = getOperation(input.state, post.id, "linkedin");
  if (existing?.status === "complete") {
    if (!operationCompleteMapping(input.mappings, post.id, "linkedin", existing)) {
      throw new Error("Completed LinkedIn operation has no durable mapping; manual recovery is required");
    }
    await persist();
    return { url: input.mappings[post.id]!.linkedinUrl!, warnings: [] };
  }
  if (existing?.submittedAt || existing?.status === "uncertain") {
    if (existing.status !== "uncertain") {
      setOperation(input.state, post.id, "linkedin", { ...existing, status: "uncertain" });
      await persist();
    }
    throw new Error("LinkedIn submission outcome is uncertain; check the profile and record its URL manually before retrying");
  }

  const formatted = formatAnnouncement(post, "linkedin");
  let operation: Operation = existing ?? { status: "pending", startedAt: now.toUTC().toISO()! };
  if (post.image && !operation.mediaId) {
    setOperation(input.state, post.id, "linkedin", operation);
    await persist();
    const image = await (options.prepareLinkedInImage ?? prepareLinkedInImage)(input.distDir, post.image.path);
    const uploaded = await writer.uploadImage(image);
    operation = { ...operation, status: "pending", mediaId: uploaded.urn };
    setOperation(input.state, post.id, "linkedin", operation);
    await persist();
  }

  const media = post.image && operation.mediaId
    ? { urn: operation.mediaId, ...(post.image.alt?.trim() ? { alt: post.image.alt } : {}) }
    : undefined;
  if (media && !/^urn:li:image:[A-Za-z0-9_-]+$/.test(media.urn)) {
    throw new Error("LinkedIn publishing journal contains an invalid image ID");
  }
  if (media?.alt && media.alt.length > 4_086) {
    throw new Error("LinkedIn image alt text exceeds 4,086 characters");
  }
  if (media) {
    const attempts = options.mediaPollAttempts ?? 8;
    const intervalMs = options.mediaPollIntervalMs ?? 1_000;
    const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    let available = false;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const image = await writer.getImage(media.urn);
      if (image.status === "AVAILABLE") {
        available = true;
        break;
      }
      if (image.status === "PROCESSING_FAILED") {
        const { mediaId: _mediaId, ...failedOperation } = operation;
        operation = failedOperation;
        setOperation(input.state, post.id, "linkedin", operation);
        await persist();
        throw new Error(`LinkedIn image ${media.urn} processing failed; a later retry will upload a new image`);
      }
      if (attempt + 1 < attempts) await sleep(intervalMs);
    }
    if (!available) throw new Error(`LinkedIn image ${media.urn} was not ready after ${attempts} bounded checks`);
  }
  operation = { ...operation, status: "pending", submittedAt: now.toUTC().toISO()! };
  setOperation(input.state, post.id, "linkedin", operation);
  await persist();

  let created: { urn: string };
  try {
    created = await writer.createPost(formatted.text, media);
  } catch (error) {
    if (error instanceof JournalPersistenceError) throw error;
    if (isDefinitelyRejected(error)) {
      const { submittedAt: _submittedAt, ...rejectedOperation } = operation;
      setOperation(input.state, post.id, "linkedin", { ...rejectedOperation, status: "pending" });
      await persist();
      throw new Error(`LinkedIn rejected the post without publishing it: ${errorMessage(error)}`, { cause: error });
    }
    setOperation(input.state, post.id, "linkedin", { ...operation, status: "uncertain" });
    await persist();
    throw new Error(`LinkedIn submission outcome is uncertain; check the profile before retrying: ${errorMessage(error)}`, { cause: error });
  }

  const url = getLinkedInUrl(created.urn);
  mergeMapping(input.mappings, post.id, { linkedinUrl: url });
  setOperation(input.state, post.id, "linkedin", { ...operation, status: "complete", uri: created.urn, url });
  await persist();
  return { url, warnings: formatted.warnings };
}
