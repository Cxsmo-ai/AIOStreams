import type { DebridFile } from './base.js';

export function isDiscImage(name?: string) {
  return /\.iso$/i.test(name ?? '');
}

// A release name alone does not establish that the delivered asset has menus.
export function discLabel(filename?: string, release = '') {
  if (!filename) return '';
  if (/\.m2ts$/i.test(filename)) return 'M2TS clip · No interactive menus';
  if (!isDiscImage(filename)) return '';
  const context = release + ' ' + filename;
  const bluray = /\b(?:blu[ ._-]?ray|bdmv|bd(?:25|50|66|100)|uhdbd)\b/i.test(
    context
  );
  const uhd = /\b(?:uhd|2160p|4k|uhdbd)\b/i.test(context);
  const kind = bluray ? (uhd ? 'UHD Blu-ray' : 'Blu-ray') : 'Disc';
  const disc = filename.match(/\b(?:disc|disk|bd|d)[ ._-]?0?([1-9]\d?)\b/i);
  const number =
    disc && !/^(25|50|66|100)$/.test(disc[1]) ? ' · Disc ' + disc[1] : '';
  return kind + ' ISO' + number + ' · Interactive menus unverified';
}

export function discImages(files: DebridFile[] | undefined) {
  const seen = new Set<number>();
  return (files ?? []).filter((f) => {
    if (
      !isDiscImage(f.name) ||
      f.complete === false ||
      f.size <= 0 ||
      f.index === undefined ||
      !Number.isSafeInteger(f.index) ||
      f.index < 0 ||
      seen.has(f.index) ||
      /(?:^|[\\/._ -])(?:sample|trailer|preview)(?:[\\/._ -]|$)/i.test(f.name!)
    )
      return false;
    seen.add(f.index);
    return true;
  });
}
