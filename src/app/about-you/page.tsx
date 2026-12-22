"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, m } from "framer-motion";
import {
  ArrowLeft,
  Banknote,
  Briefcase,
  Cake,
  CalendarClock,
  Coins,
  CreditCard,
  GraduationCap,
  Handshake,
  HandCoins,
  HandHeart,
  House,
  KeyRound,
  PiggyBank,
  Receipt,
  ScanSearch,
  SlidersHorizontal,
  Sparkles,
  Star,
  Target,
  User,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { Container } from "@/components/layout/container";
import { SiteHeader } from "@/components/layout/site-header";
import { OptionCard } from "@/components/onboarding/option-card";
import { Button } from "@/components/ui/button";
import { IconTile } from "@/components/ui/icon-tile";
import { MoneyInput, TextInput } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ProgressBar } from "@/components/ui/progress";
import { useAutopsyStore, useStoreHydrated } from "@/lib/store";
import { forgetRememberedProfile, hasRememberedProfile, loadRememberedProfile, rememberProfile } from "@/lib/rememberedProfile";
import { sentenceCase } from "@/lib/format";
import type { UserProfile } from "@/lib/types";
import { Callout } from "@/components/ui/callout";
import { userProfileSchema } from "@/lib/profileSchema";
import {
  detailsComplete,
  firstUnansweredIndex,
  isStepAnswered,
  steps,
  summarizeAnswers,
  upcomingMonths,
  visibleFields,
  type ChoiceStep,
  type DetailField,
  type DetailsStep,
  type MultiStep,
  type Option,
} from "./steps";

const EASE = [0.22, 1, 0.36, 1] as const;

const STEP_ICONS: Record<string, LucideIcon> = {
  gender: User,
  ageRange: Cake,
  situation: Briefcase,
  livingWith: House,
  incomeSources: Wallet,
  primaryIncomeSource: Star,
  income: Banknote,
  goal: Target,
  expensesCovered: Receipt,
  supports: HandHeart,
  borrowing: HandCoins,
  borrowingAmount: HandCoins,
  lending: Handshake,
  lendingAmount: Handshake,
  paysForOthers: Users,
  withdrawsCash: Banknote,
  cashMonthly: Coins,
  perceivedOverspending: ScanSearch,
  rentAmount: KeyRound,
  schoolAmount: GraduationCap,
  supportMonthly: HandHeart,
  hasDebt: CreditCard,
  savingsBalance: PiggyBank,
  hasUpcomingExpense: CalendarClock,
  willingToReduce: SlidersHorizontal,
};
const ADVANCE_DELAY_MS = 200;
const MAX_KEY_HINTS = 9;

type Patch = (update: Partial<Record<keyof UserProfile, unknown>>) => void;

