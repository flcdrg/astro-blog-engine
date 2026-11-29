import { createHash } from "node:crypto";
import type { DateTime } from "luxon";
import { canonicalMatch, formatAnnouncement } from "../../src/scripts/social/format.ts";
import type { ManifestPost, SocialConfig } from "../../src/scripts/social/schema.ts";
import {
  extractMastodonLinks, mastodonStatusMatchesAccount, prepareMastodonImage,
  type MastodonStatus, type MastodonWriter,
} from "./providers.ts";
import {
  errorMessage, getOperation, isDefinitelyRejected, JournalPersistenceError, mergeMapping,
  operationCompleteMapping, setOperation, type PublishOptions, type PublishPostsInput,
} from "./publish-shared.ts";

const mastodonIdempotencyWindowMs = 60 * 60 * 1000;

function getMastodonUrl(status: MastodonStatus, writer: MastodonWriter, config: SocialConfig): string {
  if (!/^\d+$/.test(status.id)) throw new Error("Mastodon returned an invalid status ID");
  const origin = config.mastodon!.origin;
  if (status.url) {
    const url = new URL(status.url);
    if (url.protocol === "https:" && url.origin === origin && !url.search && !url.hash
      && /^\/@[^/]+\/\d+$/.test(url.pathname)) return url.toString();
  }
  return `${origin}/@${encodeURIComponent(writer.account.username)}/${status.id}`;
}

function stableIdempotencyKey(postId: string): string {
  return createHash("sha256").update(`social-publisher:mastodon:${postId}`).digest("hex");
}

function hasMastodonPost(status: MastodonStatus, writer: MastodonWriter, post: ManifestPost, origin: string): boolean {
  if (status.visibility !== "public" || !mastodonStatusMatchesAccount(status, writer.account)) return false;
  const links = extractMastodonLinks(status);
  return links.some((link) => canonicalMatch(link, origin) === canonicalMatch(post.url, origin));
}

async function findMastodonSubmission(
  writer: MastodonWriter,
  post: ManifestPost,
  origin: string,
  submittedAt: string,
): Promise<MastodonStatus[]> {
  const submittedTime = Date.parse(submittedAt) - 30_000;
  const matches: MastodonStatus[] = [];
  let maxId: string | undefined;
  const seen = new Set<string>();
  for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
    const page = await writer.getStatuses(maxId);
    for (const status of page) {
      if (Date.parse(status.created_at) >= submittedTime && hasMastodonPost(status, writer, post, origin)) {
        matches.push(status);
      }
    }
    if (page.length < 40) break;
    const nextId = page.at(-1)?.id;
    if (!nextId || seen.has(nextId)) throw new Error("Mastodon timeline recovery repeated or omitted its pagination cursor");
    seen.add(nextId);
    maxId = nextId;
  }
  return matches;
}

async function pollMastodonMedia(
  writer: MastodonWriter,
  id: string,
  attempts: number,
  intervalMs: number,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const media = await writer.getMedia(id);
    if (media.url) return;
    if (attempt + 1 < attempts) await sleep(intervalMs);
  }
  throw new Error(`Mastodon media ${id} was not ready after ${attempts} bounded checks`);
}

