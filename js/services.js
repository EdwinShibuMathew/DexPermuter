import { createApiClient, createCompatibilityCache, validateResource } from './api.js';
import { createResourceCache } from './storage/resource-cache.js';
import { createIndexedDbCache } from './storage/indexeddb-cache.js';
import { createLegacyCache } from './storage/legacy-cache.js';
import { createTeamStorage } from './storage/team-storage.js';
import { createTeamRepository } from './teams.js';
import { CACHE_INTEGRATION_ENABLED, API_CACHE_BACKEND } from './storage/config.js';

export function createServices({ enabled = CACHE_INTEGRATION_ENABLED, backend = API_CACHE_BACKEND } = {}) {
  if (!enabled) {
    return {
      client: createApiClient({ cache: createCompatibilityCache() }),
      repository: createTeamRepository({ adapter: createTeamStorage() }),
    };
  }
  const adapter = backend === 'indexeddb' ? createIndexedDbCache({ validateResource }) : undefined;
  const cache = createResourceCache({ validateResource, adapter });
  const legacy = createLegacyCache({ cache, validateResource });
  const bridged = {
    ...cache,
    peek(url) { return cache.peek(url) ?? legacy.promote(url); },
  };
  const client = createApiClient({ cache: bridged });
  const repository = createTeamRepository({ adapter: createTeamStorage({ recoverLegacyQuota: legacy.recoverQuota }) });
  void legacy.migrate();
  return { client, repository };
}
