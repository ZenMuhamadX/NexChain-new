import { MemPool } from 'src/core/transaction/memPool'
import { TxInterface } from 'src/types/transaction'
import { Block } from 'src/core/block/blockModel'
import { createBlockTemplate } from 'src/core/block/createBlockTemplate'
import {
	buildMiningPayload,
	readPayloadBits,
} from 'src/core/block/miningPayload'
import { bytesToHex } from 'src/core/encoding/rlp/codecScalars'
import { getBlockByHeight } from 'src/core/block/query/onChain/block/getBlockByHeight'
import { getCurrentBlock } from 'src/core/block/query/onChain/block/getCurrentBlock'
import { isChainsValid } from 'src/core/block/isChainValid'
import { encodeTxPayload } from 'src/core/encoding/rlp/txCodec'
import { hashWithNonce } from './Pow'
import { formatBits, meetsDifficulty, TARGET_BLOCK_TIME_MS } from './difficulty'
import {
	createJob,
	getJob,
	deleteJob,
	pruneExpiredJobs,
	getLiveJobByCacheKey,
	type MiningJob,
} from './jobStore'
import { chains } from 'src/core/block/initBlock'
import { isValidAddress } from 'src/core/transaction/utils/isValidAddress'
import { mineLog } from 'src/logging/mineLog'
import { logToConsole } from 'src/logging/logging'
import { publishBlock, subscribeTip } from 'src/core/events/nodeEvents'
import { isSyncing } from 'src/core/events/syncState'
import { loggingErr } from 'src/logging/errorLog'
import { generateTimestampz } from 'src/core/encoding/lib/generateTimestamp'
import { formatStr } from 'src/core/encoding/lib/formatString'
import { removeMemPool } from 'src/core/state/storage/mempool/removeMempool'
import { isTxExecuted } from 'src/core/transaction/isTxExecuted'
import { getAccount } from 'src/core/state/account/getAccount'
import { sweepUnaffordableMempool } from 'src/core/state/storage/mempool/sweepMempool'
import { compareFeeRate } from 'src/core/transaction/utils/feeRate'
import { MAX_BLOCK_WIRE_BYTES, MAX_TX_PER_BLOCK } from './blockLimits'
import {
	cancelWorkWaiter,
	hasWorkWaiter,
	waitForWorkChange,
	wakeAllWorkWaiters,
} from './workWaiters'
import {
	recordJobCreated,
	recordJobReused,
	recordLongPollRequest,
	recordLongPollTimeout,
	recordLongPollWake,
	recordMinerTelemetry,
	recordSubmitAccepted,
	recordSubmitRejected,
	recordSubmitRequest,
	recordWorkRejected,
	recordWorkRequest,
} from './miningStats'

/**
 * Protokol job mining node ↔ miner eksternal (semua lewat JSON-RPC yang
 * sama — tidak perlu port/proses tambahan):
 *
 *   nex_getWork({minerAddress})
 *     → node verifikasi rantai, isi mempool, susun template (hadiah +
 *       coinbase + merkle + retarget difficulty), daftarkan job, kirim
 *       {jobId, payload, difficulty, height, ...} untuk di-hash miner.
 *   nex_submitWork({jobId, nonce, hash})
 *     → node verifikasi ULANG SHA256d(payload dengan nonce di slot akhir), difficulty, dan
 *       kesegaran tip; bila lolos, finalisasi (nonce/hash/size — blok
 *       produksi TIDAK ditandatangani siapa pun, standar PoW Bitcoin) dan
 *       commitBlock — hadiah terkredit lewat processTransact (coinbase).
 *
 * Node tidak pernah menghitung PoW sendiri; loop-nya ada di klien
 * (`client/miner/runMiner.ts`), sehingga LevelDB & event loop node bebas
 * dan RPC tetap melayani selama mining berlangsung.
 *
 * Node TIDAK memiliki wallet: `minerAddress` (penerima hadiah) WAJIB
 * dikirim miner pada `nex_getWork`. Hanya transaksi yang ditandatangani
 * (oleh pengirimnya) — lihat `nexchain/miner/verify/verifyIntegrity.ts`
 * untuk model verifikasi rantai (PoW + hash chain + merkle + struktur).
 *
 * KEDUA arah — `nex_getWork` (snapshot tip + mempool) dan `nex_submitWork`
 * (commit + bersihkan mempool) — dijalankan lewat satu antrean serial
 * `workQueue`. Tanpa itu, getWork bisa membaca mempool DI ANTARA
 * pemindahan tip dan penghapusan transaksi blok yang baru di-commit:
 * transaksi yang sudah masuk blok N tertangkap lagi, ikut template N+1,
 * lolos semua verifikasi (merkle per-blok), dan dieksekusi dua kali
 * (kredit ganda ke penerima).
 */

