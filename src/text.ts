/**
 * Normalize text for matching: Turkish-aware lowercasing, accents stripped,
 * punctuation collapsed. "KADIKÖY", "Kadıköy" and "kadikoy" all become "kadikoy".
 *
 * İETT data mixes spellings (e.g. district "Kadiköy", "Sisli"), so every
 * comparison goes through this.
 */
export function normalize(text: string): string {
  return text
    .toLocaleLowerCase("tr-TR") // İ -> i, I -> ı
    .replace(/ı/g, "i") // dotless i has no decomposition, map it by hand
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // ö -> o, ş -> s, ç -> c, ğ -> g, ü -> u
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function tokens(text: string): string[] {
  const n = normalize(text);
  return n ? n.split(" ") : [];
}
