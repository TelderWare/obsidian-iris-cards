export interface CorrectMistakeResult {
  incorrect: string;
  corrected: string;
}

// ─── Number-range distractor decoding ───────────────────────────────────────

/**
 * Replaces {correct|min..max} tokens in a question string with a randomly
 * chosen distractor. The pick is written to `rs` on first call and reused on
 * subsequent calls so previews are stable within a session.
 *
 * Scientific notation cards use two independent tokens — one for the
 * coefficient and one for the exponent — handled identically by this function.
 */
export function decodeNumberRanges(question: string, rs: Record<string, unknown>): string {
  const TOKEN_RE = /\{([-+]?\d*\.?\d+)\|([-+]?\d*\.?\d+)\.\.([-+]?\d*\.?\d+)\}/g;
  let tokenIdx = 0;
  return question.replace(TOKEN_RE, (_match, correctStr: string, minStr: string, maxStr: string) => {
    const correct = parseFloat(correctStr);
    const min = parseFloat(minStr);
    const max = parseFloat(maxStr);
    if (isNaN(correct) || isNaN(min) || isNaN(max) || min >= max) return correctStr;

    const key = `nrDistractor_${tokenIdx++}`;
    if (rs[key] === undefined) rs[key] = pickDistractor(correct, correctStr, min, max);

    const decimalPlaces = correctStr.includes(".") ? correctStr.split(".")[1].length : 0;
    return (rs[key] as number).toFixed(decimalPlaces);
  });
}

function pickDistractor(correct: number, correctStr: string, min: number, max: number): number {
  const decimalPlaces = correctStr.includes(".") ? correctStr.split(".")[1].length : 0;
  const scale = Math.pow(10, decimalPlaces);
  const iMin = Math.round(min * scale);
  const iMax = Math.round(max * scale);
  const iCorrect = Math.round(correct * scale);

  const total = iMax - iMin + 1;
  if (total <= 0) return min;

  const correctInRange = iCorrect >= iMin && iCorrect <= iMax;
  const available = correctInRange ? total - 1 : total;
  if (available <= 0) return iMin / scale;

  const idx = Math.floor(Math.random() * available);
  const pick = correctInRange && idx >= iCorrect - iMin ? iMin + idx + 1 : iMin + idx;
  return pick / scale;
}
