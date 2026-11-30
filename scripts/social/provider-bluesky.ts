import { AtpAgent, RichText } from "@atproto/api";
import { TID } from "@atproto/common";
import type { ManifestPost, SocialConfig } from "../../src/scripts/social/schema.ts";
import { createBoundedFetch, type FetchOptions } from "./provider-http.ts";

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

export type BlueskyFeedPost = {
  post: {
    uri: string;
    author: { did: string };
    record: unknown;
    embed?: unknown;
  };
  reason?: unknown;
};

export type BlueskyFeedPage = { feed: BlueskyFeedPost[]; cursor?: string };

export type BlueskyReader = {
  did: string;
  getAuthorFeed(cursor?: string): Promise<BlueskyFeedPage>;
};

export type BlueskyRecord = { uri: string; value: unknown };

export type BlueskyWriter = BlueskyReader & {
  getRecord(rkey: string): Promise<BlueskyRecord | undefined>;
  createPost(post: ManifestPost, text: string, rkey: string): Promise<BlueskyRecord>;
};

export function parseBlueskyFeed(value: unknown): BlueskyFeedPost[] {
  if (!Array.isArray(value)) throw new Error("Bluesky author feed returned a non-array feed");
  return value.map((item, index) => {
    const wrapper = recordValue(item);
    const post = recordValue(wrapper?.post);
    const author = recordValue(post?.author);
    if (typeof post?.uri !== "string" || typeof author?.did !== "string" || !("record" in post)) {
      throw new Error(`Bluesky author feed returned a malformed post at index ${index}`);
    }
    return {
      post: {
        uri: post.uri,
        author: { did: author.did },
        record: post.record,
        ...(post.embed !== undefined ? { embed: post.embed } : {}),
      },
      ...(wrapper?.reason !== undefined ? { reason: wrapper.reason } : {}),
    };
  });
}

type BlueskyOptions = FetchOptions & { password?: string };

export async function createBlueskyReader(
  config: SocialConfig,
  options: FetchOptions = {},
): Promise<BlueskyReader> {
  if (!config.bluesky) throw new Error("Bluesky is not configured");
  const agent = new AtpAgent({
    service: "https://public.api.bsky.app",
    fetch: createBoundedFetch(options),
  });
  const resolved = await agent.resolveHandle({ handle: config.bluesky.handle });
  const did = resolved.data.did;
  return {
    did,
    async getAuthorFeed(cursor) {
      const response = await agent.app.bsky.feed.getAuthorFeed({
        actor: did,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      return {
        feed: parseBlueskyFeed(response.data.feed),
        ...(response.data.cursor ? { cursor: response.data.cursor } : {}),
      };
    },
  };
}

function isRecordNotFound(error: unknown): boolean {
  const value = recordValue(error);
  return value?.error === "RecordNotFound" || value?.status === 404;
}

export async function createBlueskyWriter(
  config: SocialConfig,
  options: BlueskyOptions = {},
): Promise<BlueskyWriter> {
  if (!config.bluesky) throw new Error("Bluesky is not configured");
  const password = options.password ?? process.env.BLUESKY_APP_PASSWORD;
  if (!password) throw new Error("BLUESKY_APP_PASSWORD is required to publish to Bluesky");

  const reader = await createBlueskyReader(config, options);
  const did = reader.did;
  const agent = new AtpAgent({
    service: config.bluesky.service,
    fetch: createBoundedFetch(options),
  });
  const session = await agent.login({ identifier: config.bluesky.handle, password });
  if (session.data.did !== did) {
    throw new Error("Bluesky credentials authenticated as a different account than the configured handle");
  }

  return {
    ...reader,
    async getRecord(rkey) {
      try {
        const response = await agent.com.atproto.repo.getRecord({
          repo: did,
          collection: "app.bsky.feed.post",
          rkey,
        });
        return { uri: response.data.uri, value: response.data.value };
      } catch (error) {
        if (isRecordNotFound(error)) return undefined;
        throw error;
      }
    },
    async createPost(post, text, rkey) {
      if (!TID.is(rkey)) throw new Error("Bluesky post record key is not a valid TID");
      const richText = new RichText({ text });
      await richText.detectFacets(agent);
      const response = await agent.com.atproto.repo.createRecord({
        repo: did,
        collection: "app.bsky.feed.post",
        rkey,
        record: {
          $type: "app.bsky.feed.post",
          text: richText.text,
          facets: richText.facets,
          embed: {
            $type: "app.bsky.embed.external",
            external: {
              uri: post.url,
              title: post.title,
              description: post.description,
            },
          },
          createdAt: new Date().toISOString(),
        },
      });
      return {
        uri: response.data.uri,
        value: { text: richText.text, facets: richText.facets, url: post.url },
      };
    },
  };
}

export function extractBlueskyLinks(post: BlueskyFeedPost): string[] {
  const links = new Set<string>();
  const record = recordValue(post.post.record);
  const facets = Array.isArray(record?.facets) ? record.facets : [];
  for (const facetValue of facets) {
    const facet = recordValue(facetValue);
    const features = Array.isArray(facet?.features) ? facet.features : [];
    for (const featureValue of features) {
      const feature = recordValue(featureValue);
      if (feature?.$type === "app.bsky.richtext.facet#link" && typeof feature.uri === "string") {
        links.add(feature.uri);
      }
    }
  }

  const addExternal = (value: unknown) => {
    const embed = recordValue(value);
    if (embed?.$type === "app.bsky.embed.external") {
      const external = recordValue(embed.external);
      if (typeof external?.uri === "string") links.add(external.uri);
    }
    const media = recordValue(embed?.media);
    if (media) addExternal(media);
  };
  addExternal(record?.embed);
  addExternal(post.post.embed);
  return [...links];
}

export function createBlueskyRecordKey(): string {
  return TID.next().toString();
}

export function isBlueskyRecordNotFound(error: unknown): boolean {
  return isRecordNotFound(error);
}
