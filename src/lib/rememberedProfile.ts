"use client";

import type { UserProfile } from "@/lib/types";
import { userProfileSchema } from "@/lib/profileSchema";

/**
 * About You answers kept on this device, only when the person chose to. Stored in localStorage
 * (never a cookie: the server gets the answers with each upload anyway and has no reason to see
 * them on every request). They are reviewed, not silently reused, on the next visit, and they
 * expire so stale answers can't quietly skew a plan months later.
 */
const KEY = "money-autopsy-remembered-answers";
const MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000; // about six months

interface Saved {
  profile: UserProfile;
  savedAt: number;
}

// Months that have already passed ("rent next due: March") are wrong by now — dropped so the
// person is asked again instead of planning around a date that's gone.
const MONTH_FIELDS = ["rentNextDue", "schoolNextDue", "upcomingDue"] as const;

function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null; // private browsing modes can refuse storage
  }
}

/** The remembered answers, or null if there are none, they've expired, or they no longer fit
 * the questions (a question changed since they were saved). Month answers in the past are
 * removed, so those questions are asked again. */
export function loadRememberedProfile(): Partial<UserProfile> | null {
  const store = storage();
  const raw = store?.getItem(KEY);
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw) as Saved;
    if (!saved?.profile || Date.now() - saved.savedAt > MAX_AGE_MS || !userProfileSchema.safeParse(saved.profile).success) {
      store!.removeItem(KEY);
      return null;
    }
    const profile: Partial<UserProfile> = { ...saved.profile };
    const now = currentMonth();
    for (const field of MONTH_FIELDS) {
      const value = profile[field];
      if (typeof value === "string" && value < now) delete profile[field];
    }
    return profile;
  } catch {
    store!.removeItem(KEY);
    return null;
  }
}

export function hasRememberedProfile(): boolean {
  return loadRememberedProfile() !== null;
}

export function rememberProfile(profile: UserProfile): void {
  storage()?.setItem(KEY, JSON.stringify({ profile, savedAt: Date.now() } satisfies Saved));
}

export function forgetRememberedProfile(): void {
  storage()?.removeItem(KEY);
}
