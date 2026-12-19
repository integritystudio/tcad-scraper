/**
 * Minimal types for node:sqlite, used only by tests that run SQL against real
 * SQLite (is-latest.test.ts). The Worker's tsconfig deliberately loads only
 * @cloudflare/workers-types, so @types/node is not available, and adding it
 * would expose Node globals to production Worker code. Vitest runs these
 * tests under Node, where the module exists.
 */
declare module "node:sqlite" {
	type SqlValue = string | number | bigint | null | Uint8Array;

	interface StatementSync {
		run(...params: SqlValue[]): unknown;
		get(...params: SqlValue[]): unknown;
		all(...params: SqlValue[]): unknown[];
	}

	export class DatabaseSync {
		constructor(path: string);
		exec(sql: string): void;
		prepare(sql: string): StatementSync;
	}
}

/** Vite's `?raw` import: a file's text, used to load migration SQL in tests. */
declare module "*?raw" {
	const text: string;
	export default text;
}
