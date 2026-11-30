import { describe, expect, it } from "vitest";
import { normalize, tokens } from "../src/text.js";

describe("normalize", () => {
  it("treats Turkish spellings, ASCII spellings and case the same", () => {
    expect(normalize("KADIKÖY")).toBe("kadikoy");
    expect(normalize("Kadıköy")).toBe("kadikoy");
    expect(normalize("kadikoy")).toBe("kadikoy");
  });

  it("handles dotted and dotless I correctly", () => {
    expect(normalize("İSTANBUL")).toBe("istanbul");
    expect(normalize("ŞİŞLİ")).toBe("sisli");
    expect(normalize("Sisli")).toBe("sisli");
  });

  it("strips the remaining Turkish letters and collapses punctuation", () => {
    expect(normalize("Çağlayan - Üsküdar/Beşiktaş")).toBe("caglayan uskudar besiktas");
    expect(normalize("  4. LEVENT   METRO ")).toBe("4 levent metro");
  });

  it("splits into tokens", () => {
    expect(tokens("Kadıköy İskele")).toEqual(["kadikoy", "iskele"]);
    expect(tokens("  ")).toEqual([]);
  });
});
