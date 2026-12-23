"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Copy, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TextInput } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { formatNaira } from "@/lib/format";
import type { DiscountKind, DiscountWithUsage } from "@/lib/discounts";

const KINDS: { value: DiscountKind; label: string; hint: string }[] = [
  { value: "percent", label: "% off", hint: "A share off the price." },
  { value: "fixed", label: "₦ off", hint: "A fixed amount off the price." },
  { value: "free", label: "Free unlock", hint: "Skips payment: the report unlocks as soon as the code is applied." },
];

function describe(d: Pick<DiscountWithUsage, "kind" | "value">): string {
  if (d.kind === "free") return "Free unlock";
  if (d.kind === "percent") return `${d.value}% off`;
  return `${formatNaira(d.value)} off`;
}

function status(d: DiscountWithUsage): { label: string; tone: "on" | "off" } {
  if (!d.active) return { label: "Off", tone: "off" };
  if (d.expiresAt !== null && d.expiresAt <= Date.now()) return { label: "Expired", tone: "off" };
  if (d.maxUses !== null && d.uses >= d.maxUses) return { label: "Used up", tone: "off" };
  return { label: "Active", tone: "on" };
}

const fieldClass =
  "min-h-12 w-full rounded-2xl border border-border-strong bg-surface px-6 py-4 text-base font-medium text-foreground outline-none placeholder:font-normal placeholder:text-foreground-muted focus:border-accent focus:outline-2 focus:outline-offset-2 focus:outline-accent";

