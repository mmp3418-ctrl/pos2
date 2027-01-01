import { sendDrawerToPrintBridge } from "@/lib/hardware/print-bridge";
import { escPosDrawerKick } from "@/lib/hardware/escpos";
import { sendBytesToRole } from "@/lib/hardware/pairing";
import { sendRawToThermal } from "@/lib/hardware/printerManager";
import { appendHardwareLog, loadHardwareRegistry } from "@/lib/hardware/storage";
import type { HardwareActionResult } from "@/lib/hardware/types";

export async function openCashDrawer(): Promise<HardwareActionResult> {
  const registry = loadHardwareRegistry();
  const drawer = registry.cash_drawer;
  const printer = registry.thermal_80mm;

  if (await sendDrawerToPrintBridge()) {
    appendHardwareLog("تم إرسال أمر فتح الدرج إلى جسر الطباعة.");
    return { ok: true, message: "" };
  }

  const printerReady = printer.transport === "usb" || printer.transport === "bluetooth" || printer.transport === "serial";
  const printerPulse = printerReady
    ? (await sendRawToThermal(escPosDrawerKick(0))) || (await sendRawToThermal(escPosDrawerKick(1)))
    : false;

  if (printerPulse) {
    appendHardwareLog("تم إرسال نبضة فتح الدرج عبر الطابعة الحرارية.");
    return { ok: true, message: "" };
  }

  const dedicatedPulse =
    drawer.transport === "usb" || drawer.transport === "serial" || drawer.transport === "bluetooth"
      ? await sendBytesToRole("cash_drawer", escPosDrawerKick())
      : false;

  if (dedicatedPulse) {
    appendHardwareLog("تم إرسال نبضة فتح الدرج عبر القناة المباشرة.");
    return { ok: true, message: "" };
  }

  appendHardwareLog("سُجّلت محاولة فتح الدرج دون نبضة جهاز.");
  return { ok: true, usedFallback: true, message: "" };
}