// ---------------------------------------------------------------------------
// Tipe hasil
// ---------------------------------------------------------------------------

export interface WorkOk {
	status: true
	jobId: string
	/**
	 * Payload PoW kanonik sebagai HEX (JSON-RPC tidak bisa membawa byte).
	 * Miner hanya menambal 4 byte nonce terakhir lalu menghitung SHA256d —
	 * lihat `docs/POW_PAYLOAD_FORMAT.md`.
	 */
	payload: string
	/** Compact bits dalam hex `0x…` (kontrak JSON-RPC). */
	difficulty: string
	height: number
	previousBlockHash: string
	minerAddress: string
	/** Tanggal kedaluwarsa job (epoch ms) — miner minta ulang setelah ini. */
	expiresAt: number
	targetBlockTimeMs: number
}
export interface WorkErr {
	status: false
	error: string
}
export type WorkResult = WorkOk | WorkErr

const workResultFromJob = (job: MiningJob): WorkOk => ({
	status: true,
	jobId: job.jobId,
	payload: bytesToHex(job.payload),
	difficulty: formatBits(job.difficulty),
	height: job.height,
	previousBlockHash: job.previousBlockHash,
	minerAddress: job.minerAddress,
	expiresAt: job.expiresAt,
	targetBlockTimeMs: TARGET_BLOCK_TIME_MS,
})

export interface SubmitOk {
	status: true
	height: number
	hash: string
	/** Compact bits hex `0x…` (kontrak JSON-RPC). */
	difficulty: string
	minerAddress: string
}
export interface SubmitErr {
	status: false
	error: string
}
export type SubmitResult = SubmitOk | SubmitErr

// ---------------------------------------------------------------------------
// Normalisasi params (JSON-RPC menerima objek maupun array posisional)
// ---------------------------------------------------------------------------

const firstParam = (raw: unknown): unknown =>
	Array.isArray(raw) ? raw[0] : raw

const parseMinerAddress = (raw: unknown): string | undefined => {
	const value = firstParam(raw)
	if (typeof value === 'string') return value
	if (value !== null && typeof value === 'object') {
		const address = (value as Record<string, unknown>).minerAddress
		if (typeof address === 'string') return address
	}
	return undefined
}

/** Normalisasi `NxC`/`nxc` + hex apa pun menjadi bentuk kanonik node. */
const normalizeMinerAddress = (provided: string): string => {
	const raw = provided.trim()
	return /^NxC/i.test(raw)
		? `NxC${raw.slice(3).toLowerCase()}`
		: raw.toLowerCase()
}

/**
 * Batas long-poll. Default 25 detik sengaja di bawah idle timeout proxy umum
 * (30–60 detik), jadi koneksi ditutup oleh node sendiri, bukan oleh proxy —
 * miner lalu mengulang request yang sama tanpa kehilangan job.
 */
export const WORK_LONG_POLL_DEFAULT_MS = 25_000
export const WORK_LONG_POLL_MIN_MS = 5_000
export const WORK_LONG_POLL_MAX_MS = 60_000

interface ParsedLongPoll {
	enabled: boolean
	jobId: string | null
	timeoutMs: number
}

