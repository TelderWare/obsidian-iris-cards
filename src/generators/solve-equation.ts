export interface SolveEquationKnown {
  name: string;
  symbol: string;
  min: number;
  max: number;
  units: string;
  sigfigs: number;
}

export interface SolveEquationTarget {
  name: string;
  symbol: string;
  units: string;
  sigfigs: number;
}

export interface SolveEquationResult {
  problem: string;
  knowns: SolveEquationKnown[];
  target: SolveEquationTarget;
  formula: string;
}

/** Encode a Solve Equation problem into Q/A fields for storage. */
export function encodeSolveEquation(se: SolveEquationResult): { question: string; answer: string } {
  const { formula, ...display } = se;
  return {
    question: JSON.stringify(display),
    answer: formula,
  };
}

/** Decode stored Solve Equation fields back into structured data. */
export function decodeSolveEquation(question: string, answer: string): SolveEquationResult {
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(question); } catch { throw new Error("Invalid solve-equation JSON"); }
  const problem = (parsed.problem ?? parsed.scenario ?? "") as string;
  const { scenario: _legacy, ...rest } = parsed as Record<string, unknown>;
  return { ...rest, problem, formula: answer } as SolveEquationResult;
}

/** Round a number to N significant figures. */
export function roundToSigFigs(num: number, sigfigs: number): number {
  if (num === 0) return 0;
  const d = Math.ceil(Math.log10(Math.abs(num)));
  const power = sigfigs - d;
  const magnitude = Math.pow(10, power);
  return Math.round(num * magnitude) / magnitude;
}

/** Generate concrete values for known variables within their ranges. */
export function randomizeKnowns(knowns: SolveEquationKnown[]): Record<string, number> {
  const values: Record<string, number> = {};
  for (const k of knowns) {
    const raw = k.min + Math.random() * (k.max - k.min);
    values[k.symbol] = roundToSigFigs(raw, k.sigfigs);
  }
  return values;
}

// evaluateFormula is imported from safe-math.ts (recursive descent parser, no Function constructor)
export { evaluateFormula } from "../safe-math";

/** Check if a user's numerical answer matches the expected value within sig-fig tolerance. */
export function checkNumericalAnswer(userAnswer: number, expected: number, sigfigs: number): boolean {
  const rounded = roundToSigFigs(expected, sigfigs);
  if (rounded === 0) return Math.abs(userAnswer) < 0.01;
  const relError = Math.abs(userAnswer - rounded) / Math.abs(rounded);
  return relError < 0.02;
}
