"use server";

import { revalidatePath } from "next/cache";

export async function revalidateAppData(): Promise<void> {
  revalidatePath("/", "layout");
  revalidatePath("/pos");
  revalidatePath("/products");
  revalidatePath("/sales");
  revalidatePath("/customers");
  revalidatePath("/expenses");
  revalidatePath("/purchases");
  revalidatePath("/reports");
  revalidatePath("/settings");
  revalidatePath("/hardware");
  revalidatePath("/devices");
}
