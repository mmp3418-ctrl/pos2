export function getCustomerErrorMessage(
  error: { message?: string; code?: string } | null,
  fallback: string,
): string {
  const message = error?.message?.trim() ?? "";

  if (
    (message.includes("record_customer_payment") &&
      message.includes("Could not find the function")) ||
    (message.includes("pay_pos_debt") && message.includes("Could not find the function")) ||
    error?.code === "PGRST202"
  ) {
    return "تعذر تسجيل الدفعة في القاعدة الآن. ستُعاد المحاولة من طابور المزامنة.";
  }

  if (message.includes("is_active") && message.includes("does not exist")) {
    return "تغيير حالة العميل غير متاح حاليًا. يلزم تحديث قاعدة البيانات (008).";
  }

  if (message) {
    return message.replace(/^.*ERROR:\s*/i, "");
  }

  return fallback;
}
