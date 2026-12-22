"use client";

import { useEffect, useState } from "react";
import { forgetRememberedProfile, hasRememberedProfile } from "@/lib/rememberedProfile";

/** A quiet reminder, under the report, that About You answers are kept on this phone — with
 * a way to forget them right there. Shows nothing when nothing is remembered. */
export function RememberedAnswersNote() {
  const [state, setState] = useState<"hidden" | "remembered" | "forgotten">("hidden");

  useEffect(() => {
    // localStorage is only readable in the browser, after the server render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (hasRememberedProfile()) setState("remembered");
  }, []);

  if (state === "hidden") return null;
  if (state === "forgotten") {
    return <p className="text-xs text-foreground-muted">Done. Your answers are no longer kept on this phone.</p>;
  }
  return (
    <p className="text-xs text-foreground-muted">
      Your About You answers are remembered on this phone for next time.{" "}
      <button
        type="button"
        className="underline underline-offset-2 hover:text-foreground"
        onClick={() => {
          forgetRememberedProfile();
          setState("forgotten");
        }}
      >
        Forget them
      </button>
    </p>
  );
}