const parseLongPoll = (raw: unknown): ParsedLongPoll => {
	const value = firstParam(raw)
	if (value === null || typeof value !== 'object') {
		return {
			enabled: false,
			jobId: null,
			timeoutMs: WORK_LONG_POLL_DEFAULT_MS,
		}
	}
	const record = value as Record<string, unknown>
	const requested = record.timeoutMs
	const timeoutMs =
		typeof requested === 'number' && Number.isFinite(requested)
			? Math.min(
					Math.max(Math.trunc(requested), WORK_LONG_POLL_MIN_MS),
					WORK_LONG_POLL_MAX_MS,
				)
			: WORK_LONG_POLL_DEFAULT_MS
	return {
		enabled: record.longPoll === true,
		jobId:
			typeof record.jobId === 'string' && record.jobId.length > 0
				? record.jobId
				: null,
		timeoutMs,
	}
}

interface ParsedSubmit {
	jobId: string
	nonce: number
	hash: string
}

const parseSubmit = (raw: unknown): ParsedSubmit | undefined => {
	const value = firstParam(raw)
	if (value === null || typeof value !== 'object') return undefined
	const record = value as Record<string, unknown>
	const { jobId, nonce, hash } = record
	if (typeof jobId !== 'string' || jobId.length === 0) return undefined
	if (
		typeof nonce !== 'number' ||
		!Number.isSafeInteger(nonce) ||
		nonce < 0 ||
		nonce > 0xffffffff
	) {
		return undefined
	}
	if (typeof hash !== 'string' || hash.length !== 64) return undefined
	return { jobId, nonce, hash }
}

// ---------------------------------------------------------------------------
// nex_getWork — lewat antrean serial (lihat workQueue)
// ---------------------------------------------------------------------------

/**
 * Antrean serial SATU untuk getWork & submitWork.
 *
 * Snapshot (baca tip + loadMempool + susun template) dan commit (simpan
 * blok + processTransact + removeMemPool) tidak boleh berjalan bersamaan —
 * lihat catatan race di komentar modul. Dua miner yang sama-sama menyelesaikan
 * job height yang sama juga teratasi di sini: submit dijalankan satu per
 * satu; saat giliran kedua tiba, cek tip menolaknya → "Stale job".
 *
 * Task disimpan dalam keadaan sudah di-catch (`workQueue = running.catch`)
 * sehingga satu kegagalan tidak mematikan antrean berikutnya; flag/queue
 * di-set sinkron SEBELUM await pertama.
 */
let workQueue: Promise<unknown> = Promise.resolve()

const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
	const running = workQueue.then(task)
	workQueue = running.catch(() => undefined)
	return running
}

// Long-poll hanya koordinasi node-local: saat tip berubah, bangunkan waiter.
// Setelah bangun, waiter masuk lagi ke `executeGetWork` — job tidak pernah
// disusun di jalur event.
subscribeTip(() => {
	wakeAllWorkWaiters('tip')
})

/**
 * `nex_getWork` — mode biasa atau long-poll.
 *
 * Mode long-poll TIDAK menahan `workQueue`: request hanya mendaftarkan waiter
 * setelah job saat ini dikembalikan. Saat tip berubah, waiter bangun lalu
 * mengecek ulang lewat `executeGetWork` yang sama. Submit dari miner lain
 * tetap bisa masuk queue selama request ditahan.
 */
export const getWork = async (rawParams?: unknown): Promise<WorkResult> => {
	const longPoll = parseLongPoll(rawParams)
	recordWorkRequest()

	if (!longPoll.enabled) {
		const result = await enqueue(() => executeGetWork(rawParams))
		if (!result.status) recordWorkRejected(result.error)
		return result
	}

	recordLongPollRequest()
	const first = await enqueue(() => executeGetWork(rawParams))
	if (!first.status) {
		recordWorkRejected(first.error)
		return first
	}

	// Job yang diminta bukan job yang masih aktif (mis. miner baru start atau
	// sudah ketinggalan) → tidak ada alasan menahan response.
	if (longPoll.jobId === null || longPoll.jobId !== first.jobId) return first

	// Satu waiter per alamat: request kedua langsung dijawab job saat ini.
	if (hasWorkWaiter(first.minerAddress)) return first

	const waiter = waitForWorkChange({
		minerAddress: first.minerAddress,
		timeoutMs: longPoll.timeoutMs,
	})

	// Tutup race: tip bisa berubah SESUDAH executeGetWork tetapi SEBELUM
	// waiter terdaftar. Cek sekali lagi di dalam queue; bila sudah berubah,
	// batalkan waiter dan bangun job baru sekarang.
	const stillCurrent = await enqueue(async () => {
		try {
			const tip = (await getCurrentBlock()) as Block | undefined
			return (
				tip !== undefined &&
				tip.block.header.hash === first.previousBlockHash &&
				tip.block.height === first.height - 1
			)
		} catch {
			return false
		}
	})
	if (!stillCurrent) {
		cancelWorkWaiter(first.minerAddress)
		const result = await enqueue(() => executeGetWork(rawParams))
		if (!result.status) recordWorkRejected(result.error)
		return result
	}

	const wake = await waiter
	if (wake === 'timeout' || wake === 'overflow') {
		if (wake === 'timeout') recordLongPollTimeout()
		return first
	}

	recordLongPollWake()
	const result = await enqueue(() => executeGetWork(rawParams))
	if (!result.status) recordWorkRejected(result.error)
	return result
}

