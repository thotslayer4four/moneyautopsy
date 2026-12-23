"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LockKeyhole } from "lucide-react";
import { Container } from "@/components/layout/container";
import { SiteHeader } from "@/components/layout/site-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { IconTile } from "@/components/ui/icon-tile";
import { TextInput } from "@/components/ui/input";

export function AdminLogin({ setupNeeded = false }: { setupNeeded?: boolean }) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "Could not sign in.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign in.");
      setBusy(false);
    }
  }

  return (
    <div className="min-h-dvh">
      <SiteHeader />
      <Container size="narrow" className="py-12">
        <Card className="mx-auto flex max-w-md flex-col gap-6">
          <IconTile icon={LockKeyhole} />
          <div className="flex flex-col gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">Admin</h1>
            <p className="text-sm leading-6 text-foreground-secondary">
              {setupNeeded
                ? "The dashboard is switched off until an ADMIN_PASSWORD environment variable (at least 8 characters) is set in Vercel and the site is redeployed."
                : "Sign in to see how Money Autopsy is doing and to manage discount codes."}
            </p>
          </div>
          {!setupNeeded && (
            <form onSubmit={signIn} className="flex flex-col gap-4">
              <TextInput
                type="password"
                value={password}
                onChange={setPassword}
                placeholder="Password"
                aria-label="Admin password"
                autoComplete="current-password"
                autoFocus
              />
              <Button type="submit" disabled={busy || !password}>
                {busy ? "Signing in..." : "Sign in"}
              </Button>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </form>
          )}
        </Card>
      </Container>
    </div>
  );
}
