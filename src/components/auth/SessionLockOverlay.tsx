"use client";

import { FormEvent, useEffect, useState, useSyncExternalStore } from "react";
import { Lock } from "lucide-react";

import { Icon } from "@/components/ui/Icon";

import { signIn } from "@/lib/auth/pos-auth";
import {
  loadSessionLockMinutes,
  SESSION_LOCK_EVENT,
} from "@/lib/settings/session-lock";
import { emitSyncEvent } from "@/lib/sync/bus";
import { hydrateWithin } from "@/lib/sync/hydrate";

function subscribeLockMinutes(onStoreChange: () => void) {
  window.addEventListener(SESSION_LOCK_EVENT, onStoreChange);
  window.addEventListener("storage", onStoreChange);
  return () => {
    window.removeEventListener(SESSION_LOCK_EVENT, onStoreChange);
    window.removeEventListener("storage", onStoreChange);
  };
}

export function SessionLockOverlay({ username }: { username: string }) {
  const minutes = useSyncExternalStore(
    subscribeLockMinutes,
    loadSessionLockMinutes,
    () => 0,
  );
  const [locked, setLocked] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  if (locked && minutes <= 0) {
    setLocked(false);
  }

  useEffect(() => {
    if (minutes <= 0) {
      return;
    }

    let timer = window.setTimeout(() => setLocked(true), minutes * 60_000);

    function bump() {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setLocked(true), minutes * 60_000);
    }

    window.addEventListener("pointerdown", bump);
    window.addEventListener("keydown", bump);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", bump);
      window.removeEventListener("keydown", bump);
    };
  }, [minutes]);

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) {
      return;
    }

    setPending(true);
    setError(null);
    const result = await signIn(username, password);
    setPending(false);

    if (!result.ok) {
      setError(result.error);
      return;
    }

    setPassword("");
    setLocked(false);
    void hydrateWithin(result.user).then(() => emitSyncEvent("all"));
  }

  if (!locked) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-background/95 p-4 backdrop-blur-md">
      <form className="app-card app-overlay w-full max-w-sm space-y-5 p-8" onSubmit={unlock} noValidate>
        <div>
          <h2 className="flex items-center gap-2.5 text-base font-semibold">
            <Icon icon={Lock} />
            الشاشة مقفلة
          </h2>
          <p className="mt-1.5 text-sm text-zinc-500">أدخل كلمة المرور للمتابعة.</p>
        </div>
        <label className="block space-y-2 text-sm">
          <span className="font-medium">كلمة المرور</span>
          <input
            type="password"
            value={password}
            autoComplete="current-password"
            onChange={(event) => setPassword(event.target.value)}
            className="app-field"
          />
        </label>
        {error ? (
          <p role="alert" className="text-sm font-medium text-foreground">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={pending}
          className="btn-primary w-full"
        >
          {pending ? "جارٍ التحقق..." : "فتح القفل"}
        </button>
      </form>
    </div>
  );
}
