import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TID } from "@atproto/common";
import sharp from "sharp";

import {
  createBlueskyRecordKey,
  createBlueskyReader,
  createBlueskyWriter,
  createLinkedInWriter,
  createMastodonReader,
  createMastodonWriter,
  createBoundedFetch,
  extractBlueskyLinks,
  extractMastodonLinks,
  parseBlueskyFeed,
  prepareLinkedInImage,
  prepareMastodonImage,
  type BlueskyFeedPost,
  type MastodonStatus,
} from "./providers";
import type { SocialConfig } from "../../src/scripts/social/schema.ts";

const blueskyConfig: SocialConfig = {
  enabled: true,
  productionOrigin: "https://example.com",
  archiveReady: false,
  bluesky: { handle: "author.example.com", service: "https://pds.example.com" },
};
const mastodonConfig: SocialConfig = {
  enabled: true, archiveReady: false, productionOrigin: "https://example.com",
  mastodon: { origin: "https://mastodon.example", username: "author", maxCharacters: 500 },
};
const linkedinConfig: SocialConfig = {
  enabled: true, archiveReady: false, productionOrigin: "https://example.com",
  linkedin: { personUrn: "urn:li:person:member-123" },
};
const validAccount = { id: "123", acct: "author", username: "author" };

describe("social provider helpers", () => {
  it.each([{}, { id: 123, acct: "author", username: "author" }, { id: "123", acct: "", username: "author" }])(
    "rejects malformed Mastodon account data",
    async (payload) => {
      await expect(createMastodonReader(mastodonConfig, {
        fetch: async () => Response.json(payload),
      })).rejects.toThrow(/malformed provider payload/);
    },
  );

  it("rejects malformed history entries rather than treating them as absent or nonpublic", async () => {
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      return Response.json(url.includes("lookup") ? validAccount : [{ id: "999", visibility: "broken" }]);
    };
    const reader = await createMastodonReader(mastodonConfig, { fetch });
    await expect(reader.getStatuses()).rejects.toThrow(/account history returned a malformed/);
  });

  it.each([0, -1, 1.5, null])("rejects invalid Mastodon instance limits (%s)", async (limit) => {
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      return Response.json(url.includes("/instance") ? {
        configuration: { statuses: { max_characters: limit, characters_reserved_per_url: 23 } },
      } : validAccount);
    };
    const writer = await createMastodonWriter(mastodonConfig, { fetch, accessToken: "mock-token" });
    await expect(writer.getInstanceLimits()).rejects.toThrow(/instance limits returned a malformed/);
  });

  it("validates a submitted Mastodon status before confirming publishing success", async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) =>
      Response.json(init?.method === "POST" ? { id: "999", visibility: "public" } : validAccount);
    const writer = await createMastodonWriter(mastodonConfig, { fetch, accessToken: "mock-token" });
    await expect(writer.createStatus({ text: "A post", idempotencyKey: "key" })).rejects.toThrow(/status submission returned a malformed/);
  });

  it("verifies the LinkedIn member and submits a versioned Posts API request", async () => {
    let postRequest: { url: URL; init: RequestInit | undefined } | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v2/userinfo") return Response.json({ sub: "member-123" });
      postRequest = { url, init };
      return new Response(null, {
        status: 201,
        headers: { "x-restli-id": "urn:li:share:123456" },
      });
    });
    const writer = await createLinkedInWriter(linkedinConfig, { fetch, accessToken: "mock-token" });
    expect(await writer.createPost("Blogged: A useful post")).toEqual({ urn: "urn:li:share:123456" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(postRequest?.url.href).toBe("https://api.linkedin.com/rest/posts");
    const headers = new Headers(postRequest?.init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer mock-token");
    expect(headers.get("Linkedin-Version")).toBe("202610");
    expect(headers.get("X-Restli-Protocol-Version")).toBe("2.0.0");
    expect(JSON.parse(String(postRequest?.init?.body))).toMatchObject({
      author: "urn:li:person:member-123",
      commentary: "Blogged: A useful post",
      visibility: "PUBLIC",
      lifecycleState: "PUBLISHED",
    });
    expect(JSON.parse(String(postRequest?.init?.body))).not.toHaveProperty("content");
  });

  it("initializes and uploads a native LinkedIn image and returns its URN", async () => {
    const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push({ url, init });
      if (url.endsWith("/v2/userinfo")) return Response.json({ sub: "member-123" });
      if (url === "https://api.linkedin.com/rest/images?action=initializeUpload") {
        return Response.json({
          value: { image: "urn:li:image:abc123", uploadUrl: "https://uploads.linkedin.com/image" },
        });
      }
      if (url === "https://uploads.linkedin.com/image") return new Response(null, { status: 201 });
      throw new Error(`Unexpected request: ${url}`);
    });
    const writer = await createLinkedInWriter(linkedinConfig, { fetch, accessToken: "mock-token" });

    expect(await writer.uploadImage(bytes)).toEqual({ urn: "urn:li:image:abc123" });
    expect(requests.map(({ url }) => url)).toEqual([
      "https://api.linkedin.com/v2/userinfo",
      "https://api.linkedin.com/rest/images?action=initializeUpload",
      "https://uploads.linkedin.com/image",
    ]);
    expect(requests[1]!.init.method).toBe("POST");
    const headers = new Headers(requests[1]!.init.headers);
    expect(headers.get("Authorization")).toBe("Bearer mock-token");
    expect(headers.get("Linkedin-Version")).toBe("202610");
    expect(headers.get("X-Restli-Protocol-Version")).toBe("2.0.0");
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({
      initializeUploadRequest: { owner: "urn:li:person:member-123" },
    });
    expect(requests[2]!.init.method).toBe("PUT");
    const uploadHeaders = new Headers(requests[2]!.init.headers);
    expect(uploadHeaders.get("Authorization")).toBe("Bearer mock-token");
    expect(uploadHeaders.get("Content-Type")).toBe("application/octet-stream");
    expect(Buffer.from(await new Response(requests[2]!.init.body).arrayBuffer())).toEqual(bytes);
  });

  it("rejects LinkedIn image upload URLs outside LinkedIn", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v2/userinfo") return Response.json({ sub: "member-123" });
      return Response.json({
        value: { image: "urn:li:image:abc123", uploadUrl: "https://attacker.example/upload" },
      });
    });
    const writer = await createLinkedInWriter(linkedinConfig, { fetch, accessToken: "mock-token" });

    await expect(writer.uploadImage(Buffer.from("image"))).rejects.toThrow(/invalid upload URL/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reads a versioned LinkedIn image status for the requested URN", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input).endsWith("/v2/userinfo")) return Response.json({ sub: "member-123" });
      expect(String(input)).toBe("https://api.linkedin.com/rest/images/urn%3Ali%3Aimage%3Aabc123");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer mock-token");
      expect(headers.get("Linkedin-Version")).toBe("202610");
      expect(headers.get("X-Restli-Protocol-Version")).toBe("2.0.0");
      return Response.json({ id: "urn:li:image:abc123", status: "PROCESSING" });
    });
    const writer = await createLinkedInWriter(linkedinConfig, { fetch, accessToken: "mock-token" });

    expect(await writer.getImage("urn:li:image:abc123")).toEqual({ status: "PROCESSING" });
  });

  it.each([
    { label: "unknown status", body: { id: "urn:li:image:abc123", status: "UNKNOWN" }, error: /malformed provider payload/ },
    { label: "different image", body: { id: "urn:li:image:other", status: "AVAILABLE" }, error: /different image ID/ },
  ])("rejects a LinkedIn image status response with $label", async ({ body, error }) => {
    const fetch: typeof globalThis.fetch = async (input) =>
      String(input).endsWith("/v2/userinfo") ? Response.json({ sub: "member-123" }) : Response.json(body);
    const writer = await createLinkedInWriter(linkedinConfig, { fetch, accessToken: "mock-token" });

    await expect(writer.getImage("urn:li:image:abc123")).rejects.toThrow(error);
  });

  it("explains the LinkedIn Images API permission requirement on a forbidden status lookup", async () => {
    const fetch: typeof globalThis.fetch = async (input) =>
      String(input).endsWith("/v2/userinfo") ? Response.json({ sub: "member-123" }) : new Response(null, { status: 403 });
    const writer = await createLinkedInWriter(linkedinConfig, { fetch, accessToken: "mock-token" });

    await expect(writer.getImage("urn:li:image:abc123")).rejects.toThrow(/403.*additional permission beyond w_member_social/);
  });

  it.each([
    { label: "with alt text", image: { urn: "urn:li:image:abc123", alt: "A sample image" }, media: { id: "urn:li:image:abc123", altText: "A sample image" } },
    { label: "without alt text", image: { urn: "urn:li:image:abc123" }, media: { id: "urn:li:image:abc123" } },
  ])("attaches a LinkedIn image $label to the Posts API payload", async ({ image, media }) => {
    const requests: RequestInit[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init = {}) => {
      if (String(input).endsWith("/v2/userinfo")) return Response.json({ sub: "member-123" });
      expect(String(input)).toBe("https://api.linkedin.com/rest/posts");
      requests.push(init);
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:123456" } });
    });
    const writer = await createLinkedInWriter(linkedinConfig, { fetch, accessToken: "mock-token" });

    expect(await writer.createPost("Blogged: A useful post", image)).toEqual({ urn: "urn:li:share:123456" });
    expect(requests).toHaveLength(1);
    expect(JSON.parse(String(requests[0]!.body))).toMatchObject({
      author: "urn:li:person:member-123",
      commentary: "Blogged: A useful post",
      content: { media },
    });
    expect(JSON.parse(String(requests[0]!.body)).content.media).toEqual(media);
  });

  it("refuses a LinkedIn token for a different configured member", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ sub: "someone-else" }));
    await expect(createLinkedInWriter(linkedinConfig, { fetch, accessToken: "mock-token" }))
      .rejects.toThrow(/different member/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses the public AppView for unauthenticated handle resolution and author-feed reads", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.origin).toBe("https://public.api.bsky.app");
      if (url.pathname.endsWith("resolveHandle")) return Response.json({ did: "did:plc:author" });
      expect(url.pathname).toBe("/xrpc/app.bsky.feed.getAuthorFeed");
      expect(url.searchParams.get("actor")).toBe("did:plc:author");
      expect(url.searchParams.get("cursor")).toBe("next-page");
      return Response.json({ feed: [] });
    });
    const reader = await createBlueskyReader(blueskyConfig, { fetch });
    expect(await reader.getAuthorFeed("next-page")).toEqual({ feed: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps login and repo operations on the configured PDS while writer history reads use the public AppView", async () => {
    const requests: URL[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requests.push(url);
      if (url.pathname.endsWith("resolveHandle")) return Response.json({ did: "did:plc:author" });
      if (url.pathname.endsWith("createSession")) {
        return Response.json({
          did: "did:plc:author", handle: "author.example.com",
          accessJwt: "test-access-token", refreshJwt: "test-refresh-token", active: true,
        });
      }
      if (url.pathname.endsWith("getRecord")) {
        return Response.json({ error: "RecordNotFound", message: "No record" }, { status: 400 });
      }
      return Response.json({ feed: [] });
    });
    const writer = await createBlueskyWriter(blueskyConfig, { fetch, password: "mock-app-password" });
    await writer.getAuthorFeed();
    expect(await writer.getRecord("existing")).toBeUndefined();
    expect(requests.map((url) => [url.origin, url.pathname])).toEqual([
      ["https://public.api.bsky.app", "/xrpc/com.atproto.identity.resolveHandle"],
      ["https://pds.example.com", "/xrpc/com.atproto.server.createSession"],
      ["https://public.api.bsky.app", "/xrpc/app.bsky.feed.getAuthorFeed"],
      ["https://pds.example.com", "/xrpc/com.atproto.repo.getRecord"],
    ]);
  });

  it("creates a Bluesky external link preview from the post metadata", async () => {
    let createdRecord: Record<string, unknown> | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("resolveHandle")) return Response.json({ did: "did:plc:author" });
      if (url.pathname.endsWith("createSession")) {
        return Response.json({
          did: "did:plc:author", handle: "author.example.com",
          accessJwt: "test-access-token", refreshJwt: "test-refresh-token", active: true,
        });
      }
      if (url.pathname.endsWith("createRecord")) {
        const body = input instanceof Request
          ? await input.clone().json() as { record: Record<string, unknown> }
          : JSON.parse(String(init?.body)) as { record: Record<string, unknown> };
        createdRecord = body.record;
        return Response.json({
          uri: "at://did:plc:author/app.bsky.feed.post/key",
          cid: "bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        });
      }
      throw new Error(`Unexpected request: ${url.href}`);
    });
    const writer = await createBlueskyWriter(blueskyConfig, { fetch, password: "mock-app-password" });
    const post = {
      id: "2026/10/example",
      source: "src/posts/2026/2026-10-03-example.md",
      url: "https://example.com/2026/10/example",
      title: "An example post",
      description: "A useful summary.",
      tags: [],
      date: "2026-10-03T00:00:00+09:30",
      draft: false,
    };

    await writer.createPost(post, "Blogged: An example post", createBlueskyRecordKey());

    expect(createdRecord).toMatchObject({
      embed: {
        $type: "app.bsky.embed.external",
        external: {
          uri: post.url,
          title: post.title,
          description: post.description,
        },
      },
    });
  });

  it("validates and retains the Bluesky feed view post wrapper", () => {
    const item = {
      post: {
        uri: "at://did:plc:author/app.bsky.feed.post/key",
        author: { did: "did:plc:author" },
        record: { text: "A post" },
      },
      reason: { $type: "app.bsky.feed.defs#reasonRepost" },
    };
    expect(parseBlueskyFeed([item])).toEqual([item]);
    expect(() => parseBlueskyFeed([{ post: { uri: "no-author" } }])).toThrow(/malformed post/);
    expect(() => parseBlueskyFeed({ feed: [] })).toThrow(/non-array feed/);
  });

  it("creates Bluesky record keys using valid TIDs", () => {
    expect(TID.is(createBlueskyRecordKey())).toBe(true);
  });

  it("discovers Bluesky links from facets and nested external embeds", () => {
    const post: BlueskyFeedPost = {
      post: {
        uri: "at://did:plc:author/app.bsky.feed.post/key",
        author: { did: "did:plc:author" },
        record: {
          facets: [{
            features: [
              { $type: "app.bsky.richtext.facet#link", uri: "https://example.com/facet" },
            ],
          }],
        },
        embed: {
          $type: "app.bsky.embed.recordWithMedia",
          media: {
            $type: "app.bsky.embed.external",
            external: { uri: "https://example.com/embed" },
          },
        },
      },
    };

    expect(extractBlueskyLinks(post)).toEqual([
      "https://example.com/facet",
      "https://example.com/embed",
    ]);
  });

  it("extracts Mastodon anchor, card, and status links", () => {
    const status: MastodonStatus = {
      id: "123",
      url: "https://mastodon.example/@user/123",
      content: '<p><a href="https://example.com/post">link</a></p>',
      created_at: "2026-10-03T00:00:00.000Z",
      visibility: "public",
      account: { id: "user", acct: "user", username: "user" },
      card: { url: "https://example.com/card" },
    };

    expect(extractMastodonLinks(status)).toEqual([
      "https://example.com/post",
      "https://example.com/card",
      "https://mastodon.example/@user/123",
    ]);
  });

  it("retries bounded rate-limited reads using Retry-After", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const sleep = vi.fn(async () => {});
    const boundedFetch = createBoundedFetch({ fetch, sleep });

    const response = await boundedFetch("https://example.com/public", { method: "GET" });

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(0);
  });

  it("defers rather than retrying before a long Retry-After has elapsed", async () => {
    const limited = new Response("defer", { status: 429, headers: { "Retry-After": "60" } });
    const fetch = vi.fn(async () => limited);
    const sleep = vi.fn(async () => {});
    const response = await createBoundedFetch({ fetch, sleep })("https://example.com/public");
    expect(response).toBe(limited);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(response.bodyUsed).toBe(false);
  });

  it("refuses image paths that resolve outside dist", async () => {
    const parent = await mkdtemp(join(tmpdir(), "social-image-"));
    try {
      const dist = join(parent, "dist");
      await mkdir(dist);
      await writeFile(join(parent, "outside.jpg"), "not an image");

      await expect(prepareMastodonImage(dist, "/../outside.jpg", {
        imageSizeLimit: 10_000,
        imageMatrixLimit: 10_000,
      })).rejects.toThrow(/outside the deployed dist directory/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("refuses LinkedIn image paths that resolve outside dist", async () => {
    const parent = await mkdtemp(join(tmpdir(), "linkedin-image-path-"));
    try {
      const dist = join(parent, "dist");
      await mkdir(dist);
      await writeFile(join(parent, "outside.png"), "outside image");
      await expect(prepareLinkedInImage(dist, "/../outside.png"))
        .rejects.toThrow(/outside the deployed dist directory/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("converts LinkedIn SVG images to supported JPEG files", async () => {
    const parent = await mkdtemp(join(tmpdir(), "linkedin-image-format-"));
    try {
      const dist = join(parent, "dist");
      const images = join(dist, "images");
      await mkdir(images, { recursive: true });
      await writeFile(join(images, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1"><rect width="2" height="1" fill="blue"/></svg>');

      const output = await prepareLinkedInImage(dist, "/images/logo.svg");
      const metadata = await sharp(output).metadata();
      expect(metadata.format).toBe("jpeg");
      expect([metadata.width, metadata.height]).toEqual([2, 1]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
