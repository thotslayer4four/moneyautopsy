import { Redis } from "@upstash/redis";

/**
 * Shared Upstash Redis client, or null when no database is configured (local development
 * without credentials), so callers can fall back to in-memory storage the way session.ts does.
 *
 * Reads UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, or the KV_REST_API_* names the
 * Vercel Marketplace integration injects.
 */
const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;

export const redis: Redis | null = url && token ? new Redis({ url, token }) : null;