export default function AboutYouPage() {
  const router = useRouter();
  const profile = useAutopsyStore((s) => s.profile);
  const setProfile = useAutopsyStore((s) => s.setProfile);
  const [stepIndex, setStepIndex] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const advanceTimer = useRef<number | undefined>(undefined);
  const hydrated = useStoreHydrated();
  // "review": a returning visitor checks remembered answers. "remember": asked, once finished,
  // whether to keep the answers on this phone. "questions": the questionnaire itself.
  const [view, setView] = useState<{ mode: "loading" | "review" | "questions" | "remember"; remembered: Partial<UserProfile> | null }>({
    mode: "loading",
    remembered: null,
  });
  const { mode, remembered } = view;
  const setMode = (next: "review" | "questions" | "remember") => setView((v) => ({ ...v, mode: next }));

  useEffect(() => () => window.clearTimeout(advanceTimer.current), []);

  // Offer remembered answers only on a fresh start — never over answers given in this visit.
  useEffect(() => {
    if (!hydrated || mode !== "loading") return;
    const saved = Object.keys(useAutopsyStore.getState().profile).length === 0 ? loadRememberedProfile() : null;
    // localStorage only exists in the browser, so it can't be read during the server render;
    // this effect is where the page first syncs with it.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setView({ mode: saved ? "review" : "questions", remembered: saved });
  }, [hydrated, mode]);

  // Steps can drop out depending on earlier answers (no "primary source" question when only
  // one source was picked), so progress is measured over what is actually shown.
  const visibleSteps = steps.filter((s) => !s.skip?.(profile));
  const index = Math.min(stepIndex, visibleSteps.length - 1);
  const step = visibleSteps[index];
  const isLast = index === visibleSteps.length - 1;

  const patch: Patch = (update) => setProfile(update as Partial<UserProfile>);

  function goNext() {
    setNotice(null);
    if (!isLast) {
      setStepIndex(index + 1);
      return;
    }

    // Finishing: check the answers as they are NOW (this can run from a timer, after the
    // last answer was stored) instead of sending someone to /upload just to be bounced back.
    const answers = useAutopsyStore.getState().profile;
    const missing = firstUnansweredIndex(answers);
    if (missing !== -1) {
      setStepIndex(missing);
      setNotice("One question still needs an answer before we can continue.");
      return;
    }
    const parsed = userProfileSchema.safeParse(answers);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path.join(".") ?? "unknown";
      console.error("About You answers failed validation:", parsed.error.issues);
      setNotice(`Something in your answers didn't validate (${field}). Go back and re-select it.`);
      return;
    }
    // Already chose to be remembered: keep the saved copy current. Otherwise, ask once.
    if (hasRememberedProfile()) {
      rememberProfile(parsed.data as UserProfile);
      router.push("/upload");
      return;
    }
    setMode("remember");
  }

  function finishRemembering(remember: boolean) {
    const parsed = userProfileSchema.safeParse(useAutopsyStore.getState().profile);
    if (remember && parsed.success) rememberProfile(parsed.data as UserProfile);
    else forgetRememberedProfile();
    router.push("/upload");
  }

  function continueWithRemembered(edit: boolean) {
    if (!remembered) return;
    setProfile(remembered);
    // A question added since they were saved, or a date that has since passed, is asked now.
    const missing = firstUnansweredIndex(remembered);
    if (edit || missing !== -1) {
      setStepIndex(edit ? 0 : missing);
      if (!edit) setNotice("We've added a question since you last came. Answer it and you're done.");
      setMode("questions");
      return;
    }
    router.push("/upload");
  }

  function startFresh() {
    forgetRememberedProfile();
    setStepIndex(0);
    setView({ mode: "questions", remembered: null });
  }

  function goBack() {
    if (index === 0) {
      router.push("/");
      return;
    }
    setStepIndex(index - 1);
  }

  function advanceSoon() {
    window.clearTimeout(advanceTimer.current);
    advanceTimer.current = window.setTimeout(goNext, ADVANCE_DELAY_MS);
  }

  if (mode === "loading") return <div className="min-h-dvh" />;

  if (mode === "review" && remembered) {
    return (
      <Screen>
        <ReviewRemembered profile={remembered} onContinue={() => continueWithRemembered(false)} onEdit={() => continueWithRemembered(true)} onForget={startFresh} />
      </Screen>
    );
  }

  if (mode === "remember") {
    return (
      <Screen>
        <AskToRemember onAnswer={finishRemembering} />
      </Screen>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader />

      <main className="flex flex-1 items-center justify-center py-12">
        <Container size="narrow" className="flex flex-col gap-8">
          <ProgressBar
            label={`Question ${index + 1} of ${visibleSteps.length}`}
            value={((index + 1) / visibleSteps.length) * 100}
            showValue
          />

          <AnimatePresence mode="wait">
            <m.div
              key={step.key}
              initial={{ opacity: 0, x: 24 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -24 }}
              transition={{ duration: 0.35, ease: EASE }}
              className="flex flex-col gap-8"
            >
              {notice && (
                <div role="alert">
                  <Callout>{notice}</Callout>
                </div>
              )}
              <div className="flex flex-col gap-4">
                <IconTile icon={STEP_ICONS[step.key] ?? Sparkles} />
                <div className="flex flex-col gap-2">
                  <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">{step.question}</h1>
                  {step.helper && <p className="text-base text-foreground-secondary">{step.helper}</p>}
                </div>
              </div>

              {step.type === "choice" ? (
                <ChoiceQuestion
                  step={step}
                  profile={profile}
                  onPatch={patch}
                  onAdvance={advanceSoon}
                  isLast={isLast}
                  onFinish={goNext}
                />
              ) : step.type === "details" ? (
                <DetailsQuestion step={step} profile={profile} onPatch={patch} onAdvance={advanceSoon} onContinue={goNext} />
              ) : (
                <MultiQuestion step={step} profile={profile} onPatch={patch} onContinue={goNext} />
              )}
            </m.div>
          </AnimatePresence>

          <Button variant="ghost" onClick={goBack} className="self-start">
            <ArrowLeft size={18} aria-hidden />
            Back
          </Button>
        </Container>
      </main>
    </div>
  );
}

