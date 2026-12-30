import { acceptCompletion, autocompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { sql, schemaCompletionSource, keywordCompletionSource } from "@codemirror/lang-sql";
import { Prec, type Extension } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import type { CompletionSession, Kind } from "./api";
import { sqlContextSource, type KeywordSlot } from "./sqlCompletionContext.ts";
import type { CompletionCatalog } from "./sqlCompletionCatalog";
import { sqlDialect } from "./sqlStatement.ts";
import { sqlSignatureHelp } from "./sqlSignature.ts";
import { continueSqlCompletion, expressionCompletions, rankKeywords, sqlFunctions, sqlKeyword } from "./sqlSuggestions.ts";

const acceptWithTab = Prec.highest(keymap.of([{ key: "Tab", run: acceptCompletion }]));

/** Column and keyword completion in the table grid's single-line SQL field. */
export function sqlExtensions(kind: Kind, schema: Record<string, string[]>, fixedTable: string): Extension[] {
  return [sql({ dialect: sqlDialect(kind), schema, defaultTable: fixedTable, upperCaseKeywords: true }), acceptWithTab];
}

const emptySession: CompletionSession = { searchPath: [], schemas: [] };

/** Use the editor connection's namespaces for SQL completion. */
export function querySqlExtensions(kind: Kind, catalog: CompletionCatalog): Extension[] {
  const dialect = sqlDialect(kind);
  const config = { dialect, upperCaseKeywords: true };
  const contextSource = sqlContextSource(dialect, kind);
  const completeKeyword = keywordCompletionSource(dialect, true, sqlKeyword);
  const keywordLists = new Map<KeywordSlot, Completion[]>();
  const functions = sqlFunctions(kind);
  const addExpressions = expressionCompletions(functions);
  const fallback = async (ctx: CompletionContext, session: CompletionSession) => {
    const tables = new Map<string, string[]>();
    for (const name of session.searchPath) {
      const schema = catalog.read(name);
      if (!schema) break;
      for (const [table, columns] of Object.entries(schema)) {
        if (!tables.has(table)) tables.set(table, columns.map(({ name }) => name));
      }
    }
    const names = await schemaCompletionSource({ ...config, schema: Object.fromEntries(tables) })(ctx);
    const keywords = await completeKeyword(ctx);
    if (!names) return keywords;
    // A qualified or quoted identifier must keep its own replacement range.
    if (!keywords || names.from !== keywords.from || (names.to ?? ctx.pos) !== (keywords.to ?? ctx.pos)) return names;
    return { ...keywords, options: [...names.options, ...keywords.options] };
  };
  // Use one source so CodeMirror can re-filter a valid menu synchronously.
  // Inactive async fallback sources would disable it again after each key.
  const complete = async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const generation = catalog.generation();
    const session = await catalog.session() ?? emptySession;
    const attempted = new Set<string>();
    const attemptedKeys = new Set<string>();
    while (!ctx.aborted && generation === catalog.generation()) {
      const missing = new Set<string>();
      const missingKeys = new Map<string, [string, string]>();
      const result = contextSource(ctx, session, (name) => {
        const columns = catalog.read(name);
        if (!columns && !attempted.has(name)) missing.add(name);
        return columns;
      }, (schema, table) => {
        const keys = catalog.readForeignKeys(schema, table);
        const id = JSON.stringify([schema, table]);
        if (!keys && !attemptedKeys.has(id)) missingKeys.set(id, [schema, table]);
        return keys;
      });
      if (!missing.size && !missingKeys.size) {
        if (!result) return fallback(ctx, session);
        if (result.keywordSlot) {
          const keywords = await completeKeyword(ctx);
          if (!keywords) return null;
          const slot = result.keywordSlot;
          let options = keywordLists.get(slot);
          if (!options) {
            options = rankKeywords(keywords.options, slot);
            keywordLists.set(slot, options);
          }
          return { ...keywords, options };
        }
        const end = result.to ?? ctx.pos;
        return addExpressions(result, ctx.state.sliceDoc(end, end + 1));
      }
      missing.forEach((name) => attempted.add(name));
      missingKeys.forEach((_, id) => attemptedKeys.add(id));
      await Promise.all([
        ...[...missing].map(catalog.load),
        ...[...missingKeys.values()].map(([schema, table]) => catalog.loadForeignKeys(schema, table)),
      ]);
    }
    return null;
  };
  return [sql(config), acceptWithTab, sqlSignatureHelp(functions), autocompletion({
    // Once the menu is open, Tab must not fall through to line indentation
    // during CodeMirror's default 75 ms interaction delay.
    interactionDelay: 0,
    override: [complete],
    activateOnCompletion: continueSqlCompletion,
  })];
}
