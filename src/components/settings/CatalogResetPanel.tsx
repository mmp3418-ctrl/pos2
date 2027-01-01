"use client";

import { FormEvent, useCallback, useRef, useState } from "react";
import { PackageMinus } from "lucide-react";

import { SettingsFeedback, SettingsSection } from "@/components/settings/SettingsSection";
import { SetupField } from "@/components/setup/SetupField";
import { Dialog } from "@/components/ui/Dialog";
import { Icon } from "@/components/ui/Icon";
import {
  CATALOG_RESET_CONFIRMATION,
  isCatalogResetConfirmed,
  requestCatalogReset,
} from "@/lib/setup/catalog-reset";
import { useAppSync } from "@/providers/AppSyncProvider";

export function CatalogResetPanel() {
  const { profile } = useAppSync();
  const isAdmin = profile.role === "admin";
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const running = useRef(false);

  const close = useCallback(() => {
    if (!running.current) {
      setOpen(false);
    }
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current || !isCatalogResetConfirmed(confirmation)) {
      return;
    }

    running.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await requestCatalogReset(confirmation.trim());
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setSuccess("تم تصفير المنتجات والمخزون والمرتجعات. بقيت المبيعات والديون والورديات والمستخدمون كما هي.");
      setOpen(false);
    } catch (cause) {
      console.warn("catalog reset failed", cause);
      setError("تعذر تصفير المنتجات والمخزون والمرتجعات.");
    } finally {
      running.current = false;
      setPending(false);
    }
  }

  return (
    <SettingsSection
      title="تصفير المنتجات والمخزون والمرتجعات"
      description="يحذف الأصناف وحركات المخزون والمرتجعات فقط. تبقى المبيعات والديون والورديات والإعدادات والمستخدمون."
      action={
        <button
          type="button"
          disabled={!isAdmin}
          onClick={() => {
            setConfirmation("");
            setError(null);
            setSuccess(null);
            setOpen(true);
          }}
          className="btn-secondary"
        >
          <Icon icon={PackageMinus} />
          تصفير المنتجات والمخزون والمرتجعات
        </button>
      }
    >
      <p className="text-muted">
        {isAdmin ? "لا يمكن التراجع عن هذا الإجراء." : "هذا الإجراء متاح لحساب المدير فقط."}
      </p>
      <SettingsFeedback error={error} success={success} />

      <Dialog title="تصفير المنتجات والمخزون والمرتجعات" open={open} onClose={close}>
        <form className="space-y-5" onSubmit={handleSubmit} noValidate>
          <p className="leading-7">
            ستُحذف المنتجات وحركات المخزون والمرتجعات من القاعدة ومن ذاكرة هذا الجهاز. لن تُحذف فواتير المبيعات أو الديون أو الورديات أو إعدادات المتجر أو حسابات المستخدمين.
          </p>
          <SetupField
            label={`اكتب «${CATALOG_RESET_CONFIRMATION}» للتأكيد`}
            placeholder={CATALOG_RESET_CONFIRMATION}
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
              disabled={pending || !isCatalogResetConfirmed(confirmation)}
              className="btn-primary"
            >
              {pending ? "جارٍ التصفير..." : "تأكيد التصفير"}
            </button>
          </div>
        </form>
      </Dialog>
    </SettingsSection>
  );
}