export async function publishMastodonPost(
  input: PublishPostsInput,
  post: ManifestPost,
  writer: MastodonWriter,
  persist: () => Promise<void>,
  options: PublishOptions,
  now: DateTime,
): Promise<{ url: string; warnings: string[] }> {
  const existing = getOperation(input.state, post.id, "mastodon");
  if (existing?.status === "complete") {
    operationCompleteMapping(input.mappings, post.id, "mastodon", existing);
    return { url: input.mappings[post.id]!.mastodonUrl!, warnings: [] };
  }
  if (existing?.submittedAt) {
    let recovered: MastodonStatus[];
    try {
      recovered = await findMastodonSubmission(writer, post, input.config.productionOrigin, existing.submittedAt);
    } catch (error) {
      if (error instanceof JournalPersistenceError) throw error;
      setOperation(input.state, post.id, "mastodon", { ...existing, status: "uncertain" });
      await persist();
      throw new Error(`Mastodon submission outcome is uncertain and account-history reconciliation failed: ${errorMessage(error)}`, { cause: error });
    }
    if (recovered.length === 1) {
      const url = getMastodonUrl(recovered[0]!, writer, input.config);
      mergeMapping(input.mappings, post.id, { mastodonUrl: url });
      setOperation(input.state, post.id, "mastodon", { ...existing, status: "complete", url });
      await persist();
      return { url, warnings: [] };
    }
    if (recovered.length > 1) {
      setOperation(input.state, post.id, "mastodon", { ...existing, status: "uncertain" });
      await persist();
      throw new Error("Multiple matching Mastodon statuses were found; manual recovery is required");
    }
    const age = now.toMillis() - Date.parse(existing.submittedAt);
    if (!Number.isFinite(age) || age < 0 || age >= mastodonIdempotencyWindowMs) {
      setOperation(input.state, post.id, "mastodon", { ...existing, status: "uncertain" });
      await persist();
      throw new Error("Mastodon submission cannot be safely retried outside its one-hour idempotency window");
    }
  }
  if (post.image && !post.image.alt?.trim()) {
    throw new Error("Mastodon image has no alt text; add imageAlt before publishing");
  }
  const limits = await writer.getInstanceLimits();
  const formatted = formatAnnouncement(post, "mastodon", limits.maxCharacters, limits.charactersReservedPerUrl);
  let image: Buffer | undefined;
  if (post.image && !existing?.mediaId) {
    image = await (options.prepareImage ?? prepareMastodonImage)(input.distDir, post.image.path, limits);
  }

  let operation = existing;
  if (operation?.status === "uncertain" && !operation.submittedAt) {
    throw new Error("Uncertain Mastodon operation has no submission timestamp; manual recovery is required");
  }
  if (!operation) {
    operation = { status: "pending", startedAt: now.toUTC().toISO()! };
    setOperation(input.state, post.id, "mastodon", operation);
    await persist();
  }

  if (operation.mediaId) {
    await pollMastodonMedia(
      writer,
      operation.mediaId,
      options.mediaPollAttempts ?? 8,
      options.mediaPollIntervalMs ?? 1_000,
      options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))),
    );
  } else if (image) {
    await persist();
    const uploaded = await writer.uploadMedia(image, post.image?.alt ?? "");
    operation = { ...operation, status: "pending", mediaId: uploaded.id };
    setOperation(input.state, post.id, "mastodon", operation);
    await persist();
    await pollMastodonMedia(
      writer,
      uploaded.id,
      options.mediaPollAttempts ?? 8,
      options.mediaPollIntervalMs ?? 1_000,
      options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))),
    );
  }

  const submittedAt = operation.submittedAt ?? now.toUTC().toISO()!;
  operation = { ...operation, status: "pending", submittedAt };
  setOperation(input.state, post.id, "mastodon", operation);
  await persist();

  const idempotencyKey = stableIdempotencyKey(post.id);
  let submissionError: unknown;
  try {
    const status = await writer.createStatus({
      text: formatted.text,
      ...(operation.mediaId ? { mediaId: operation.mediaId } : {}),
      idempotencyKey,
    });
    if (!hasMastodonPost(status, writer, post, input.config.productionOrigin)) {
      throw new Error("Mastodon returned a status that is not public, authored by the configured account, and linked to this post");
    }
    const url = getMastodonUrl(status, writer, input.config);
    mergeMapping(input.mappings, post.id, { mastodonUrl: url });
    setOperation(input.state, post.id, "mastodon", { ...operation, status: "complete", url });
    await persist();
    return { url, warnings: formatted.warnings };
  } catch (error) {
    if (error instanceof JournalPersistenceError) throw error;
    submissionError = error;
  }

  if (isDefinitelyRejected(submissionError)) {
    const { submittedAt: _submittedAt, ...rejectedOperation } = operation;
    setOperation(input.state, post.id, "mastodon", { ...rejectedOperation, status: "pending" });
    await persist();
    throw new Error(`Mastodon rejected the status without publishing it: ${errorMessage(submissionError)}`, { cause: submissionError });
  }

  let recovered: MastodonStatus[];
  try {
    recovered = await findMastodonSubmission(writer, post, input.config.productionOrigin, submittedAt);
  } catch (reconcileError) {
    if (reconcileError instanceof JournalPersistenceError) throw reconcileError;
    setOperation(input.state, post.id, "mastodon", { ...operation, status: "uncertain" });
    await persist();
    throw new Error(`Mastodon submission outcome is uncertain and account-history reconciliation failed: ${errorMessage(reconcileError)}`, { cause: submissionError });
  }
  if (recovered.length === 1) {
    const url = getMastodonUrl(recovered[0]!, writer, input.config);
    mergeMapping(input.mappings, post.id, { mastodonUrl: url });
    setOperation(input.state, post.id, "mastodon", { ...operation, status: "complete", url });
    await persist();
    return { url, warnings: formatted.warnings };
  }
  if (recovered.length > 1) {
    setOperation(input.state, post.id, "mastodon", { ...operation, status: "uncertain" });
    await persist();
    throw new Error("Multiple matching Mastodon statuses were found; manual recovery is required");
  }

  const age = now.toMillis() - Date.parse(submittedAt);
  if (age < 0 || age >= mastodonIdempotencyWindowMs) {
    setOperation(input.state, post.id, "mastodon", { ...operation, status: "uncertain" });
    await persist();
    throw new Error("Mastodon submission cannot be safely retried outside its one-hour idempotency window");
  }

  await persist();
  try {
    const status = await writer.createStatus({
      text: formatted.text,
      ...(operation.mediaId ? { mediaId: operation.mediaId } : {}),
      idempotencyKey,
    });
    if (!hasMastodonPost(status, writer, post, input.config.productionOrigin)) {
      throw new Error("Mastodon returned a status that is not public, authored by the configured account, and linked to this post");
    }
    const url = getMastodonUrl(status, writer, input.config);
    mergeMapping(input.mappings, post.id, { mastodonUrl: url });
    setOperation(input.state, post.id, "mastodon", { ...operation, status: "complete", url });
    await persist();
    return { url, warnings: formatted.warnings };
  } catch (retryError) {
    if (retryError instanceof JournalPersistenceError) throw retryError;
    setOperation(input.state, post.id, "mastodon", { ...operation, status: "uncertain" });
    await persist();
    throw new Error(`Mastodon retry remains uncertain; manual recovery is required: ${errorMessage(retryError)}`, { cause: submissionError });
  }
}
