/**
 * Strips any leading UTF-8 BOM (U+FEFF) and trims surrounding whitespace from
 * environment variable values so accidental BOM characters from Windows/clipboard
 * imports never break ByteString HTTP header encoding (e.g. Supabase `apikey`).
 */
export function sanitizeEnvValue(raw: string | undefined): string {
  return (raw ?? "").replace(/^\uFEFF+/, "").trim();
}

export function getSupabasePublicConfig(): {
  url: string;
  publishableKey: string;
} {
  // Reference NEXT_PUBLIC_* statically so Next.js Turbopack/Webpack inlines them
  // into client bundles at build time before runtime sanitization.
  const url = sanitizeEnvValue(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const publishableKey = sanitizeEnvValue(
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  );

  if (!url || !publishableKey) {
    throw new Error("Supabase public environment variables are missing.");
  }

  return { url, publishableKey };
}
