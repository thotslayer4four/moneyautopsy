"use client";

import { useState } from "react";
import { LockOpen, Tag, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { IconTile } from "@/components/ui/icon-tile";
import { TextInput } from "@/components/ui/input";
import { LockedFinding } from "./locked-finding";
import { AUTOPSY_PRICE_NGN } from "@/lib/payments/pricing";
import { formatNaira } from "@/lib/format";
import type { ClientReport } from "@/lib/types";

export function Paywall({
  reportId,
  lockedFindingTitles,
  seenCount,
  onUnlocked,
}: {
  reportId: string;
  lockedFindingTitles: { id: string; title: string; category: string }[];
  seenCount: number;
  onUnlocked: (report: ClientReport) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [price, setPrice] = useState(AUTOPSY_PRICE_NGN);
  const [applied, setApplied] = useState<{ code: string; label: string } | null>(null);

  const totalFound = seenCount + lockedFindingTitles.length;

  async function handleUnlock() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/payment/checkout/${reportId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const json = await res.json();
      if (!res.ok) {
        if (json.discountRemoved) {
          setApplied(null);
          setPrice(AUTOPSY_PRICE_NGN);
        }
        throw new Error(json.error ?? "Payment failed to start.");
      }

      if (json.mode === "unlocked") {
        onUnlocked(json.report as ClientReport);
      } else if (json.mode === "redirect" && json.url) {
        window.location.href = json.url;
      } else {
        throw new Error("Payment could not be started.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="flex flex-col gap-8 border-t border-border pt-12">
      <div className="flex flex-col gap-4">
        <h2 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
          Your money has more to say.
        </h2>
        <p className="text-pretty text-base leading-7 text-foreground-secondary">
          We found {totalFound} things worth showing you. You&apos;ve seen {seenCount}.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {lockedFindingTitles.map((f) => (
          <LockedFinding key={f.id} title={f.title} category={f.category} />
        ))}
        <LockedFinding title="You were wrong about your biggest expense" category="Reality check" />
        <LockedFinding title="Your personal money plan" category="Plan" />
        <LockedFinding title="Shareable cards and a PDF to keep" category="Share" />
      </div>

      <Card className="flex flex-col items-center gap-4 text-center">
        <IconTile icon={LockOpen} />
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium text-foreground-secondary">Unlock your full money autopsy</p>
          <p className="flex items-baseline justify-center gap-2 text-xl font-semibold tracking-tight tabular-nums">
            {applied && (
              <span className="text-base font-medium text-foreground-muted line-through">{formatNaira(AUTOPSY_PRICE_NGN)}</span>
            )}
            {formatNaira(price)}
          </p>
        </div>
        <DiscountCode
          reportId={reportId}
          applied={applied}
          onApplied={(next, newPrice) => {
            setApplied(next);
            setPrice(newPrice);
            setError(null);
          }}
          onUnlocked={onUnlocked}
        />
        <Button size="lg" arrow glow onClick={handleUnlock} disabled={loading} className="w-full sm:w-auto">
          {loading ? "Unlocking..." : "See the full autopsy"}
        </Button>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <p className="text-xs text-foreground-muted">One-time payment · No subscription</p>
      </Card>
    </section>
  );
}

/** "Have a discount code?" — collapsed to a link until asked for, so it doesn't distract from paying. */
function DiscountCode({
  reportId,
  applied,
  onApplied,
  onUnlocked,
}: {
  reportId: string;
  applied: { code: string; label: string } | null;
  onApplied: (applied: { code: string; label: string } | null, priceNgn: number) => void;
  onUnlocked: (report: ClientReport) => void;
}) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function apply(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/payment/discount/${reportId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "That code didn't work.");
      if (json.mode === "unlocked") {
        onUnlocked(json.report as ClientReport);
      } else {
        onApplied({ code: json.code, label: json.label }, json.priceNgn);
        setCode("");
        setOpen(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "That code didn't work.");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    try {
      const res = await fetch(`/api/payment/discount/${reportId}`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      onApplied(null, typeof json.priceNgn === "number" ? json.priceNgn : AUTOPSY_PRICE_NGN);
    } finally {
      setBusy(false);
    }
  }

  if (applied) {
    return (
      <div className="flex items-center gap-2 rounded-full bg-accent-wash px-4 py-2 text-sm text-foreground">
        <Tag aria-hidden className="size-4 text-accent" />
        <span>
          <span className="font-semibold">{applied.code}</span> · {applied.label}
        </span>
        <button
          type="button"
          onClick={remove}
          disabled={busy}
          aria-label={`Remove code ${applied.code}`}
          className="-mr-1 rounded-full p-1 text-foreground-muted hover:bg-foreground/[0.06] hover:text-foreground"
        >
          <X aria-hidden className="size-4" />
        </button>
      </div>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-sm font-medium text-foreground-secondary underline underline-offset-4 hover:text-foreground"
      >
        Have a discount code?
      </button>
    );
  }

  return (
    <form onSubmit={apply} className="flex w-full max-w-sm flex-col gap-2">
      <div className="flex items-center gap-2">
        <TextInput
          value={code}
          onChange={(value) => setCode(value.toUpperCase())}
          placeholder="Enter code"
          aria-label="Discount code"
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          maxLength={32}
          autoFocus
        />
        <Button type="submit" variant="secondary" disabled={busy || !code.trim()}>
          {busy ? "Checking..." : "Apply"}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-left text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
