import { z } from 'zod';
import { TORBOX_PLAYBACK_QUALITIES } from './torbox-client.js';

export const TorboxRouteSchema = z.object({
  quality: z.enum(TORBOX_PLAYBACK_QUALITIES).default('native'),
  audioLanguage: z.string().default('auto'),
  subtitleLanguage: z.string().default('off'),
  appendFilename: z.boolean().default(false),
  torrentCacheAndPlay: z.boolean().optional(),
  usenetCacheAndPlay: z.boolean().optional(),
});
