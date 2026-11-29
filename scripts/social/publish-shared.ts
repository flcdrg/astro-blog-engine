import type { DateTime } from "luxon";
import { ProviderHttpError } from "./providers.ts";
import type {
  BlueskyWriter, LinkedInWriter, MastodonWriter, prepareLinkedInImage, prepareMastodonImage,
} from "./providers.ts";
import type {
  ManifestPost, Mapping, Mappings, Operation, Provider, PublishingState, SocialConfig,
} from "../../src/scripts/social/schema.ts";

export type PublishFailure = { postId: string; provider: Provider; message: string };
export type PublishResult = {
  published: Array<{ postId: string; provider: Provider; url: string }>;
  skipped: Array<{ postId: string; provider: Provider; reason: string }>;
  failures: PublishFailure[];
  warnings: Array<{ postId: string; provider: Provider; message: string }>;
};

export class SocialPublishError extends AggregateError {
  readonly result: PublishResult;

  constructor(result: PublishResult) {
    super(result.failures.map((failure) => `${failure.provider} ${failure.postId}: ${failure.message}`), "One or more social announcements failed");
    this.name = "SocialPublishError";
    this.result = result;
  }
}

export class JournalPersistenceError extends Error {
  constructor(cause: unknown) {
    super("Could not persist the social publishing journal; no further provider writes are safe", { cause });
    this.name = "JournalPersistenceError";
  }
}

export type PublishOptions = {
  now?: DateTime;
  createBlueskyWriter?: (config: SocialConfig) => Promise<BlueskyWriter>;
  createLinkedInWriter?: (config: SocialConfig) => Promise<LinkedInWriter>;
  createMastodonWriter?: (config: SocialConfig) => Promise<MastodonWriter>;
  verifyPostIsLive?: (url: string, origin: string) => Promise<void>;
  prepareLinkedInImage?: typeof prepareLinkedInImage;
  prepareImage?: typeof prepareMastodonImage;
  sleep?: (milliseconds: number) => Promise<void>;
  mediaPollAttempts?: number;
  mediaPollIntervalMs?: number;
};

export type PublishPostsInput = {
  config: SocialConfig;
  posts: ManifestPost[];
  mappings: Mappings;
  state: PublishingState;
  distDir: string;
  persist: (mappings: Mappings, state: PublishingState) => Promise<void>;
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isDefinitelyRejected(error: unknown): boolean {
  const status = error instanceof ProviderHttpError
    ? error.status
    : error !== null && typeof error === "object" && "status" in error && typeof error.status === "number"
      ? error.status
      : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

export function getOperation(state: PublishingState, postId: string, provider: Provider): Operation | undefined {
  return state.operations[postId]?.[provider];
}

export function setOperation(state: PublishingState, postId: string, provider: Provider, operation: Operation): void {
  const current = state.operations[postId] ?? {};
  state.operations[postId] = { ...current, [provider]: operation };
}

export function mergeMapping(mappings: Mappings, postId: string, mapping: Partial<Mapping>): void {
  mappings[postId] = { ...mappings[postId], ...mapping };
}

export function restoreCompletedMapping(
  mappings: Mappings,
  postId: string,
  provider: Provider,
  operation: Operation,
): boolean {
  if (operation.status !== "complete" || !operation.url) return false;
  if (provider === "bluesky" && operation.uri) {
    mergeMapping(mappings, postId, { blueskyUrl: operation.url, blueskyUri: operation.uri });
  } else if (provider === "mastodon") {
    mergeMapping(mappings, postId, { mastodonUrl: operation.url });
  } else if (provider === "linkedin") {
    mergeMapping(mappings, postId, { linkedinUrl: operation.url });
  } else {
    return false;
  }
  return true;
}

export function operationCompleteMapping(
  mappings: Mappings,
  postId: string,
  provider: Provider,
  operation: Operation,
): boolean {
  if (restoreCompletedMapping(mappings, postId, provider, operation)) return true;
  const mapping = mappings[postId];
  return Boolean(provider === "bluesky"
    ? mapping?.blueskyUrl
    : provider === "mastodon" ? mapping?.mastodonUrl : mapping?.linkedinUrl);
}
