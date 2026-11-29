import { DateTime } from "luxon";
import { discover } from "./discover.ts";

import { isEligible, canonicalMatch } from "../../src/scripts/social/format.ts";
import {
  createBlueskyWriter,
  createBoundedFetch,
  createLinkedInWriter,
  createMastodonWriter,
  type BlueskyReader,
  type BlueskyWriter,
  type LinkedInWriter,
  type MastodonReader,
  type MastodonWriter,
} from "./providers.ts";
import { publishLinkedInPost } from "./publish-linkedin.ts";
import { publishBlueskyPost } from "./publish-bluesky.ts";
import { publishMastodonPost } from "./publish-mastodon.ts";
import type { ManifestPost, Provider, SocialConfig } from "../../src/scripts/social/schema.ts";
import {
  errorMessage, getOperation, JournalPersistenceError, mergeMapping,
  restoreCompletedMapping, setOperation, SocialPublishError,
  type PublishOptions, type PublishPostsInput, type PublishResult,
} from "./publish-shared.ts";

export { JournalPersistenceError, SocialPublishError } from "./publish-shared.ts";
export type { PublishFailure, PublishOptions, PublishPostsInput, PublishResult } from "./publish-shared.ts";

const providers = ["bluesky", "mastodon", "linkedin"] as const;

function skipAll(result: PublishResult, postId: string, reason: string): void {
  for (const provider of providers) result.skipped.push({ postId, provider, reason });
}

function postUrl(post: ManifestPost, origin: string): string {
  if (!canonicalMatch(post.url, origin)) {
    throw new Error(`Post ${post.id} does not use the configured production origin`);
  }
  return post.url;
}