/**
 * Pilih subset transaksi yang BEBAS-GAP per-pengirim — diekspor agar
 * gerbang regresi bisa mengujinya langsung tanpa node hidup.
 *
 * MENGAPA ada: `commitBlock` kini MENOLAK blok berisi tx nonce-lompat
 * (lihat `verifyBlockNonceOrder` — "masuk blok ⇒ tereksekusi", supaya fee
 * yang dibayar ke miner lewat coinbase pasti sudah didebet dari
 * pengirimnya). Tanpa penyaringan di sini, satu tx berlubang di mempool
 * akan meracuni seluruh template (blok hasil mining selalu ditolak).
 *
 * Aturan: kelompokkan tx per `from`; tiap pengirim diurut menaik menurut
 * `nonce`, lalu ambil hanya larian KONTIGU mulai dari `account.nonce`
 * saat ini. Tx bernonce di bawah ekspektasi dilewati (basi/duplikat);
 * tx di atas lubang (gap) MEMUTUS larian — sisanya dibuang (tetap di
 * mempool, bisa ikut blok berikutnya bila lubang terisi). Tx tanpa `from`
 * dibuang (tak bisa diurut — pra-penerbangan pun menolaknya).
 *
 * Deterministik: pengirim diproses urut leksikografis, tx tiap pengirim
 * urut nonce menaik — susunan template sama untuk isi mempool yang sama.
 *
 * @param txs transaksi kandidat (sudah lolos saringan zombie)
 */
export const selectGapFreeTransactions = async (
	txs: TxInterface[],
): Promise<TxInterface[]> => {
	const bySender = new Map<string, TxInterface[]>()
	for (const tx of txs) {
		if (!tx.from) continue
		const list = bySender.get(tx.from)
		if (list) list.push(tx)
		else bySender.set(tx.from, [tx])
	}
	const gapFree: TxInterface[] = []
	for (const sender of [...bySender.keys()].sort()) {
		const list = bySender.get(sender)!
		list.sort((a, b) => a.nonce - b.nonce)
		const account = await getAccount(sender)
		let expected = account?.nonce ?? 0
		for (const tx of list) {
			if (tx.nonce < expected) continue
			if (tx.nonce !== expected) break
			gapFree.push(tx)
			expected++
		}
	}
	return gapFree
}

/**
 * Batas ukuran satu template blok, diukur dari Σ byte wire
 * (`encodeTxPayload(tx).length`). Sejak C1 angka ini KONSENSUS: `verifyStruct`
 * menolak blok dengan `size` di atasnya (dan dengan `size` yang tidak sama
 * dengan Σ byte tx-nya) — definisi angka & alasannya di `blockLimits.ts`.
 *
 * Riwayat: dulu batas ini murni kebijakan node (pemotongan himpunan tx
 * menggantikan potongan FIFO `loadMempool` 100 entri), sehingga tiap boleh
 * memakai angka berbeda. Sejak C1 semua node wajib memakai angka yang sama.
 */
export { MAX_BLOCK_WIRE_BYTES } from './blockLimits'

