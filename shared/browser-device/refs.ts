/** A ref names one element of one snapshot: `s<snapGen>e<n>`. An earlier snapshot's ref can never name a later one's element. */
const REF = /^@?s([1-9]\d{0,8})e([1-9]\d{0,5})$/u;

export function formatRef(snapGen: number, n: number): string {
  return `s${snapGen}e${n}`;
}

export function parseRef(ref: string): { snapGen: number; n: number } | null {
  const match = REF.exec(ref.trim());
  return match ? { snapGen: Number(match[1]), n: Number(match[2]) } : null;
}
