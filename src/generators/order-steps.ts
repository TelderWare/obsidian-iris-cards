export interface OrderStepsResult {
  title: string;
  steps: string[];
}

/** Encode Order Steps into Q/A fields. Q = title, A = JSON array of steps in correct order. */
export function encodeOrderSteps(os: OrderStepsResult): { question: string; answer: string } {
  return { question: os.title, answer: JSON.stringify(os.steps) };
}

/** Decode stored Order Steps fields. */
export function decodeOrderSteps(question: string, answer: string): OrderStepsResult {
  let steps: string[];
  try { steps = JSON.parse(answer); } catch { throw new Error("Invalid order-steps JSON"); }
  if (!Array.isArray(steps)) throw new Error("Order-steps answer is not an array");
  return { title: question, steps };
}

/** Shuffle an array (Fisher-Yates), returns a new array. */
export function shuffleArray<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