/**
 * Susun himpunan transaksi template berprioritas LAJU-FEE (`fee / byte`),
 * tanpa pernah melanggar urutan nonce per-pengirim.
 *
 * MENGAPA antrean FIFO: urutan tx dalam blok adalah KONSENSUS
 * (`verifyBlockNonceOrder` — tiap pengirim harus menaik dari nonce akun,
 * tanpa lompat). Fee hanya boleh menentukan tx MANA yang MASUK, tidak
 * pernah mengubah urutannya. Karena itu tiap pengirim diperlakukan sebagai
 * antrean: hanya tx TERDEPAN (nonce terendah yang belum masuk) yang boleh
 * menang; tx berbayar tinggi paling banter menarik prasyaratnya ikut masuk
 * (perilaku "executable set" ala geth), tidak bisa menyalipnya.
 *
 * Bila tx terdepan tak muat sisa budget, sisa pengirim itu DITUTUP (tx di
 * atasnya butuh tx itu) tetapi pengirim lain masih boleh mengisi.
 *
 * Prasyarat: `gapFree` sudah bebas-gap (`selectGapFreeTransactions`) —
 * urut input dipertahankan, hanya laju-fee yang menentukan prioritas.
 * Deterministik: seri laju-fee diputus `txHash`.
 *
 * @param gapFree hasil `selectGapFreeTransactions`
 * @param maxBytes budget ukuran wire (default `MAX_BLOCK_WIRE_BYTES`)
 */
export const prioritizeByFeeRate = (
	gapFree: TxInterface[],
	maxBytes: number = MAX_BLOCK_WIRE_BYTES,
): TxInterface[] => {
	const queues = new Map<string, TxInterface[]>()
	for (const tx of gapFree) {
		if (!tx.from) continue
		const list = queues.get(tx.from)
		if (list) list.push(tx)
		else queues.set(tx.from, [tx])
	}
	const queue = [...queues.values()]
	// Ukuran wire dihitung SEKALI; `0` = tak ter-encode (tak mungkin masuk
	// blok), sehingga antreannya ditutup tanpa menyeret tx di atasnya.
	const sizes = queue.map((list) =>
		list.map((tx) => {
			try {
				return encodeTxPayload(tx).length
			} catch {
				return 0
			}
		}),
	)
	const cursor = queue.map(() => 0)
	const done = queue.map((list) => list.length === 0)
	const chosen: TxInterface[] = []
	let remaining = maxBytes

	for (;;) {
		let best = -1
		for (let i = 0; i < queue.length; i++) {
			if (done[i]) continue
			const size = sizes[i][cursor[i]]
			if (size <= 0) {
				done[i] = true
				continue
			}
			if (best >= 0) {
				const a = queue[i][cursor[i]]
				const b = queue[best][cursor[best]]
				// Laju (fee per byte) dibandingkan EKSAK lewat `compareFeeRate`
				// (fallback BigInt untuk fee di atas rentang aman `number`).
				const cmp = compareFeeRate(
					a.fee ?? 0,
					size,
					b.fee ?? 0,
					sizes[best][cursor[best]],
				)
				if (cmp !== 0) {
					if (cmp < 0) continue
				} else if ((a.txHash ?? '') >= (b.txHash ?? '')) continue
			}
			best = i
		}
		if (best < 0) break
		// Cap JUMLAH tx per blok (konsensus sejak C1 — lihat `blockLimits`).
		// Berhenti seluruhnya, bukan menutup satu pengirim: plafon berlaku
		// untuk blok apa pun, jadi tx lain tak akan pernah muat lagi.
		if (chosen.length >= MAX_TX_PER_BLOCK) break

		const size = sizes[best][cursor[best]]
		if (size > remaining) {
			done[best] = true
			continue
		}
		chosen.push(queue[best][cursor[best]])
		remaining -= size
		cursor[best]++
		if (cursor[best] >= queue[best].length) done[best] = true
	}

	return chosen
}

