// Width and height from an image file's header, or null when the format or file isn't understood.
export function imageSize(b, ext) {
  const u16 = (o, le) => le ? b[o] | b[o + 1] << 8 : b[o] << 8 | b[o + 1];
  const u32 = (o, le) => le ? (b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24) >>> 0 : (b[o] << 24 | b[o + 1] << 16 | b[o + 2] << 8 | b[o + 3]) >>> 0;
  const ascii = (o, n) => String.fromCharCode(...b.subarray(o, o + n));
  const ok = (width, height) => width > 0 && height > 0 ? { width, height } : null;
  if (b.length < 10) return null;
  if (b[0] === 0x89 && ascii(1, 3) === "PNG") return ok(u32(16), u32(20));
  if (ascii(0, 3) === "GIF") return ok(u16(6, true), u16(8, true));
  if (ascii(0, 2) === "BM") return ok(u32(18, true), Math.abs(u32(22, true) | 0));
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4);
    if (kind === "VP8 ") return ok(u16(26, true) & 0x3fff, u16(28, true) & 0x3fff);
    if (kind === "VP8L") { const v = u32(21, true); return ok((v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1); }
    if (kind === "VP8X") return ok(1 + (b[24] | b[25] << 8 | b[26] << 16), 1 + (b[27] | b[28] << 8 | b[29] << 16));
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let o = 2; o + 9 < b.length;) {
      if (b[o] !== 0xff) { o++; continue; }
      const marker = b[o + 1];
      if (marker === 0xff) { o++; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ok(u16(o + 7), u16(o + 5));
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
      o += 2 + u16(o + 2);
    }
    return null;
  }
  if (u16(0, true) === 0 && u16(2, true) === 1) return ok(b[6] || 256, b[7] || 256);
  if (ascii(0, 2) === "II" || ascii(0, 2) === "MM") {
    const le = b[0] === 0x49, ifd = u32(4, le), n = u16(ifd, le);
    let width = 0, height = 0;
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12, tag = u16(e, le), value = u16(e + 2, le) === 3 ? u16(e + 8, le) : u32(e + 8, le);
      if (tag === 256) width = value; else if (tag === 257) height = value;
    }
    return ok(width, height);
  }
  if (ext === "svg") {
    const text = ascii(0, Math.min(4096, b.length)), tag = text.match(/<svg\b[^>]*>/i)?.[0] ?? "";
    const attr = name => Number.parseFloat(tag.match(new RegExp(`\\s${name}\\s*=\\s*["']([\\d.]+)(px)?["']`, "i"))?.[1]);
    const box = tag.match(/viewBox\s*=\s*["'][\d.\s,-]*?([\d.]+)[\s,]+([\d.]+)\s*["']/i);
    return ok(attr("width") || Number(box?.[1]), attr("height") || Number(box?.[2]));
  }
  return null;
}
