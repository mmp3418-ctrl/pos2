"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LockOpen } from "lucide-react";

import { Icon } from "@/components/ui/Icon";
import { minorToDecimalString, parseMoneyInput } from "@/lib/money";
import { loadOpenShift, openCashierShift } from "@/lib/data/shifts";
import { hasMirror } from "@/lib/offline/mirror";
import { readQueue } from "@/lib/offline/store";
import { createClient } from "@/lib/supabase/client";
import { useDomainSync } from "@/providers/AppSyncProvider";
import type { Shift } from "@/types/database";

export type OpenShift = Pick<Shift, "id" | "opened_at" | "status">;

type ShiftGateProps = {
  userId: string;
  currencyScale: number;
  initialShift: OpenShift | null;
  onShiftChange: (shift: OpenShift | null) => void;
  onReadyChange?: (ready: boolean) => void;
  onOpened?: () => void;
};

export function ShiftGate({
  userId,
  currencyScale,
  initialShift,
  onShiftChange,
  onReadyChange,
  onOpened,
}: ShiftGateProps) {
  const [shift, setShift] = useState<OpenShift | null>(initialShift);
  const known = useRef<OpenShift | null>(initialShift);
  const [openingCash, setOpeningCash] = useState("0");
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isPending, setIsPending] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const show = useCallback(
    (next: OpenShift | null) => {
      known.current = next;
      setShift(next);
      onShiftChange(next);
      setIsLoading(false);
      onReadyChange?.(true);
    },
    [onReadyChange, onShiftChange],
  );

  const refreshShift = useCallback(async () => {
    const supabase = createClient();
    if (await hasMirror()) {
      const saved = await loadOpenShift(supabase, userId, { localOnly: true });
      if (!saved.error && saved.shift) {
        show(saved.shift);
      }
    } else if (known.current) {
      show(known.current);
    }
    const { shift: data, error: queryError } = await loadOpenShift(supabase, userId);

    if (queryError) {
      setError(queryError);
      show(known.current);
      return;
    }

    if (!data) {
      if (await hasMirror()) {
        const saved = await loadOpenShift(supabase, userId, { localOnly: true });
        if (saved.shift) {
          show(saved.shift);
          return;
        }
      }
      const pending = (await readQueue().catch(() => [])).some(
        (item) => item.kind === "shift_open" && item.status !== "synced" && item.status !== "failed" && item.status !== "conflict",
      );
      if (pending && known.current) {
        show(known.current);
        return;
      }
    }

    setError(null);
    show(data);
  }, [show, userId]);

  useDomainSync(["shifts"], refreshShift);

  async function handleOpenShift(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (isPending) {
      return;
    }

    const openingMinor = parseMoneyInput(openingCash, currencyScale);
    if (openingMinor === null || openingMinor < 0) {
      setError("أدخل رصيد افتتاح صالحًا.");
      return;
    }

    setIsPending(true);
    setError(null);

    try {
      const supabase = createClient();
      const { shift: data, error: insertError } = await openCashierShift(
        supabase,
        userId,
        minorToDecimalString(openingMinor, currencyScale),
      );

      if (insertError || !data) {
        const message = insertError ?? "تعذر فتح الوردية. حاول مرة أخرى.";
        console.error("open shift failed", message);
        setError(message);
        return;
      }

      show(data);
      onOpened?.();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "تعذر فتح الوردية. حاول مرة أخرى.";
      console.error("open shift failed", cause);
      setError(message);
    } finally {
      setIsPending(false);
    }
  }

  if (isLoading || shift || !mounted) {
    return null;
  }

  return createPortal(
    <div className="pos-shift-modal fixed inset-0 z-[70] flex items-center justify-center overflow-x-clip overflow-y-auto bg-zinc-900/50 p-4" dir="rtl">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="open-shift-title"
        className="app-overlay relative z-10 my-auto max-h-[min(90dvh,36rem)] w-full max-w-md overflow-y-auto rounded-2xl border border-zinc-200/80 bg-white p-6 text-zinc-900 shadow-lg"
      >
        <h2 id="open-shift-title" className="text-base font-semibold text-zinc-900">
          فتح وردية جديدة
        </h2>
        <p className="mt-1.5 text-sm text-zinc-600">
          أدخل النقد الموجود في الدرج لبدء البيع.
        </p>

        <form className="mt-5 space-y-4" onSubmit={handleOpenShift} noValidate>
          <div className="space-y-2">
            <label htmlFor="opening-cash" className="block text-sm font-medium text-zinc-900">
              رصيد الافتتاح
            </label>
            <input
              id="opening-cash"
              inputMode="decimal"
              dir="ltr"
              value={openingCash}
              onChange={(event) => setOpeningCash(event.target.value)}
              className="app-field"
              autoFocus
            />
          </div>

          {error ? (
            <p role="alert" className="text-sm font-medium text-zinc-900">
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={isPending}
            className="btn-primary w-full"
          >
            <Icon icon={LockOpen} />
            {isPending ? "جارٍ فتح الوردية..." : "فتح الوردية"}
          </button>
        </form>
      </section>
    </div>,
    document.body,
  );
}
