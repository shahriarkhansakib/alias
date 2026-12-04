/** The search params a Next.js page receives (Next 16 passes them as a promise). */
export type PageSearchParams = Promise<Record<string, string | string[] | undefined>>;

/** The first value of `key`, trimmed, or `null` when it is missing or empty. */
export function firstParam(
  params: Record<string, string | string[] | undefined>,
  key: string,
): string | null {
  const raw = params[key];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return value ? value : null;
}
