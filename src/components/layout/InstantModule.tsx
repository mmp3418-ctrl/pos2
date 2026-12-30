"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { PageHeader } from "@/components/ui/PageHeader";
import { idbGet } from "@/lib/cache/idb";
import {
  readModuleCache,
  subscribeSessionCache,
  writeModuleCache,
} from "@/lib/cache/session-cache";

type InstantModuleProps<T> = {
  cacheKey: string;
  title: string;
  load: () => Promise<T>;
  children: (data: T) => React.ReactNode;
  hideHeader?: boolean;
};

export function InstantModule<T>({
  cacheKey,
  title,
  load,
  children,
  hideHeader = false,
}: InstantModuleProps<T>) {
  const loadRef = useRef(load);
  const getCached = useCallback(() => readModuleCache<T>(cacheKey), [cacheKey]);
  const cached = useSyncExternalStore(subscribeSessionCache, getCached, () => null);
  const [fresh, setFresh] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const data = fresh ?? cached;

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    let loaded = false;
    const skipCache = () => cancelled || loaded;

    if (!readModuleCache<T>(cacheKey)) {
      void (async () => {
        const stored = await idbGet<T>(`module.${cacheKey}`);
        if (skipCache()) {
          return;
        }

        if (stored != null) {
          writeModuleCache(cacheKey, stored);
          setFresh(stored);
          return;
        }

        if (cacheKey === "settings") {
          const offlineSettings = await import("@/lib/offline-db").then(({ readOfflineStoreSettings }) =>
            readOfflineStoreSettings<T>(),
          );
          if (skipCache() || offlineSettings == null) {
            return;
          }
          writeModuleCache(cacheKey, offlineSettings);
          setFresh(offlineSettings);
        }
      })();
    }

    void loadRef.current()
      .then((next) => {
        if (cancelled) {
          return;
        }

        loaded = true;
        writeModuleCache(cacheKey, next);
        setFresh(next);
        setError(null);
      })
      .catch(async (loadError: unknown) => {
        if (cancelled) {
          return;
        }

        const local =
          readModuleCache<T>(cacheKey) ?? (await idbGet<T>(`module.${cacheKey}`));
        if (local != null) {
          writeModuleCache(cacheKey, local);
          setFresh(local);
          setError(null);
          return;
        }

        setError(
          loadError instanceof Error ? loadError.message : "تعذر تحميل الصفحة.",
        );
      });

    return () => {
      cancelled = true;
    };
  }, [cacheKey]);

  if (data) {
    return children(data);
  }

  return (
    <section className="space-y-4">
      {hideHeader ? null : <PageHeader title={title} />}
      {error ? (
        <p role="alert" className="text-sm font-medium text-foreground">
          {error}
        </p>
      ) : null}
    </section>
  );
}
