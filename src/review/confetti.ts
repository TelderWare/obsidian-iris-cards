const COLORS = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"];
const PIECES = 90;

/**
 * One burst of confetti in the theme's colours, thrown up from the bottom
 * corners of `container` (which must be positioned). It never takes clicks,
 * and removes itself when the last piece has fallen.
 */
export function throwConfetti(container: HTMLElement): void {
  const win = container.ownerDocument.defaultView ?? window;
  if (win.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const layer = container.createDiv({ cls: "iris-confetti", attr: { "aria-hidden": "true" } });
  const { width, height } = layer.getBoundingClientRect();
  const falls: Promise<unknown>[] = [];

  for (let i = 0; i < PIECES; i++) {
    const piece = layer.createDiv({ cls: "iris-confetti-piece" });
    piece.style.background = `var(--color-${COLORS[i % COLORS.length]})`;
    const fromLeft = i % 2 === 0;
    piece.style.left = fromLeft ? "0" : "100%";

    const across = (fromLeft ? 1 : -1) * width * (0.05 + Math.random() * 0.6);
    const up = -height * (0.4 + Math.random() * 0.55);
    const spin = (Math.random() - 0.5) * 1440;
    const at = (x: number, y: number, turn: number) =>
      `translate(${x}px, ${y}px) rotate(${turn}deg) rotateX(${turn * 1.5}deg)`;

    // Fast up, slowing to the top, then a gentler fall with a little drift.
    const fall = piece.animate([
      { transform: at(0, 0, 0), easing: "cubic-bezier(0.1, 0.7, 0.4, 1)" },
      { transform: at(across, up, spin / 2), offset: 0.35, easing: "cubic-bezier(0.4, 0, 0.8, 0.7)" },
      { transform: at(across * 1.2, 20, spin) },
    ], { duration: 2200 + Math.random() * 1200, delay: Math.random() * 150, fill: "both" });
    falls.push(fall.finished.catch(() => { /* view closed mid-fall */ }));
  }
  void Promise.all(falls).then(() => layer.remove());
}