const executeGetWork = async (rawParams?: unknown): Promise<WorkResult> => {
	try {
		// Gerbang IBD: JANGAN menyusun template di atas rantai yang masih
		// tertinggal. Tanpa ini, node yang baru menyambung ke jaringan bisa
		// menambang di atas tip lokal yang basi. Gerbang hanya menyala saat P2P
		// menandai "syncing" ATAU "forked" (reorg sedang berjalan — M2); node
		// tunggal (P2P mati) dan node yang sudah menyusul tidak pernah
		// terpengaruh — lihat `src/core/events/syncState.ts`.
		//
		// CATATAN: hanya `nex_getWork` yang digerbang. `nex_submitWork` dan
		// `connectBlock` TIDAK — kerja yang sudah dihitung miner tetap bisa
		// diselesaikan, dan blok yang datang dari peer tetap di-commit.
		if (isSyncing()) {
			return {
				status: false,
				error:
					'Node is syncing with peers (IBD in progress) — mining is ' +
					'paused until the chain catches up. See nex_getSyncStatus.',
			}
		}

		const genesis = await getBlockByHeight(0)
		if (!genesis) {
			return {
				status: false,
				error:
					'Genesis block not found — buat genesis dulu (auto saat RPC boot)',
			}
		}

		// Alamat penerima hadiah WAJIB dari miner — node tidak punya wallet
		// (mining sepenuhnya eksternal & keyless, lihat komentar modul).
		const provided = parseMinerAddress(rawParams)
		if (!provided) {
			return {
				status: false,
				error:
					'minerAddress required — kirim {minerAddress} (alamat penerima hadiah)',
			}
		}
		const minerAddress = normalizeMinerAddress(provided)
		if (!isValidAddress(minerAddress)) {
			return {
				status: false,
				error: `Invalid miner address: ${formatStr(provided)} (harus NxC + 40 hex)`,
			}
		}

		// Jangan membangun di atas rantai yang rusak: integrity check kini
		// benar-benar memeriksa hasil (verifyStruct await, PoW, hash chain,
		// merkle, genesis hash) — lihat verify/verifyIntegrity.
		if (!(await isChainsValid())) {
			return {
				status: false,
				error:
					'Chain integrity check failed — periksa log node sebelum melanjutkan mining',
			}
		}

		// Buang job kadaluarsa LEBIH AWAL (membebaskan slot MAX_JOBS sebelum
		// job baru dibuat). Sejak M0 difficulty TIDAK lagi diambil dari jalur
		// expiry: retarget kini deterministik lewat `expectedDifficulty`
		// (berbasis timestamp blok), jadi prune murni untuk memori.
		pruneExpiredJobs()

		// shortcut: job dipakai ulang sampai tip bergerak atau TTL habis, jadi tx
		// baru masuk blok berikutnya (bukan memaksa template dibangun tiap poll).
		const tip = (await getCurrentBlock()) as Block
		const cacheKey = `${tip.block.header.hash}|${minerAddress}`
		const cached = getLiveJobByCacheKey(cacheKey)
		if (cached) {
			recordJobReused({
				jobId: cached.jobId,
				height: cached.height,
				difficulty: formatBits(cached.difficulty),
				minerAddress: cached.minerAddress,
			})
			return workResultFromJob(cached)
		}

		// Sapuan keterjangkauan (G4, node-local): buang tx pool yang basi
		// (`nonce < account.nonce`) atau tak lagi terjangkau SEBELUM template
		// disusun — di dalam aliran getWork (lewat setelah gerbang syncing di
		// atas, jadi node yang masih IBD tidak menyapu). Melepas reserve
		// turunan otomatis karena reserve diturunkan dari isi pool.
		await sweepUnaffordableMempool()

		const pool = new MemPool()
		const loaded = await pool.getValidTransactions()
		// Penjaga "zombie": buang tx yang history-nya sudah 'confirmed'
		// (pernah dieksekusi — sisa crash antara saveTxHistory dan
		// removeMemPool, atau artefak race lama) dan bersihkan dari mempool,
		// supaya tidak terbawa ke blok berikutnya.
		const transactions: TxInterface[] = []
		for (const tx of loaded) {
			if (tx.txHash && (await isTxExecuted(tx.txHash))) {
				removeMemPool(tx.txHash)
				continue
			}
			transactions.push(tx)
		}
		// Template BEBAS-GAP per-pengirim: dari sisa mempool, tiap pengirim
		// hanya menyumbang larian kontigu mulai dari `account.nonce`-nya
		// (diurut menaik, pengirim urut leksikografis — deterministik). Tx
		// di atas lubang dibuang dari template ini (tetap di mempool) —
		// kalau tidak, `commitBlock` menolak seluruh blok hasil mining
		// lewat `verifyBlockNonceOrder` (lihat komentar
		// `selectGapFreeTransactions`).
		const gapFree = await selectGapFreeTransactions(transactions)
		// Prioritas laju-fee menentukan tx MANA yang masuk; urutan nonce
		// per-pengirim tetap terjaga (lihat `prioritizeByFeeRate`).
		const selected = prioritizeByFeeRate(gapFree)
		const template = await createBlockTemplate(selected, minerAddress)
		const payload = buildMiningPayload(template)

		const job = createJob({
			block: template,
			payload,
			difficulty: template.block.header.difficulty,
			height: template.block.height,
			previousBlockHash: template.block.header.previousBlockHash,
			minerAddress,
			cacheKey,
		})

		// Metadata job harus mencerminkan field yang BENAR-BENAR di-hash.
		// `difficulty` (bits) adalah bagian payload, jadi selisih di sini
		// berarti miner menambang target yang berbeda dari yang diverifikasi.
		if (readPayloadBits(job.payload) !== job.difficulty) {
			deleteJob(job.jobId)
			return {
				status: false,
				error: 'Internal: job difficulty tidak sama dengan bits di payload PoW',
			}
		}

		recordJobCreated({
			jobId: job.jobId,
			height: job.height,
			difficulty: formatBits(job.difficulty),
			minerAddress: job.minerAddress,
		})

		logToConsole(
			`Work ${job.jobId} → height ${job.height}, ` +
				`bits ${formatBits(job.difficulty)}, ` +
				`${selected.length} tx, miner ${formatStr(minerAddress)}`,
		)

		return workResultFromJob(job)
	} catch (error) {
		loggingErr({
			message: error instanceof Error ? error.message : 'Unknown error',
			context: 'nex_getWork',
			level: 'error',
			priority: 'high',
			timestamp: generateTimestampz(),
			hint: 'Error building mining job',
			stack: new Error().stack!,
		})
		return {
			status: false,
			error: error instanceof Error ? error.message : 'Unknown error',
		}
	}
}

