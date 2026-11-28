"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";

export async function signOut() {
  const supabase = await createClient();

  await supabase.auth.signOut();

  redirect("/sign-in");
}

export async function saveMerchantProfile(formData: FormData) {
  const businessName = String(
    formData.get("business_name") ?? ""
  ).trim();

  if (businessName.length < 2 || businessName.length > 100) {
    redirect("/dashboard?error=invalid_name");
  }

  const supabase = await createClient();

  const { data, error: authError } = await supabase.auth.getClaims();

  const userId = data?.claims?.sub;

  if (authError || typeof userId !== "string") {
    redirect("/sign-in");
  }

  const { error } = await supabase
    .from("merchant_profiles")
    .upsert(
      {
        id: userId,
        business_name: businessName,
      },
      {
        onConflict: "id",
      }
    );

  if (error) {
    console.error("Merchant profile save failed:", error.message);
    redirect("/dashboard?error=save_failed");
  }

  revalidatePath("/dashboard");
  redirect("/dashboard?profile=saved");
}
