import { parse } from "node-html-parser";
import { z } from "astro/zod";

import type { SocialConfig } from "../../src/scripts/social/schema.ts";
import { createBoundedFetch, readJson, validatePayload, type FetchOptions } from "./provider-http.ts";

export type MastodonAccount = { id: string; acct: string; username: string };

export type MastodonStatus = {
  id: string;
  url: string | null;
  content: string;
  created_at: string;
  visibility: string;
  account: { id: string; acct: string; username: string };
  reblog?: unknown;
  in_reply_to_id?: string | null | undefined;
  card?: { url?: string | null | undefined } | null | undefined;
};

export type MastodonInstanceLimits = {
  maxCharacters: number;
  charactersReservedPerUrl: number;
  imageSizeLimit?: number;
  imageMatrixLimit?: number;
};

export type MastodonReader = {
  account: MastodonAccount;
  getStatuses(maxId?: string): Promise<MastodonStatus[]>;
};

export type MastodonWriter = MastodonReader & {
  getInstanceLimits(): Promise<MastodonInstanceLimits>;
  uploadMedia(image: Buffer, alt: string): Promise<{ id: string }>;
  getMedia(id: string): Promise<{ id: string; url?: string | null }>;
  createStatus(input: {
    text: string;
    mediaId?: string;
    idempotencyKey: string;
  }): Promise<MastodonStatus>;
};

type MastodonOptions = FetchOptions & { accessToken?: string };

const mastodonAccountSchema = z.object({
  id: z.string().regex(/^\d+$/),
  acct: z.string().min(1),
  username: z.string().min(1),
});
const mastodonStatusSchema = z.object({
  id: z.string().regex(/^\d+$/),
  url: z.url().nullable(),
  content: z.string(),
  created_at: z.iso.datetime({ offset: true }),
  visibility: z.enum(["public", "unlisted", "private", "direct"]),
  account: mastodonAccountSchema,
  reblog: z.object({ id: z.string().regex(/^\d+$/) }).nullable().optional(),
  in_reply_to_id: z.string().regex(/^\d+$/).nullable().optional(),
  card: z.object({ url: z.url().nullable().optional() }).nullable().optional(),
});
const positiveLimit = z.number().int().positive();
const mastodonInstanceSchema = z.object({
  configuration: z.object({
    statuses: z.object({
      max_characters: positiveLimit,
      characters_reserved_per_url: positiveLimit,
    }),
    media_attachments: z.object({
      image_size_limit: positiveLimit,
      image_matrix_limit: positiveLimit,
    }).optional(),
  }),
});
const mastodonMediaSchema = z.object({
  id: z.string().regex(/^\d+$/),
  url: z.url().nullable().optional(),
});
function accountMatches(actual: string, configured: string): boolean {
  const normalise = (value: string) => value.replace(/^@/, "").toLowerCase();
  const actualName = normalise(actual);
  const expectedName = normalise(configured);
  return actualName === expectedName || actualName.split("@", 1)[0] === expectedName;
}

function mastodonUrl(origin: string, path: string): string {
  return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
}

async function requestMastodon<T>(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  token: string | undefined,
  operation: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetchImpl(url, { ...init, headers });
  return readJson<T>(response, operation);
}

export async function createMastodonReader(
  config: SocialConfig,
  options: FetchOptions = {},
): Promise<MastodonReader> {
  if (!config.mastodon) throw new Error("Mastodon is not configured");
  const fetchImpl = createBoundedFetch(options);
  const account = validatePayload(mastodonAccountSchema, await requestMastodon<unknown>(
    fetchImpl,
    mastodonUrl(config.mastodon.origin, `/api/v1/accounts/lookup?acct=${encodeURIComponent(config.mastodon.username)}`),
    undefined,
    "Mastodon account lookup",
  ), "Mastodon account lookup");
  if (!account.id || !accountMatches(account.acct || account.username, config.mastodon.username)) {
    throw new Error("Mastodon account lookup did not resolve to the configured account");
  }
  return {
    account,
    async getStatuses(maxId) {
      const url = new URL(mastodonUrl(config.mastodon!.origin, `/api/v1/accounts/${encodeURIComponent(account.id)}/statuses`));
      url.searchParams.set("limit", "40");
      url.searchParams.set("exclude_reblogs", "true");
      if (maxId) url.searchParams.set("max_id", maxId);
      const statuses = await requestMastodon<unknown>(
        fetchImpl,
        url.toString(),
        undefined,
        "Mastodon account history",
      );
      return validatePayload(z.array(mastodonStatusSchema), statuses, "Mastodon account history");
    },
  };
}