// ---------------------------------------------------------------------------
// nex_submitWork
// ---------------------------------------------------------------------------

/**
 * Submit melewati antrean yang sama dengan getWork (`workQueue` di atas):
 * cek tip → commit berjalan SATU per SATU dan tidak pernah berbarengan
 * dengan pembuatan snapshot di getWork.
 */
export const submitWork = async (
	rawParams?: unknown,
): Promise<SubmitResult> => {
	recordSubmitRequest()
	const result = await enqueue(() => executeSubmit(rawParams))
	if (result.status) recordSubmitAccepted(result)
	else recordSubmitRejected(result.error)
	return result
}

const executeSubmit = async (rawParams?: unknown): Promise<SubmitResult> => {
	try {
		const parsed = parseSubmit(rawParams)
		if (!parsed) {
			return {
				status: false,
				error: 'Invalid params: expected {jobId, nonce, hash}',
			}
		}
		const { jobId, nonce, hash } = parsed

		const job = getJob(jobId)
		if (!job) {
			return {
				status: false,
				error: 'Job not found or expired — minta job baru (nex_getWork)',
			}
		}

		// Job basi: tip sudah bergerak (miner lain menang / blok lain masuk).
		// Dilakukan DALAM queue serial sehingga tidak mungkin balapan.
		const tip = (await getCurrentBlock()) as Block
		if (
			tip.block.header.hash !== job.previousBlockHash ||
			tip.block.height !== job.height - 1
		) {
			deleteJob(jobId)
			return {
				status: false,
				error: `Stale job: chain tip sudah height ${tip.block.height}, job untuk ${job.height}`,
			}
		}

		// Verifikasi ulang PoW di sisi node — jangan percaya hash miner.
		// `job.payload` adalah byte kanonik; nonce ditambal ke 4 byte akhir.
		const recomputed = hashWithNonce(job.payload, nonce)
		if (recomputed !== hash) {
			return { status: false, error: 'Hash does not match payload+nonce' }
		}
		if (!meetsDifficulty(hash, job.difficulty)) {
			return {
				status: false,
				error: `Hash does not meet difficulty ${formatBits(job.difficulty)}`,
			}
		}

		// Finalisasi: isi field yang tidak ikut preimage PoW. Blok produksi
		// TIDAK ditandatangani siapa pun (setara `sign` dihapus dari struktur
		// blok) — keamanan dari PoW + hash chain + merkle (verifyIntegrity).
		const block = job.block
		block.block.header.nonce = nonce
		block.block.header.hash = hash

		const committed = await chains.commitBlock(block)
		deleteJob(jobId)

		if (!committed.status || !committed.block) {
			return { status: false, error: 'commitBlock failed — periksa log node' }
		}

		mineLog(block)
		logToConsole(
			`Block #${job.height} ${formatStr(hash)} committed ` +
				`(bits 0x${job.difficulty.toString(16).padStart(8, '0')}, ` +
				`${block.block.transactions.length} tx, miner ${job.minerAddress})`,
		)

		// Sebarkan blok hasil mining ke jaringan lewat bus netral. Core tidak
		// tahu-menahu soal P2P; `src/p2p/node.ts` yang berlangganan. Tanpa
		// pendengar (P2P mati) pemanggilan ini no-op.
		publishBlock(block)

		return {
			status: true,
			height: job.height,
			hash,
			difficulty: formatBits(job.difficulty),
			minerAddress: job.minerAddress,
		}
	} catch (error) {
		loggingErr({
			message: error instanceof Error ? error.message : 'Unknown error',
			context: 'nex_submitWork',
			level: 'error',
			priority: 'high',
			timestamp: generateTimestampz(),
			hint: 'Error verifying/committing submitted work',
			stack: new Error().stack!,
		})
		return {
			status: false,
			error: error instanceof Error ? error.message : 'Unknown error',
		}
	}
}

