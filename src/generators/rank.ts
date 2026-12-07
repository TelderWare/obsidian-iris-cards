export interface RankResult {
  property: string;
  items: string[];
}

/** Encode Rank into Q/A fields. Q = property adjective, A = JSON array ordered least→most. */
export function encodeRank(r: RankResult): { question: string; answer: string } {
  return { question: r.property, answer: JSON.stringify(r.items) };
}

/** Decode stored Rank fields. */
export function decodeRank(question: string, answer: string): RankResult {
  let items: string[];
  try { items = JSON.parse(answer); } catch { throw new Error("Invalid rank JSON"); }
  if (!Array.isArray(items)) throw new Error("Rank answer is not an array");
  return { property: question, items };
}
