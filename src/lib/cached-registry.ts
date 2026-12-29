import "server-only";
import { unstable_cache } from "next/cache";
import { createClient } from "@supabase/supabase-js";
import { clientEnv } from "@/lib/env";
import type { Database, Tables } from "@/types/database";

const REGISTRY_TAG = "mujeeb:registry";
const MEMORY_TTL_MS = 60_000;

/** Anonymous, session-free client. Safe to use inside a cached function. */
function publicClient() {
  return createClient<Database>(clientEnv.NEXT_PUBLIC_SUPABASE_URL, clientEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export interface RegistrySnapshot {
  models: Tables<"models">[];
  providers: Tables<"providers">[];
  plans: Tables<"plans">[];
  planEntitlements: Array<{ plan_id: string; feature_key: string; value: Tables<"plan_entitlements">["value"] }>;
  featureFlags: Record<string, boolean>;
  settings: Record<string, Tables<"system_settings">["value"]>;
}

/**
 * In-memory isolate cache + in-flight deduplication.
 *
 * On Cloudflare Workers (where OpenNext's default incremental cache is a no-op
 * without R2/KV), `unstable_cache` alone re-runs all 6 Supabase queries on
 * every call — quickly exhausting the 50-subrequest per-invocation limit on
 * `/api/chat`. Caching the snapshot in memory for 60s and deduplicating
 * concurrent calls keeps subrequests minimal and chat latency low.
 */
let memorySnapshot: { data: RegistrySnapshot; expiresAt: number } | null = null;
let inflightSnapshot: Promise<RegistrySnapshot> | null = null;

async function loadRegistry(): Promise<RegistrySnapshot> {
  const supabase = publicClient();

  const [models, providers, plans, planEntitlements, flags, settings] = await Promise.all([
    supabase.from("models").select("*").order("priority", { ascending: false }),
    supabase.from("providers").select("*"),
    supabase.from("plans").select("*").order("sort_order", { ascending: true }),
    supabase.from("plan_entitlements").select("plan_id, feature_key, value"),
    supabase.from("feature_flags").select("key, enabled"),
    supabase.from("system_settings").select("key, value"),
  ]);

  const snapshot: RegistrySnapshot = {
    models: models.data ?? [],
    providers: providers.data ?? [],
    plans: plans.data ?? [],
    planEntitlements: planEntitlements.data ?? [],
    featureFlags: Object.fromEntries((flags.data ?? []).map((row) => [row.key, row.enabled])),
    settings: Object.fromEntries((settings.data ?? []).map((row) => [row.key, row.value])),
  };

  // Only cache valid non-empty snapshots so transient network errors don't poison the isolate.
  if (snapshot.models.length > 0 && snapshot.providers.length > 0) {
    memorySnapshot = { data: snapshot, expiresAt: Date.now() + MEMORY_TTL_MS };
  }

  return snapshot;
}

const nextCachedRegistry = unstable_cache(loadRegistry, ["mujeeb-registry"], {
  tags: [REGISTRY_TAG],
  revalidate: 60,
});

export async function getRegistry(): Promise<RegistrySnapshot> {
  if (memorySnapshot && Date.now() < memorySnapshot.expiresAt) {
    return memorySnapshot.data;
  }
  if (inflightSnapshot) {
    return inflightSnapshot;
  }
  inflightSnapshot = nextCachedRegistry()
    .then((snapshot) => {
      if (snapshot.models.length > 0 && snapshot.providers.length > 0) {
        memorySnapshot = { data: snapshot, expiresAt: Date.now() + MEMORY_TTL_MS };
      }
      return snapshot;
    })
    .finally(() => {
      inflightSnapshot = null;
    });
  return inflightSnapshot;
}

/**
 * Drops the cached snapshot. Call from every admin action that edits
 * models, providers, plans, entitlements, flags or settings.
 */
export async function revalidateRegistry(): Promise<void> {
  memorySnapshot = null;
  inflightSnapshot = null;
  const { revalidateTag } = await import("next/cache");
  revalidateTag(REGISTRY_TAG);
}
