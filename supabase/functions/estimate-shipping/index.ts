import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { buildEstimator } from './handler.ts';

const key = (name: string) => (Deno.env.get(name) || '').trim().replace(/^["']|["']$/g, '');
const db = createClient(key('SUPABASE_URL'), key('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false, autoRefreshToken: false },
});

Deno.serve(buildEstimator({
  async settings() {
    const { data, error } = await db.from('settings').select('key, value')
      .in('key', ['delivery_settings', 'pickup_address']);
    if (error) throw error;
    return data;
  },
  fetchImpl: fetch,
  tomtomApiKey: key('TOMTOM_API_KEY'),
  geoapifyApiKey: key('GEOAPIFY_API_KEY'),
}));