export async function createMastodonWriter(
  config: SocialConfig,
  options: MastodonOptions = {},
): Promise<MastodonWriter> {
  if (!config.mastodon) throw new Error("Mastodon is not configured");
  const accessToken = options.accessToken ?? process.env.MASTODON_ACCESS_TOKEN;
  if (!accessToken) throw new Error("MASTODON_ACCESS_TOKEN is required to publish to Mastodon");

  const reader = await createMastodonReader(config, options);
  const fetchImpl = createBoundedFetch(options);
  const verifiedAccount = validatePayload(mastodonAccountSchema, await requestMastodon<unknown>(
    fetchImpl,
    mastodonUrl(config.mastodon.origin, "/api/v1/accounts/verify_credentials"),
    accessToken,
    "Mastodon credential verification",
  ), "Mastodon credential verification");
  if (verifiedAccount.id !== reader.account.id
    || !accountMatches(verifiedAccount.acct || verifiedAccount.username, config.mastodon.username)) {
    throw new Error("Mastodon access token belongs to a different account than configured");
  }

  return {
    ...reader,
    async getInstanceLimits() {
      const data = validatePayload(mastodonInstanceSchema, await requestMastodon<unknown>(
        fetchImpl,
        mastodonUrl(config.mastodon!.origin, "/api/v2/instance"),
        undefined,
        "Mastodon instance limits",
      ), "Mastodon instance limits");
      const { max_characters: maxCharacters, characters_reserved_per_url: charactersReservedPerUrl } = data.configuration.statuses;
      const imageSizeLimit = data.configuration.media_attachments?.image_size_limit;
      const imageMatrixLimit = data.configuration.media_attachments?.image_matrix_limit;
      return {
        maxCharacters: Math.min(maxCharacters, config.mastodon!.maxCharacters),
        charactersReservedPerUrl,
        ...(typeof imageSizeLimit === "number" ? { imageSizeLimit } : {}),
        ...(typeof imageMatrixLimit === "number" ? { imageMatrixLimit } : {}),
      };
    },
    async uploadMedia(image, alt) {
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(image)], { type: "image/jpeg" }), "blog-post.jpg");
      form.set("description", alt);
      const response = await fetchImpl(
        mastodonUrl(config.mastodon!.origin, "/api/v2/media"),
        { method: "POST", headers: { Authorization: `Bearer ${accessToken}` }, body: form },
      );
      const media = validatePayload(mastodonMediaSchema, await readJson<unknown>(response, "Mastodon media upload"), "Mastodon media upload");
      return { id: media.id };
    },
    async getMedia(id) {
      const media = validatePayload(mastodonMediaSchema, await requestMastodon<unknown>(
        fetchImpl,
        mastodonUrl(config.mastodon!.origin, `/api/v1/media/${encodeURIComponent(id)}`),
        accessToken,
        "Mastodon media processing",
      ), "Mastodon media processing");
      if (media.id !== id) throw new Error("Mastodon media processing returned a different media ID");
      return { id, ...(media.url ? { url: media.url } : {}) };
    },
    async createStatus({ text, mediaId, idempotencyKey }) {
      const body = new URLSearchParams({
        status: text,
        visibility: "public",
        language: "en",
        ...(mediaId ? { "media_ids[]": mediaId } : {}),
      });
      const response = await fetchImpl(
        mastodonUrl(config.mastodon!.origin, "/api/v1/statuses"),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
            "Idempotency-Key": idempotencyKey,
          },
          body,
        },
      );
      return validatePayload(mastodonStatusSchema, await readJson<unknown>(response, "Mastodon status submission"), "Mastodon status submission");
    },
  };
}

export function extractMastodonLinks(status: MastodonStatus): string[] {
  const links = new Set<string>();
  for (const anchor of parse(status.content).querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href");
    if (href) links.add(href);
  }
  if (status.card?.url) links.add(status.card.url);
  if (status.url) links.add(status.url);
  return [...links];
}

export function mastodonStatusMatchesAccount(status: MastodonStatus, account: MastodonAccount): boolean {
  return status.account?.id === account.id && !status.reblog && !status.in_reply_to_id;
}

