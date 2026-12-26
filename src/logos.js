// Channel logos kept on this server: image files in <data>/logos, set on a channel as "/logos/<file>". The path is
// stored without a host, so each client gets a link on the address it reached Basic Cable by (home network, VPN...).

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

/** A channel's logo as a full URL, or '' when it has none. */
export function logoUrl(base, channel) {
  const logo = channel.logo || '';
  return logo.startsWith('/') ? base + logo : logo;
}

/** The logo file by that name: its path, size and type, or null. */
export function logoFile(name) {
  const type = TYPES[path.extname(name).toLowerCase()];
  if (!type || !/^[\w-][\w.-]*$/.test(name)) return null;
  const file = path.join(config.dataDir, 'logos', name);
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? { file, type, size: stat.size } : null;
  } catch { return null; }
}