async function defaultVerifyPostIsLive(url: string, origin: string): Promise<void> {
  const fetchImpl = createBoundedFetch();
  const response = await fetchImpl(url, { method: "GET" });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Production post is not live (HTTP ${response.status})`);
  if (response.url && new URL(response.url).origin !== origin) {
    throw new Error("Production post redirected away from the configured production origin");
  }
}

async function reconcileFreshPost(
  input: PublishPostsInput,
  post: ManifestPost,
  provider: "bluesky" | "mastodon",
  readers: { bluesky?: BlueskyReader; mastodon?: MastodonReader },
  persist: () => Promise<void>,
): Promise<boolean> {
  if (getOperation(input.state, post.id, provider)) return false;
  const config: SocialConfig = {
    ...input.config,
    ...(provider === "bluesky" ? { mastodon: undefined } : { bluesky: undefined }),
  };
  const discovered = await discover(config, [post], {
    ...(readers.bluesky ? { createBlueskyReader: async () => readers.bluesky! } : {}),
    ...(readers.mastodon ? { createMastodonReader: async () => readers.mastodon! } : {}),
  });
  if (!discovered.complete) {
    throw new Error(`${provider} preflight history is incomplete: ${discovered.errors[provider] ?? "full scan required"}`);
  }
  if (discovered.ambiguous.length) {
    throw new Error(`${provider} preflight found ambiguous exact-link announcements; manual association is required`);
  }
  const mapping = discovered.mappings[post.id];
  if (!mapping) return false;
  mergeMapping(input.mappings, post.id, mapping);
  await persist();
  return true;
}

export async function publishPosts(
  input: PublishPostsInput,
  options: PublishOptions = {},
): Promise<PublishResult> {
  const result: PublishResult = { published: [], skipped: [], failures: [], warnings: [] };
  if (!input.config.enabled) {
    for (const post of input.posts) {
      skipAll(result, post.id, "publishing is disabled");
    }
    return result;
  }
  if (!Array.isArray(input.state.baseline)) {
    throw new Error("Social publishing is blocked until an explicit baseline has been initialised");
  }

  const persist = async () => {
    try {
      await input.persist(input.mappings, input.state);
    } catch (error) {
      throw new JournalPersistenceError(error);
    }
  };
  const now = options.now ?? DateTime.now().setZone("Australia/Adelaide");
  const baseline = new Set(input.state.baseline);
  const eligiblePosts: ManifestPost[] = [];
  for (const post of input.posts) {
    if (post.draft) {
      skipAll(result, post.id, "draft posts are never published");
    } else if (!isEligible(post, now)) {
      const publicationDate = DateTime.fromISO(post.date, { zone: "Australia/Adelaide" });
      const reason = publicationDate.isValid ? "publication date is in the future" : "publication date is invalid";
      skipAll(result, post.id, reason);
    } else {
      eligiblePosts.push(post);
    }
  }
  let blueskyWriter: BlueskyWriter | undefined;
  let mastodonWriter: MastodonWriter | undefined;
  let linkedinWriter: LinkedInWriter | undefined;
  let blueskyInitialisationError: unknown;
  let mastodonInitialisationError: unknown;
  let linkedinInitialisationError: unknown;

  for (const post of eligiblePosts) {
    if (baseline.has(post.id)) {
      skipAll(result, post.id, "post is part of the initial publishing baseline");
      continue;
    }

    const providerLinks = (provider: Provider) => ({
      override: provider === "bluesky" ? post.blueskyUrl : provider === "mastodon" ? post.mastodonUrl : post.linkedinUrl,
      mapped: provider === "bluesky"
        ? input.mappings[post.id]?.blueskyUrl
        : provider === "mastodon" ? input.mappings[post.id]?.mastodonUrl : input.mappings[post.id]?.linkedinUrl,
    });
    let completedMappingRecovered = false;
    for (const provider of providers) {
      const operation = getOperation(input.state, post.id, provider);
      const { override, mapped } = providerLinks(provider);
      if (provider === "linkedin" && operation && operation.status !== "complete" && (override || mapped)) {
        const url = override ?? mapped!;
        mergeMapping(input.mappings, post.id, { linkedinUrl: url });
        setOperation(input.state, post.id, provider, { ...operation, status: "complete", url });
        completedMappingRecovered = true;
        continue;
      }
      if (operation?.status === "complete" && !override && !mapped) {
        if (!restoreCompletedMapping(input.mappings, post.id, provider, operation)) {
          throw new Error(`Completed ${provider} operation for ${post.id} has no recoverable mapping`);
        }
        completedMappingRecovered = true;
      }
    }
    if (completedMappingRecovered) await persist();

    const providerNeedsWork = (provider: Provider) => {
      const { override, mapped } = providerLinks(provider);
      const op = getOperation(input.state, post.id, provider);
      return !override && !mapped && op?.status !== "complete";
    };
    const needsBluesky = Boolean(input.config.bluesky && providerNeedsWork("bluesky"));
    const needsMastodon = Boolean(input.config.mastodon && providerNeedsWork("mastodon"));
    const needsLinkedIn = Boolean(input.config.linkedin && providerNeedsWork("linkedin"));
    if (!needsBluesky && !needsMastodon && !needsLinkedIn) {
      skipAll(result, post.id, "already mapped, overridden, or complete");
      continue;
    }

    let liveCheckError: unknown;
    try {
      const url = postUrl(post, input.config.productionOrigin);
      await (options.verifyPostIsLive ?? defaultVerifyPostIsLive)(url, input.config.productionOrigin);
    } catch (error) {
      liveCheckError = error;
    }

    if (needsBluesky) {
      try {
        if (liveCheckError) throw liveCheckError;
        if (!blueskyWriter) {
          if (blueskyInitialisationError) throw blueskyInitialisationError;
          try {
            blueskyWriter = await (options.createBlueskyWriter ?? createBlueskyWriter)(input.config);
          } catch (error) {
            blueskyInitialisationError = error;
            throw error;
          }
        }
        if (await reconcileFreshPost(input, post, "bluesky", { bluesky: blueskyWriter }, persist)) {
          result.skipped.push({ postId: post.id, provider: "bluesky", reason: "reconciled an existing exact-link announcement" });
        } else {
          const published = await publishBlueskyPost(input, post, blueskyWriter, persist, now);
          result.published.push({ postId: post.id, provider: "bluesky", url: published.url });
          result.warnings.push(...published.warnings.map((message) => ({ postId: post.id, provider: "bluesky" as const, message })));
        }
      } catch (error) {
        if (error instanceof JournalPersistenceError) throw error;
        result.failures.push({ postId: post.id, provider: "bluesky", message: errorMessage(error) });
      }
    }

    if (needsMastodon) {
      try {
        if (liveCheckError) throw liveCheckError;
        if (!mastodonWriter) {
          if (mastodonInitialisationError) throw mastodonInitialisationError;
          try {
            mastodonWriter = await (options.createMastodonWriter ?? createMastodonWriter)(input.config);
          } catch (error) {
            mastodonInitialisationError = error;
            throw error;
          }
        }
        if (await reconcileFreshPost(input, post, "mastodon", { mastodon: mastodonWriter }, persist)) {
          result.skipped.push({ postId: post.id, provider: "mastodon", reason: "reconciled an existing exact-link announcement" });
        } else {
          const published = await publishMastodonPost(input, post, mastodonWriter, persist, options, now);
          result.published.push({ postId: post.id, provider: "mastodon", url: published.url });
          result.warnings.push(...published.warnings.map((message) => ({ postId: post.id, provider: "mastodon" as const, message })));
        }
      } catch (error) {
        if (error instanceof JournalPersistenceError) throw error;
        result.failures.push({ postId: post.id, provider: "mastodon", message: errorMessage(error) });
      }
    }

    if (needsLinkedIn) {
      try {
        if (liveCheckError) throw liveCheckError;
        if (!linkedinWriter) {
          if (linkedinInitialisationError) throw linkedinInitialisationError;
          try {
            linkedinWriter = await (options.createLinkedInWriter ?? createLinkedInWriter)(input.config);
          } catch (error) {
            linkedinInitialisationError = error;
            throw error;
          }
        }
        const published = await publishLinkedInPost(input, post, linkedinWriter, persist, now, options);
        result.published.push({ postId: post.id, provider: "linkedin", url: published.url });
        result.warnings.push(...published.warnings.map((message) => ({ postId: post.id, provider: "linkedin" as const, message })));
      } catch (error) {
        if (error instanceof JournalPersistenceError) throw error;
        result.failures.push({ postId: post.id, provider: "linkedin", message: errorMessage(error) });
      }
    }
  }

  if (result.failures.length) throw new SocialPublishError(result);
  return result;
}