// ---------------------------------------------------------------------------
// nex_reportMining — telemetry miner (hashrate), bukan konsensus
// ---------------------------------------------------------------------------

export interface MiningReportOk {
	status: true
}
export interface MiningReportErr {
	status: false
	error: string
}
export type MiningReportResult = MiningReportOk | MiningReportErr

/**
 * Terima laporan hashrate/job dari miner. Hanya menyimpan angka di memori
 * (`miningStats.ts`) — tidak menyentuh rantai, mempool, atau LevelDB. Miner
 * boleh gagal melapor tanpa memengaruhi submit; ini murni observabilitas.
 */
export const reportMining = (rawParams?: unknown): MiningReportResult => {
	const value = firstParam(rawParams)
	if (value === null || typeof value !== 'object') {
		return {
			status: false,
			error: 'Invalid params: expected {minerAddress, hashRate}',
		}
	}
	const record = value as Record<string, unknown>
	const provided = record.minerAddress
	if (typeof provided !== 'string') {
		return { status: false, error: 'minerAddress required' }
	}
	const minerAddress = normalizeMinerAddress(provided)
	if (!isValidAddress(minerAddress)) {
		return {
			status: false,
			error: `Invalid miner address: ${formatStr(provided)} (harus NxC + 40 hex)`,
		}
	}

	const rawRate = record.hashRate
	if (typeof rawRate !== 'number' || !Number.isFinite(rawRate) || rawRate < 0) {
		return { status: false, error: 'hashRate must be a finite number >= 0' }
	}

	const rawHeight = record.height
	const height =
		typeof rawHeight === 'number' &&
		Number.isSafeInteger(rawHeight) &&
		rawHeight >= 0
			? rawHeight
			: null
	const jobId =
		typeof record.jobId === 'string' && record.jobId.length > 0
			? record.jobId
			: null

	recordMinerTelemetry({ minerAddress, hashRate: rawRate, jobId, height })
	return { status: true }
}
