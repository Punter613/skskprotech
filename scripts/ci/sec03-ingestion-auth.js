'use strict';

const { classifyProject } = require('./sec03-project-classification');

async function verifyIngestionAuth(env, loadClient) {
  if (classifyProject(env.SUPABASE_URL) !== 'production') {
    return 'PROJECT_REJECTED';
  }

  const key = env.SUPABASE_SERVICE_ROLE_KEY;

  if (typeof key !== 'string' ||
      !/^sb_secret_[A-Za-z0-9_-]+$/.test(key)) {
    return 'CREDENTIAL_REJECTED';
  }

  if (env.SUPABASE_KEY || env.SUPABASE_ANON_KEY) {
    return 'CONFIG_REJECTED';
  }

  try {
    const { supabase } = loadClient();

    if (!supabase) return 'AUTH_FAILED';

    const result = await supabase
      .from('service_jobs')
      .select('job_id', { head: true })
      .limit(0)
      .abortSignal(AbortSignal.timeout(15000));

    return result.error || result.status !== 200
      ? 'AUTH_FAILED'
      : 'PASS';
  } catch {
    return 'AUTH_FAILED';
  }
}

module.exports = { verifyIngestionAuth };
