'use strict';
// SMS text maths: GSM-7 vs UCS-2 detection, part counting and Infobip-style transliteration.
const GSM = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXT = '^{}\[~]|€\f';
const isGsm = (t) => { for (const ch of String(t)) if (!GSM.includes(ch) && !GSM_EXT.includes(ch)) return false; return true; };
function count(text) {
  const t = String(text == null ? '' : text);
  if (isGsm(t)) { let n = 0; for (const ch of t) n += GSM_EXT.includes(ch) ? 2 : 1; const parts = n <= 160 ? 1 : Math.ceil(n / 153); return { encoding: 'GSM7', length: n, parts: Math.max(1, parts), remaining: (n <= 160 ? 160 : parts * 153) - n }; }
  const n = t.length; const parts = n <= 70 ? 1 : Math.ceil(n / 67); return { encoding: 'UCS2', length: n, parts: Math.max(1, parts), remaining: (n <= 70 ? 70 : parts * 67) - n };
}
const MAPS = {
  GREEK: { 'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X', 'α': 'A', 'β': 'B', 'γ': 'Γ', 'δ': 'Δ', 'ε': 'E', 'ζ': 'Z', 'η': 'H', 'θ': 'Θ', 'ι': 'I', 'κ': 'K', 'λ': 'Λ', 'μ': 'M', 'ν': 'N', 'ξ': 'Ξ', 'ο': 'O', 'π': 'Π', 'ρ': 'P', 'σ': 'Σ', 'ς': 'Σ', 'τ': 'T', 'υ': 'Y', 'φ': 'Φ', 'χ': 'X', 'ψ': 'Ψ', 'ω': 'Ω', 'ά': 'A', 'έ': 'E', 'ή': 'H', 'ί': 'I', 'ό': 'O', 'ύ': 'Y', 'ώ': 'Ω' },
  CYRILLIC: { 'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'sch', 'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya', 'і': 'i', 'ї': 'yi', 'є': 'ye', 'ґ': 'g', 'ђ': 'dj', 'ј': 'j', 'љ': 'lj', 'њ': 'nj', 'ћ': 'c', 'џ': 'dz' },
  MISC: { 'ı': 'i', 'İ': 'I', 'ş': 's', 'Ş': 'S', 'ğ': 'g', 'Ğ': 'G', 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D', 'ð': 'd', 'þ': 'th', 'œ': 'oe', 'Œ': 'OE', '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '...', '\u00a0': ' ' },
};
// Infobip "transliteration": replace characters outside GSM-7 with close GSM-7 ones so the SMS stays 160 characters per part.
function transliterate(text, alphabet) {
  const a = String(alphabet || '').toUpperCase(); if (!a || a === 'NONE') return String(text);
  let out = '';
  for (const ch of String(text)) {
    if (GSM.includes(ch) || GSM_EXT.includes(ch)) { out += ch; continue; }
    const lower = ch.toLowerCase();
    let r = MAPS.MISC[ch];
    if (r == null && (a === 'GREEK' || a === 'ALL')) r = MAPS.GREEK[ch];
    if (r == null && ['CYRILLIC', 'SERBIAN_CYRILLIC', 'BULGARIAN_CYRILLIC', 'ALL'].includes(a)) { r = MAPS.CYRILLIC[lower]; if (r != null && ch !== lower) r = r.charAt(0).toUpperCase() + r.slice(1); }
    if (r == null) { const base = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); r = (base !== ch && isGsm(base)) ? base : null; }
    out += r == null ? (a === 'NON_UNICODE' || a === 'ALL' ? '?' : ch) : r;
  }
  return out;
}
module.exports = { isGsm, count, transliterate };
