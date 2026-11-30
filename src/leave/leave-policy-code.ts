export function normalizeLeavePolicyCode(code: string) {
  return code.trim().toUpperCase();
}

export function normalizeLeavePolicyCodes(codes: readonly string[]) {
  return Array.from(
    new Set(
      codes.map(normalizeLeavePolicyCode).filter((code) => code.length > 0),
    ),
  );
}
