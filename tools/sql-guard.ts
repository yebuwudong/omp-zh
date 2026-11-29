/**
 * SQL detection — the guard that prevents the translator from corrupting
 * database statements.
 *
 * ## The incident
 *
 * A template holding `INSERT INTO auth_credentials (provider, credential_type,
 * …)` looked like a display-position template to the classifier (interpolations
 * + English words), so the fragment pass wrapped it in `__omp_i18n_f`. The
 * fragment table then replaced `provider` → `提供商` **inside the SQL**, and
 * every start of omp died with:
 *
 *   SQLiteError: Database "…/agent.db": no such column: 提供商
 *
 * A translation patch crashed the program. Every coverage gate was green,
 * because they all asked "is the UI translated?" and none asked "did we
 * translate something that is not UI?".
 *
 * ## Why detection lives in its own module
 *
 * Both the patcher (`patch.ts`) and the safety gate
 * (`tools/check-data-safety.ts`) must agree on what counts as SQL. Keeping one
 * implementation means they cannot drift — and it makes the rules unit-testable
 * without loading the patcher's module side effects.
 */

/**
 * A complete SQL statement, from its first keyword.
 *
 * Deliberately strict: `SELECT` alone is an English verb, and UI copy is full
 * of it ("Select a model before pinning a provider account."). Only real
 * statement structure matches.
 */
export const SQL_STATEMENT =
	/^\s*(?:SELECT\s+[\w*,]+(?:\s*,\s*[\w*]+)*\s+FROM\s+(?:\w+|\$\{)|INSERT\s+INTO\s+(?:\w+|\$\{)\s*(?:\(|\s|$)|UPDATE\s+\w+\s+SET\s+(?:\w+|\$\{)\s*=|DELETE\s+FROM\s+(?:\w+|\$\{)|CREATE\s+(?:TEMP\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+|\$\{)|ALTER\s+TABLE\s+\w+|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+EXISTS\s+)?\w+|PRAGMA\s+\w+\.|WITH\s+(?:RECURSIVE\s+)?\w+\s*(?:\([^)]*\)\s*)?AS\s*\()/i;

/**
 * A SQL fragment, embedded anywhere in the string.
 *
 * Statements also reach the runtime as pieces concatenated into a larger query
 * (`NOT EXISTS (SELECT 1 FROM working_memory w WHERE …)`), which do not start
 * with a keyword. Matching the structural pairs is reliable: no UI copy
 * contains `SELECT … FROM <table>` or `WHERE <col> IS NOT NULL`.
 */
export const SQL_FRAGMENT =
	/\b(?:SELECT\s+[\w*,]+(?:\s*,\s*[\w*]+)*\s+FROM\s+(?:\w+|\$\{)|INSERT\s+INTO\s+(?:\w+|\$\{)\s*(?:\(|\s|$)|UPDATE\s+\w+\s+SET\s+(?:\w+|\$\{)\s*=|DELETE\s+FROM\s+(?:\w+|\$\{)|CREATE\s+(?:TEMP\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+|\$\{)|ALTER\s+TABLE\s+\w+|PRIMARY\s+KEY\s*\(|JOIN\s+\w+\s+ON\s+(?:\w+|\$\{))/i;

/**
 * True when this text is SQL (statement or fragment) and must never be passed
 * through the translator. Column names, table names and keywords are all
 * machine-readable: a translation of any of them breaks the query.
 */
/**
 * Interpolated SQL: the column/table names are `${…}`, so a shape check on the
 * concrete identifiers cannot fire. `SELECT rowid AS salvage_rowid, ${n} FROM
 * ${t} WHERE rowid > ?` is unmistakably a query — the `SELECT … FROM` skeleton
 * plus `WHERE`, or `INSERT INTO … (`, is enough.
 */
const SQL_SKELETON =
	/\b(?:SELECT\b[\s\S]{0,200}?\bFROM\b|INSERT\s+INTO\b|UPDATE\b[\s\S]{0,80}?\bSET\b|DELETE\s+FROM\b|CREATE\s+(?:TEMP\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\b|ALTER\s+TABLE\b)/i;

/**
 * Prose that merely contains SQL-looking words.
 *
 * "Select a message to create a new branch from that point" matched the
 * skeleton rule (`Select … from`), but it is UI copy. Real SQL between its
 * keywords carries identifiers, operators or interpolation — never a run of
 * lowercase English words. So a match is only trusted when the text between the
 * keywords is code-shaped.
 */
const PROSE_BETWEEN_KEYWORDS = /\b(?:a|an|the|to|of|that|this|from\s+that|before|after|with|and\s+then)\b[\s\S]{0,40}?\b(?:message|model|provider|layout|session|branch|agent|account|tool|point)\b/i;

export const looksLikeSql = (text: string): boolean => {
	if (SQL_STATEMENT.test(text) || SQL_FRAGMENT.test(text)) return true;
	if (!SQL_SKELETON.test(text)) return false;
	// A skeleton match on its own is not proof: UI copy says "Select a message to
	// create a new branch from that point". Require either interpolation
	// (`${…}` — SQL built at runtime) or SQL punctuation (`?`, `=`, `(`, `*`).
	if (/\$\{/.test(text)) return true;
	if (/[?*=]|\bCOUNT\s*\(|\bAS\s+\w+/i.test(text)) return !PROSE_BETWEEN_KEYWORDS.test(text);
	return false;
};
