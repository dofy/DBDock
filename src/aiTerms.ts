export interface Term { phrase: string; table: string; column?: string; value?: string }

export function parseTerms(source: string): Term[] | null {
  const terms: Term[] = [];
  for (const line of source.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("=").map(v => v.trim());
    const [phrase, path, value] = parts;
    if (!phrase || !path || parts.length > 3 || terms.some(t => t.phrase === phrase)) return null;
    const [table, column, ...rest] = path.split(".");
    if (!table || rest.length || (parts.length === 3 ? !column || !value : column !== undefined)) return null;
    terms.push({ phrase, table, column, value });
  }
  return terms.length <= 50 ? terms : null;
}

export function matchingTerms(source: string, prompt: string) {
  return (parseTerms(source) ?? []).filter(({ phrase }) => {
    if (!/^[a-z0-9_ ]+$/i.test(phrase)) return prompt.includes(phrase);
    return new RegExp("\\b" + phrase + "\\b", "i").test(prompt);
  });
}
