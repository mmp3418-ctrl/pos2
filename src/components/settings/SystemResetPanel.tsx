"use client";

import { FormEvent, useCallback, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";

import { SettingsFeedback, SettingsSection } from "@/components/settings/SettingsSection";
import { SetupField } from "@/components/setup/SetupField";
import { Dialog } from "@/components/ui/Dialog";
import { Icon } from "@/components/ui/Icon";
import { countUnsynced } from "@/lib/offline/reconnect-sync";
import { hydrateOfflineSales, pendingOfflineSales } from "@/lib/pos/offline-queue";
import { clearOperationalDataAndRestart, requestSystemReset } from "@/lib/setup/client";
import { RESET_CONFIRMATION, isResetConfirmed } from "@/lib/setup/validation";
import { useAppSync } from "@/providers/AppSyncProvider";

export function SystemResetPanel() {
  const { storeSettings, profile } = useAppSync();
  const isAdmin = profile.role === "admin";
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [localOnly, setLocalOnly] = useState(false);
  const [unsynced, setUnsynced] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const running = useRef(false);

  const close = useCallback(() => {
    if (!running.current) {
      setOpen(false);
    }
  }, []);

  function start() {
    setConfirmation("");
    setLocalOnly(!storeSettings.setup_tracked);
    setError(null);
    setUnsynced(pendingOfflineSales().length);
    setOpen(true);
    void hydrateOfflineSales()
      .then(() => countUnsynced())
      .then(setUnsynced)
      .catch((cause: unknown) => console.warn("counting unsynced operations failed", cause));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current || !isResetConfirmed(confirmation)) {
      return;
    }

    running.current = true;
    setPending(true);
    setError(null);
    try {
      if (!localOnly) {
        const result = await requestSystemReset(confirmation.trim(), true);
        if (!result.ok) {
          if (result.code === "migration_missing") {
            setLocalOnly(true);
            setConfirmation("");
          }
          setError(result.error ?? "تعذر تصفير المنظومة.");
          running.current = false;
          setPending(false);
          return;
        }
      }
      await clearOperationalDataAndRestart();
    } catch (cause) {
      console.warn("system reset failed", cause);
      setError("انقطع الاتصال أثناء التصفير. أعد تحميل الصفحة للتحقق قبل المحاولة مجددًا.");
      running.current = false;
      setPending(false);
    }
  }

  const blocked = storeSettings.setup_tracked && !isAdmin;

  return (
    <SettingsSection
      title="تصفير المنظومة"
      description="يمسح بيانات التشغيل ويعيد تشغيل المنظومة. تبقى هوية المتجر وحسابات المستخدمين."
      action={
        <button type="button" disabled={blocked} onClick={start} className="btn-secondary">
          <Icon icon={RotateCcw} />
          تصفير المنظومة بالكامل
        </button>
      }
    >
      <p className="text-muted">
        {blocked
          ? "هذا الإجراء متاح لحساب المدير فقط."
          : storeSettings.setup_tracked
            ? "لا يمكن التراجع عن هذا الإجراء."
            : "تصفير قاعدة البيانات يتطلب دالة التصفير. المتاح حاليًا مسح بيانات التشغيل على هذا الجهاز فقط."}
      </p>

      <Dialog title="تصفير المنظومة بالكامل" open={open} onClose={close}>
        <form className="space-y-5" onSubmit={handleSubmit} noValidate>
          <p className="leading-7">
            {localOnly
              ? "ستُمسح بيانات التشغيل على هذا الجهاز: المنتجات والمخزون والمبيعات والمرتجعات والديون والورديات وسجلات العمليات. تبقى هوية المتجر وحسابات المستخدمين، ثم تفتح شاشة تسجيل الدخول."
              : "ستُحذف نهائيًا المنتجات والمخزون والمبيعات والمرتجعات والعملاء والديون والورديات والمصروفات والمشتريات، وتُمسح ذاكرة التشغيل على هذا الجهاز. تبقى اسم المتجر والشعار والعنوان والعملة وهوية الإيصال والطابعة وحسابات المستخدمين."}
          </p>

          {unsynced > 0 ? (
            <p role="alert" className="rounded-xl bg-surface-raised px-4 py-3 font-medium">
              ستضيع فواتير محفوظة على هذا الجهاز لم تُزامن بعد:{" "}
              <span className="tabular-nums">{unsynced}</span>
            </p>
          ) : null}

          <SetupField
            label={`اكتب «${RESET_CONFIRMATION}» للتأكيد`}
            placeholder={RESET_CONFIRMATION}
            autoComplete="off"
            value={confirmation}
            disabled={pending}
            onChange={(event) => setConfirmation(event.target.value)}
          />

          <SettingsFeedback error={error} />

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button type="button" disabled={pending} onClick={close} className="btn-secondary">
              إلغاء
            </button>
            <button
              type="submit"
              disabled={pending || !isResetConfirmed(confirmation)}
              className="btn-primary"
            >
              {localOnly ? "مسح بيانات الجهاز" : "تأكيد التصفير النهائي"}
            </button>
          </div>
        </form>
      </Dialog>
    </SettingsSection>
  );
}
