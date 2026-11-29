import type { DateTime } from "luxon";
import { canonicalMatch, formatAnnouncement } from "../../src/scripts/social/format.ts";
import type { ManifestPost, Operation } from "../../src/scripts/social/schema.ts";
import { createBlueskyRecordKey, extractBlueskyLinks, type BlueskyWriter } from "./providers.ts";
import {
  errorMessage, getOperation, isDefinitelyRejected, JournalPersistenceError, mergeMapping,
  operationCompleteMapping, setOperation, type PublishPostsInput,
} from "./publish-shared.ts";

function blueskyRecordMatches(
  record: { uri: string; value: unknown },
  post: ManifestPost,
  did: string,
  origin: string,
  expectedRkey: string,
): boolean {
  if (record.uri !== `at://${did}/app.bsky.feed.post/${expectedRkey}`) return false;
  const view = {
    post: {
      uri: record.uri,
      author: { did },
      record: record.value,
    },
  };
  return extractBlueskyLinks(view).some((link) => canonicalMatch(link, origin) === canonicalMatch(post.url, origin));
}

function getBlueskyUrl(handle: string, rkey: string): string {
  return `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${rkey}`;
}

async function markBlueskyComplete(
  input: PublishPostsInput,
  persist: () => Promise<void>,
  post: ManifestPost,
  rkey: string,
  uri: string,
): Promise<string> {
  const url = getBlueskyUrl(input.config.bluesky!.handle, rkey);
  const operation: Operation = {
    ...(getOperation(input.state, post.id, "bluesky") ?? { startedAt: new Date().toISOString() }),
    status: "complete",
    rkey,
    uri,
    url,
  };
  mergeMapping(input.mappings, post.id, { blueskyUrl: url, blueskyUri: uri });
  setOperation(input.state, post.id, "bluesky", operation);
  await persist();
  return url;
}

export async function publishBlueskyPost(
  input: PublishPostsInput,
  post: ManifestPost,
  writer: BlueskyWriter,
  persist: () => Promise<void>,
  now: DateTime,
): Promise<{ url: string; warnings: string[] }> {
  const existing = getOperation(input.state, post.id, "bluesky");
  if (existing?.status === "complete") {
    if (!operationCompleteMapping(input.mappings, post.id, "bluesky", existing)) {
      throw new Error("Completed Bluesky operation has no durable mapping; manual recovery is required");
    }
    await persist();
    return { url: input.mappings[post.id]!.blueskyUrl!, warnings: [] };
  }
  const formatted = formatAnnouncement(post, "bluesky");
  let operation = existing;
  if (operation?.status === "uncertain" && !operation.rkey) {
    throw new Error("Uncertain Bluesky operation has no record key; manual recovery is required");
  }
  if (operation?.rkey) {
    const saved = await writer.getRecord(operation.rkey);
    if (saved) {
      if (!blueskyRecordMatches(saved, post, writer.did, input.config.productionOrigin, operation.rkey)) {
        throw new Error("The pending Bluesky record key contains an unrelated record; manual recovery is required");
      }
      const url = await markBlueskyComplete(input, persist, post, operation.rkey, saved.uri);
      return { url, warnings: formatted.warnings };
    }
  }

  const rkey = operation?.rkey ?? createBlueskyRecordKey();
  if (!operation?.rkey) {
    operation = { status: "pending", startedAt: now.toUTC().toISO()!, rkey };
    setOperation(input.state, post.id, "bluesky", operation);
    await persist();
  } else {
    operation = { ...operation, status: "pending" };
    setOperation(input.state, post.id, "bluesky", operation);
    await persist();
  }

  try {
    const created = await writer.createPost(post, formatted.text, rkey);
    if (!blueskyRecordMatches(created, post, writer.did, input.config.productionOrigin, rkey)) {
      throw new Error("Bluesky returned a record without the expected canonical post link");
    }
    const url = await markBlueskyComplete(input, persist, post, rkey, created.uri);
    return { url, warnings: formatted.warnings };
  } catch (error) {
    if (error instanceof JournalPersistenceError) throw error;
    const uncertain: Operation = { ...operation, status: "uncertain" };
    setOperation(input.state, post.id, "bluesky", uncertain);
    await persist();
    try {
      const saved = await writer.getRecord(rkey);
      if (saved && blueskyRecordMatches(saved, post, writer.did, input.config.productionOrigin, rkey)) {
        const url = await markBlueskyComplete(input, persist, post, rkey, saved.uri);
        return { url, warnings: formatted.warnings };
      }
    } catch (reconcileError) {
      if (reconcileError instanceof JournalPersistenceError) throw reconcileError;
      throw new Error(`Bluesky submission outcome is uncertain and record reconciliation failed: ${errorMessage(reconcileError)}`, { cause: error });
    }
    if (isDefinitelyRejected(error)) {
      setOperation(input.state, post.id, "bluesky", { ...uncertain, status: "pending" });
      await persist();
      throw new Error(`Bluesky rejected the post without creating its record: ${errorMessage(error)}`, { cause: error });
    }
    throw new Error(`Bluesky submission outcome is uncertain; retry will reconcile record ${rkey}: ${errorMessage(error)}`, { cause: error });
  }
}