function Screen({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader />
      <main className="flex flex-1 items-center justify-center py-12">
        <Container size="narrow" className="flex flex-col gap-8">
          {children}
        </Container>
      </main>
    </div>
  );
}

/** A returning visitor's remembered answers, to confirm rather than re-type. */
function ReviewRemembered({
  profile,
  onContinue,
  onEdit,
  onForget,
}: {
  profile: Partial<UserProfile>;
  onContinue: () => void;
  onEdit: () => void;
  onForget: () => void;
}) {
  const lines = summarizeAnswers(profile);
  return (
    <>
      <div className="flex flex-col gap-4">
        <IconTile icon={Sparkles} />
        <div className="flex flex-col gap-2">
          <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">Welcome back. Are these still right?</h1>
          <p className="text-base text-foreground-secondary">
            These are the answers you asked us to remember on this phone. Income and living situations change, so give
            them a quick look.
          </p>
        </div>
      </div>
      <dl className="flex flex-col divide-y divide-border rounded-lg border border-border">
        {lines.map((l) => (
          <div key={l.question} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:justify-between sm:gap-6">
            <dt className="text-sm text-foreground-secondary">{l.question}</dt>
            <dd className="text-sm font-medium sm:text-right">{sentenceCase(l.answer)}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={onContinue}>Yes, continue</Button>
        <Button variant="secondary" onClick={onEdit}>
          Change some answers
        </Button>
      </div>
      <Button variant="ghost" onClick={onForget} className="self-start">
        Forget these and start fresh
      </Button>
    </>
  );
}

/** Asked once, after the last question: keep these answers on this phone for next time? */
function AskToRemember({ onAnswer }: { onAnswer: (remember: boolean) => void }) {
  return (
    <>
      <div className="flex flex-col gap-4">
        <IconTile icon={KeyRound} />
        <div className="flex flex-col gap-2">
          <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">Remember these answers on this phone?</h1>
          <p className="text-base text-foreground-secondary">
            Next time, you&apos;ll just check them instead of answering everything again. They stay on this phone only,
            never on our servers, and you can forget them any time. If others use this phone, you may prefer not to.
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => onAnswer(true)}>Yes, remember them</Button>
        <Button variant="secondary" onClick={() => onAnswer(false)}>
          No, don&apos;t
        </Button>
      </div>
    </>
  );
}

function OptionGrid({
  options,
  isSelected,
  onSelect,
  keyHints = true,
}: {
  options: readonly Option[];
  isSelected: (value: string) => boolean;
  onSelect: (value: string) => void;
  /** Off where number keys aren't wired up (screens with several questions). */
  keyHints?: boolean;
}) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {options.map((opt, i) => (
        <OptionCard
          key={opt.value}
          label={sentenceCase(opt.label)}
          hint={keyHints && i < MAX_KEY_HINTS ? String(i + 1) : undefined}
          selected={isSelected(opt.value)}
          onClick={() => onSelect(opt.value)}
        />
      ))}
    </div>
  );
}

