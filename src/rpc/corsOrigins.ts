/**
 * Allowlist origin CORS untuk RPC — MURNI (tanpa express, tanpa I/O).
 *
 * Sebelumnya `origin: '*'` + `credentials: true` mengizinkan halaman mana
 * pun memanggil RPC dari browser korban. Allowlist membatasi itu ke UI
 * resmi yang memang diharapkan; kredensial tetap lewat header `Authorization`
 * (bukan cookie), jadi `credentials` TIDAK dinyalakan sama sekali.
 *
 * Dipakai oleh `src/rpc/app/app.ts` dan diuji offline oleh
 * `scripts/rpcSecurityCheck.ts` (`bun run check:rpc`).
 */

/**
 * Origin default — port dev Vite explorer (5173) / wallet (5184) pada
 * `localhost` DAN `127.0.0.1`.
 *
 * `"null"` ikut disertakan untuk kompatibilitas dengan popup ekstensi dan
 * halaman `file://` yang mengirim `Origin: "null"` saat memanggil RPC.
 * Aman untuk tetap ada: tulisan tetap terproteksi Basic Auth (lihat
 * `src/rpc/authLogic.ts`), dan yang terbaca hanya data rantai publik.
 */
const DEFAULT_ORIGINS: readonly string[] = [
	'http://localhost:5173',
	'http://localhost:5184',
	'http://127.0.0.1:5173',
	'http://127.0.0.1:5184',
	'null',
]

/**
 * Parse `RPC_CORS_ORIGINS` (dipisah koma) menjadi daftar origin.
 *
 *   - tidak diset  → daftar default di atas
 *   - kosong/whitespace → juga daftar default (salah kosong tidak boleh
 *     membuat RPC tak bisa diakses UI mana pun)
 *   - terisi       → daftar itu SAJA (operator penuh kendali)
 */
export const parseCorsOrigins = (raw: string | undefined): string[] => {
	if (typeof raw !== 'string') return [...DEFAULT_ORIGINS]
	const list = raw
		.split(',')
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
	return list.length > 0 ? list : [...DEFAULT_ORIGINS]
}

/**
 * Apakah `origin` diizinkan?
 *
 * `origin === undefined` = request TANPA header `Origin` (curl, Postman,
 * server-to-server, same-origin) — CORS adalah pertahanan browser terhadap
 * halaman lain, jadi tidak ada alamat yang harus dicek di sana; keputusan
 * auth tetap berlaku utuh di middleware auth.
 */
export const isOriginAllowed = (
	origin: string | undefined,
	allowed: readonly string[],
): boolean => {
	if (origin === undefined) return true
	return allowed.includes(origin)
}
