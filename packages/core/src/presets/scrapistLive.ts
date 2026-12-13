import type { Manifest } from '../db/schemas.js';

// Project after cache retrieval: never mutate a manifest shared with Custom.
export function liveManifest(manifest: Manifest): Manifest {
  return {
    ...manifest,
    types: ['tv'],
    catalogs: manifest.catalogs?.filter((row) => row.type === 'tv'),
    addonCatalogs: [],
    resources: manifest.resources.flatMap((resource) => {
      const entry =
        typeof resource === 'string'
          ? { name: resource, types: manifest.types }
          : resource;
      if (
        !['catalog', 'meta', 'stream'].includes(entry.name) ||
        !entry.types.includes('tv')
      )
        return [];
      return [{ ...entry, types: ['tv'] }];
    }),
  };
}