/** Number keys pick the matching option, so most of onboarding can be done from the keyboard. */
function useNumberKeys(options: readonly Option[], onPick: (value: string) => void) {
  const latest = useRef({ options, onPick });
  useEffect(() => {
    latest.current = { options, onPick };
  });

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      // Typing an amount must never pick an option.
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable]")) return;
      const option = latest.current.options[Number(e.key) - 1];
      if (option) latest.current.onPick(option.value);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

function ChoiceQuestion({
  step,
  profile,
  onPatch,
  onAdvance,
  isLast,
  onFinish,
}: {
  step: ChoiceStep;
  profile: Partial<UserProfile>;
  onPatch: Patch;
  onAdvance: () => void;
  /** On the final question, answering doesn't auto-advance: an explicit button finishes. */
  isLast: boolean;
  onFinish: () => void;
}) {
  const options = step.dynamicOptions ? step.dynamicOptions(profile) : step.options;
  const current = profile[step.key] as string | undefined;
  const { followUp } = step;
  const showingFollowUp = !!followUp && !!current && followUp.showWhen.includes(current);

  function select(value: string) {
    onPatch({ [step.key]: value });
    if (!followUp) {
      if (!isLast) onAdvance();
      return;
    }
    if (followUp.showWhen.includes(value)) return; // stay on this screen: the follow-up is next
    onPatch({ [followUp.key]: undefined });
    if (!isLast) onAdvance();
  }

  function selectFollowUp(value: string) {
    if (!followUp) return;
    onPatch({ [followUp.key]: value });
    if (!isLast) onAdvance();
  }

  useNumberKeys(showingFollowUp && followUp ? followUp.options : options, showingFollowUp ? selectFollowUp : select);

  return (
    <div className="flex flex-col gap-8">
      <OptionGrid options={options} isSelected={(v) => current === v} onSelect={select} />

      {followUp && showingFollowUp && (
        <m.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: EASE }}
          className="flex flex-col gap-4"
        >
          <h2 className="text-balance text-xl font-semibold tracking-tight">{followUp.question}</h2>
          <OptionGrid options={followUp.options} isSelected={(v) => profile[followUp.key] === v} onSelect={selectFollowUp} />
        </m.div>
      )}

      {isLast && (
        <Button size="lg" arrow glow className="self-start" disabled={!isStepAnswered(step, profile)} onClick={onFinish}>
          Continue
        </Button>
      )}
    </div>
  );
}

function MultiQuestion({
  step,
  profile,
  onPatch,
  onContinue,
}: {
  step: MultiStep;
  profile: Partial<UserProfile>;
  onPatch: Patch;
  onContinue: () => void;
}) {
  // A single saved answer (a question that used to be single-choice) counts as one selection.
  const saved = profile[step.key] as string | string[] | undefined;
  const selected = Array.isArray(saved) ? saved : saved ? [saved] : [];
  const exclusive = step.exclusive ?? [];

  function toggle(value: string) {
    let next: string[];
    if (selected.includes(value)) {
      next = selected.filter((v) => v !== value);
    } else if (exclusive.includes(value)) {
      next = [value];
    } else {
      next = [...selected.filter((v) => !exclusive.includes(v)), value];
    }
    onPatch({ [step.key]: next });
  }

  function handleContinue() {
    if (step.key === "incomeSources") {
      // Keep the "primary source" answer consistent with what's now selected.
      const primary = profile.primaryIncomeSource;
      if (selected.length === 1) onPatch({ primaryIncomeSource: selected[0] });
      else if (primary && !selected.includes(primary)) onPatch({ primaryIncomeSource: undefined });
    }
    onContinue();
  }

  useNumberKeys(step.options, toggle);

  return (
    <div className="flex flex-col gap-8">
      <OptionGrid options={step.options} isSelected={(v) => selected.includes(v)} onSelect={toggle} />
      <Button size="lg" arrow glow className="self-start" disabled={selected.length === 0} onClick={handleContinue}>
        Continue
      </Button>
    </div>
  );
}

