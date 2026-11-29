import { z } from "astro/zod";
import type { SocialConfig } from "../../src/scripts/social/schema.ts";
import { createBoundedFetch, ProviderHttpError, readJson, validatePayload, type FetchOptions } from "./provider-http.ts";

export type LinkedInWriter = {
  uploadImage(image: Buffer): Promise<{ urn: string }>;
  getImage(urn: string): Promise<{ status: "WAITING_UPLOAD" | "PROCESSING" | "PROCESSING_FAILED" | "AVAILABLE" }>;
  createPost(text: string, image?: { urn: string; alt?: string }): Promise<{ urn: string }>;
};

type LinkedInOptions = FetchOptions & { accessToken?: string };

const linkedInUserInfoSchema = z.object({
  sub: z.string().regex(/^[A-Za-z0-9_-]+$/),
});
const linkedInPostUrnSchema = z.string().regex(/^urn:li:(?:share|ugcPost):[A-Za-z0-9_-]+$/);
const linkedInImageUrnSchema = z.string().regex(/^urn:li:image:[A-Za-z0-9_-]+$/);
const linkedInImageUploadSchema = z.object({
  value: z.object({
    uploadUrl: z.url(),
    image: linkedInImageUrnSchema,
  }),
});
const linkedInImageSchema = z.object({
  id: linkedInImageUrnSchema,
  status: z.enum(["WAITING_UPLOAD", "PROCESSING", "PROCESSING_FAILED", "AVAILABLE"]),
});
const linkedInApiVersion = "202610";

export async function createLinkedInWriter(
  config: SocialConfig,
  options: LinkedInOptions = {},
): Promise<LinkedInWriter> {
  if (!config.linkedin) throw new Error("LinkedIn is not configured");
  const personUrn = config.linkedin.personUrn;
  const accessToken = options.accessToken ?? process.env.LINKEDIN_ACCESS_TOKEN;
  if (!accessToken) throw new Error("LINKEDIN_ACCESS_TOKEN is required to publish to LinkedIn");

  const fetchImpl = createBoundedFetch(options);
  const versionedHeaders = (json = false) => ({
    Authorization: `Bearer ${accessToken}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
    "Linkedin-Version": linkedInApiVersion,
    "X-Restli-Protocol-Version": "2.0.0",
  });
  const userInfoResponse = await fetchImpl("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const userInfo = validatePayload(
    linkedInUserInfoSchema,
    await readJson<unknown>(userInfoResponse, "LinkedIn member lookup"),
    "LinkedIn member lookup",
  );
  const expectedMemberId = personUrn.slice("urn:li:person:".length);
  if (userInfo.sub !== expectedMemberId) {
    throw new Error("LinkedIn access token belongs to a different member than configured");
  }

  return {
    async uploadImage(image) {
      const initialised = validatePayload(
        linkedInImageUploadSchema,
        await readJson<unknown>(await fetchImpl("https://api.linkedin.com/rest/images?action=initializeUpload", {
          method: "POST",
          headers: versionedHeaders(true),
          body: JSON.stringify({ initializeUploadRequest: { owner: personUrn } }),
        }), "LinkedIn image upload initialisation"),
        "LinkedIn image upload initialisation",
      );
      const uploadUrl = new URL(initialised.value.uploadUrl);
      if (uploadUrl.protocol !== "https:" || uploadUrl.username || uploadUrl.password || uploadUrl.port ||
        !(uploadUrl.hostname === "linkedin.com" || uploadUrl.hostname.endsWith(".linkedin.com"))) {
        throw new Error("LinkedIn image upload returned an invalid upload URL");
      }

      const uploaded = await fetchImpl(uploadUrl, { redirect: "error",
        method: "PUT",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array(image),
      });
      if (!uploaded.ok) {
        throw new ProviderHttpError("LinkedIn image upload", uploaded.status, uploaded.headers.get("retry-after"));
      }
      return { urn: initialised.value.image };
    },
    async getImage(urn) {
      if (!linkedInImageUrnSchema.safeParse(urn).success) {
        throw new Error("LinkedIn publishing journal contains an invalid image ID");
      }
      const response = await fetchImpl(`https://api.linkedin.com/rest/images/${encodeURIComponent(urn)}`, {
        headers: versionedHeaders(),
      });
      if (response.status === 403) {
        await response.body?.cancel();
        throw new Error("LinkedIn image status lookup failed with HTTP 403; versioned Images API reads require additional permission beyond w_member_social");
      }
      const image = validatePayload(
        linkedInImageSchema,
        await readJson<unknown>(response, "LinkedIn image status lookup"),
        "LinkedIn image status lookup",
      );
      if (image.id !== urn) throw new Error("LinkedIn image status lookup returned a different image ID");
      return { status: image.status };
    },
    async createPost(text, image) {
      if (image && !linkedInImageUrnSchema.safeParse(image.urn).success) {
        throw new Error("LinkedIn image upload returned an invalid image ID");
      }
      if (image?.alt && image.alt.length > 4_086) {
        throw new Error("LinkedIn image alt text exceeds 4,086 characters");
      }
      const response = await fetchImpl("https://api.linkedin.com/rest/posts", {
        method: "POST",
        headers: versionedHeaders(true),
        body: JSON.stringify({
          author: personUrn,
          commentary: text,
          visibility: "PUBLIC",
          distribution: {
            feedDistribution: "MAIN_FEED",
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          ...(image ? {
            content: {
              media: {
                id: image.urn,
                ...(image.alt?.trim() ? { altText: image.alt } : {}),
              },
            },
          } : {}),
          lifecycleState: "PUBLISHED",
          isReshareDisabledByAuthor: false,
        }),
      });
      if (!response.ok) {
        throw new ProviderHttpError("LinkedIn post submission", response.status, response.headers.get("retry-after"));
      }
      const urn = response.headers.get("x-restli-id");
      if (!urn || !linkedInPostUrnSchema.safeParse(urn).success) {
        throw new Error("LinkedIn post submission returned an invalid post ID");
      }
      return { urn };
    },
  };
}