export function DiscountsPanel({ initial }: { initial: DiscountWithUsage[] }) {
  const router = useRouter();
  const [discounts, setDiscounts] = useState(initial);
  const [kind, setKind] = useState<DiscountKind>("percent");
  const [code, setCode] = useState("");
  const [value, setValue] = useState("");
  const [maxUses, setMaxUses] = useState("");
  const [expires, setExpires] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/discounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          kind,
          value: kind === "free" ? 0 : Number(value),
          maxUses: maxUses ? Number(maxUses) : null,
          // The end of the chosen day, Lagos time.
          expiresAt: expires ? new Date(`${expires}T23:59:59+01:00`).getTime() : null,
          note,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "Could not create the code.");
      setDiscounts((list) => [json.discount as DiscountWithUsage, ...list]);
      setCode("");
      setValue("");
      setMaxUses("");
      setExpires("");
      setNote("");
      copy((json.discount as DiscountWithUsage).code);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the code.");
    } finally {
      setBusy(false);
    }
  }

  async function toggle(d: DiscountWithUsage) {
    const res = await fetch(`/api/admin/discounts/${encodeURIComponent(d.code)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active: !d.active }),
    });
    if (res.ok) setDiscounts((list) => list.map((x) => (x.code === d.code ? { ...x, active: !d.active } : x)));
  }

  async function remove(d: DiscountWithUsage) {
    if (!window.confirm(`Delete ${d.code}? People who have it won't be able to use it.`)) return;
    const res = await fetch(`/api/admin/discounts/${encodeURIComponent(d.code)}`, { method: "DELETE" });
    if (res.ok) {
      setDiscounts((list) => list.filter((x) => x.code !== d.code));
      router.refresh();
    }
  }

  function copy(text: string) {
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(text);
        setTimeout(() => setCopied((c) => (c === text ? null : c)), 1500);
      },
      () => {}
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={create} className="flex flex-col gap-4 rounded-2xl border border-border-strong bg-surface p-5">
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">Type</span>
          <div role="radiogroup" aria-label="Discount type" className="flex flex-wrap gap-2">
            {KINDS.map((k) => (
              <button
                key={k.value}
                type="button"
                role="radio"
                aria-checked={kind === k.value}
                onClick={() => setKind(k.value)}
                className={cn(
                  "rounded-full border px-4 py-2 text-sm font-medium transition-colors",
                  kind === k.value
                    ? "border-foreground bg-foreground text-background"
                    : "border-border-strong text-foreground-secondary hover:text-foreground"
                )}
              >
                {k.label}
              </button>
            ))}
          </div>
          <p className="text-xs text-foreground-muted">{KINDS.find((k) => k.value === kind)?.hint}</p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-2 text-sm font-medium">
            Code
            <TextInput
              value={code}
              onChange={(v) => setCode(v.toUpperCase().replace(/[^A-Z0-9_-]/g, ""))}
              placeholder="Leave blank to generate one"
              maxLength={32}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          {kind !== "free" && (
            <label className="flex flex-col gap-2 text-sm font-medium">
              {kind === "percent" ? "Percent off" : "Naira off"}
              <input
                className={fieldClass}
                type="number"
                inputMode="numeric"
                min={1}
                max={kind === "percent" ? 100 : undefined}
                step={1}
                required
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={kind === "percent" ? "e.g. 50" : "e.g. 500"}
              />
            </label>
          )}
          <label className="flex flex-col gap-2 text-sm font-medium">
            Max uses
            <input
              className={fieldClass}
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={maxUses}
              onChange={(e) => setMaxUses(e.target.value)}
              placeholder={kind === "free" ? "Recommended, e.g. 1" : "Unlimited"}
            />
          </label>
          <label className="flex flex-col gap-2 text-sm font-medium">
            Expires
            <input className={fieldClass} type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
          </label>
          <label className="flex flex-col gap-2 text-sm font-medium sm:col-span-2">
            Note (only you see this)
            <TextInput value={note} onChange={setNote} placeholder="e.g. For Tunde's Twitter giveaway" maxLength={200} />
          </label>
        </div>

        {kind === "free" && !maxUses && (
          <p className="text-xs text-foreground-secondary">
            A free code with no limit unlocks reports for anyone who gets hold of it. Set max uses if you&apos;re sharing it.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-4">
          <Button type="submit" disabled={busy}>
            {busy ? "Creating..." : "Create code"}
          </Button>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      </form>

      {discounts.length === 0 ? (
        <p className="text-sm text-foreground-muted">No codes yet.</p>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-border-strong bg-surface">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead className="text-foreground-muted">
              <tr className="border-b border-border">
                <th className="px-4 py-3 font-medium">Code</th>
                <th className="px-4 py-3 font-medium">Discount</th>
                <th className="px-4 py-3 text-right font-medium">Used</th>
                <th className="px-4 py-3 font-medium">Expires</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {discounts.map((d) => {
                const s = status(d);
                return (
                  <tr key={d.code} className="align-top">
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => copy(d.code)}
                        className="flex items-center gap-2 font-mono font-semibold hover:text-accent"
                        aria-label={`Copy ${d.code}`}
                      >
                        {d.code}
                        {copied === d.code ? (
                          <Check aria-hidden className="size-3.5 text-accent" />
                        ) : (
                          <Copy aria-hidden className="size-3.5 text-foreground-muted" />
                        )}
                      </button>
                      {d.note && <p className="mt-1 text-xs text-foreground-muted">{d.note}</p>}
                    </td>
                    <td className="px-4 py-3">{describe(d)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {d.uses}
                      {d.maxUses !== null && <span className="text-foreground-muted"> / {d.maxUses}</span>}
                    </td>
                    <td className="px-4 py-3 text-foreground-secondary">
                      {d.expiresAt
                        ? new Date(d.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Lagos" })
                        : "Never"}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
                          s.tone === "on" ? "bg-accent-wash text-accent" : "bg-foreground/[0.06] text-foreground-secondary"
                        )}
                      >
                        <span aria-hidden className={cn("size-1.5 rounded-full", s.tone === "on" ? "bg-accent" : "bg-foreground-muted")} />
                        {s.label}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => toggle(d)}
                          className="rounded-full px-3 py-1 text-xs font-medium text-foreground-secondary hover:bg-foreground/[0.06] hover:text-foreground"
                        >
                          {d.active ? "Turn off" : "Turn on"}
                        </button>
                        <button
                          type="button"
                          onClick={() => remove(d)}
                          aria-label={`Delete ${d.code}`}
                          className="rounded-full p-1.5 text-foreground-muted hover:bg-foreground/[0.06] hover:text-destructive"
                        >
                          <Trash2 aria-hidden className="size-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