function OptionGroup({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-4">
      {label && <p className="text-base font-medium text-foreground">{label}</p>}
      {children}
    </div>
  );
}

/**
 * Several related answers on one screen, revealed as they become relevant. Always skippable:
 * these only sharpen the plan, so "skip" clears the screen rather than leaving half an answer.
 */
function DetailsQuestion({
  step,
  profile,
  onPatch,
  onAdvance,
  onContinue,
}: {
  step: DetailsStep;
  profile: Partial<UserProfile>;
  onPatch: Patch;
  onAdvance: () => void;
  onContinue: () => void;
}) {
  const fields = visibleFields(step, profile);
  const complete = detailsComplete(step, profile);
  const months = upcomingMonths();

  function set(key: keyof UserProfile, value: unknown) {
    const next = { ...profile, [key]: value };
    const update: Partial<Record<keyof UserProfile, unknown>> = { [key]: value };
    // Anything this answer hides goes too, so a stale follow-up never reaches the plan.
    for (const f of step.fields) if (f.showWhen && !f.showWhen(next) && next[f.key] !== undefined) update[f.key] = undefined;
    onPatch(update);
    if (step.doneWhen?.(next)) onAdvance();
  }

  function skip() {
    onPatch(Object.fromEntries(step.fields.map((f) => [f.key, undefined])));
    onContinue();
  }

  const control = (field: DetailField) => {
    const id = `field-${field.key}`;
    switch (field.type) {
      case "choice":
        return (
          <OptionGroup label={field.label}>
            <OptionGrid options={field.options} isSelected={(v) => profile[field.key] === v} onSelect={(v) => set(field.key, v)} keyHints={false} />
          </OptionGroup>
        );
      case "amount":
        return (
          <FieldLabel id={id} label={field.label} fallback={step.question}>
            <MoneyInput
              id={id}
              value={profile[field.key] as number | undefined}
              onChange={(v) => set(field.key, v)}
              placeholder={field.placeholder}
              autoFocus={fields[0] === field}
            />
          </FieldLabel>
        );
      case "text":
        return (
          <FieldLabel id={id} label={field.label} fallback={step.question}>
            <TextInput
              id={id}
              value={profile[field.key] as string | undefined}
              onChange={(v) => set(field.key, v || undefined)}
              placeholder={field.placeholder}
              maxLength={field.maxLength}
            />
          </FieldLabel>
        );
      case "month":
        return (
          <FieldLabel id={id} label={field.label} fallback={step.question}>
            <Select items={months} value={(profile[field.key] as string | undefined) ?? null} onValueChange={(v) => set(field.key, v ?? undefined)}>
              <SelectTrigger id={id} className="w-full rounded-2xl px-6 text-base">
                <SelectValue placeholder="Not sure yet" />
              </SelectTrigger>
              <SelectContent align="start">
                {months.map((mo) => (
                  <SelectItem key={mo.value} value={mo.value}>
                    {mo.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FieldLabel>
        );
    }
  };

  return (
    <form
      className="flex flex-col gap-8"
      onSubmit={(e) => {
        e.preventDefault();
        if (complete) onContinue();
      }}
    >
      {fields.map((field, i) => (
        <m.div
          key={field.key}
          initial={i === 0 ? false : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: EASE }}
        >
          {control(field)}
        </m.div>
      ))}

      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" size="lg" arrow glow disabled={!complete}>
          Continue
        </Button>
        <Button type="button" variant="ghost" onClick={skip}>
          Skip this
        </Button>
      </div>
    </form>
  );
}

/** A visible label, or — for the screen's own question — one only screen readers hear. */
function FieldLabel({ id, label, fallback, children }: { id: string; label?: string; fallback: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-4">
      <label htmlFor={id} className={label ? "text-base font-medium text-foreground" : "sr-only"}>
        {label ?? fallback}
      </label>
      {children}
    </div>
  );
}
