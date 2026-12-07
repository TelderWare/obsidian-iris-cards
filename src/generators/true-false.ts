// ─── Paired encoding ───────────────────────────────────────────────────

export function encodeTFPair(trueStatement: string, falseStatement: string): { question: string; answer: string } {
  return {
    question: `TRUE: ${trueStatement}\nFALSE: ${falseStatement}`,
    answer: "",
  };
}

export function decodeTFPair(question: string): { trueStatement: string; falseStatement: string } | null {
  const idx = question.indexOf("\nFALSE: ");
  if (idx === -1 || !question.startsWith("TRUE: ")) return null;
  return { trueStatement: question.slice(6, idx), falseStatement: question.slice(idx + 8) };
}
