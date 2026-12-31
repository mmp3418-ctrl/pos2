export function getSaleErrorMessage(error: { code?: string; message?: string } | null): string {
  const message = error?.message?.trim();

  if (error?.code === "PGRST202" || error?.code === "PGRST203" || error?.code === "42703" || error?.code === "42883") {
    return "هذه العملية غير متاحة في قاعدة البيانات. يلزم تحديث قاعدة البيانات.";
  }

  if (!message) {
    return "تعذر إتمام البيع. حاول مرة أخرى.";
  }

  const cleaned = message.replace(/^.*ERROR:\s*/i, "").replace(/\s+/g, " ").trim();

  if (
    cleaned.includes("invalid input value for enum") ||
    cleaned.includes("payment_method")
  ) {
    return "طريقة الدفع هذه غير متاحة حاليًا. يلزم تحديث قاعدة البيانات.";
  }

  return cleaned;
}
