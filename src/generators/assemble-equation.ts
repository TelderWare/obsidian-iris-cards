/** Encode Assemble Equation into Q/A fields. Q = title, A = equation with *terms*. */
export function encodeAssembleEquation(ae: { title: string; equation: string }): { question: string; answer: string } {
  return { question: ae.title, answer: ae.equation };
}
