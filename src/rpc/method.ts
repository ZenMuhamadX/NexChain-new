import { JSONRPCServer } from 'json-rpc-2.0'
import { formatNxcWithUnit } from 'src/core/token/formatNxc'
import { getBlockByHash } from 'src/core/block/query/onChain/block/getBlockByHash'
import { getBlockByHeight } from 'src/core/block/query/onChain/block/getBlockByHeight'
import { getBlockState } from 'src/core/state/storage/state/getState'
import { getCurrentBlock } from 'src/core/block/query/onChain/block/getCurrentBlock'
import { structBalance } from 'src/types/balance'
import { getHistoryByTxHash } from 'src/core/block/query/onChain/Transaction/getHistoryByTxHash'
import { getHistoryByAddress } from 'src/core/block/query/onChain/Transaction/getHistoryByAddress'
import { Block } from 'src/core/block/blockModel'
import { getAccount } from 'src/core/state/account/getAccount'
import { addTxToMempool } from 'src/core/transaction/addTransactionToMempool'
import { TxInterface } from 'src/types/transaction'
import { decodeTx } from 'src/core/encoding/hex/tx/decodeTx'
import { getPendingReserve } from 'src/core/transaction/getPendingReserve'
import { isValidAddress } from 'src/core/transaction/utils/isValidAddress'
import { loadMempool } from 'src/core/state/storage/mempool/loadMempool'
import {
	countPendingBySender,
	getPendingBySender,
} from 'src/core/state/storage/mempool/mempoolIndex'
import { blockSummary } from 'src/types/block'
import { CHAIN_ID } from 'src/crypto/chainId'
import { getWork, reportMining, submitWork } from 'src/core/consensus/work'
import { getMiningStats } from 'src/core/consensus/miningStats'
import { getSyncStatus } from 'src/core/events/syncState'
import { getPeerStateSnapshot } from 'src/core/events/peerState'
import { formatBits } from 'src/core/consensus/difficulty'

/**
 * Blok penuh di JSON-RPC memakai compact bits hex, bukan uint32 seperti di
 * penyimpanan/P2P. Satu-satunya field yang berubah; field lain utuh.
 */
const toRpcBlock = (block: Block) => ({
	...block,
	block: {
		...block.block,
		header: {
			...block.block.header,
			difficulty: formatBits(block.block.header.difficulty),
		},
	},
})

/** Ubah Block penuh menjadi ringkasan untuk list explorer. */
const toBlockSummary = (block: Block): blockSummary => {
	const b = block.block
	return {
		height: b.height,
		hash: b.header.hash,
		previousBlockHash: b.header.previousBlockHash,
		timestamp: b.header.timestamp,
		minerId: b.minerId,
		txCount: b.transactions?.length ?? 0,
		size: b.size,
		status: b.status,
		difficulty: formatBits(b.header.difficulty),
		blockReward: b.blockReward,
		totalReward: b.totalReward,
	}
}

/**
 * Fetch kumpulan blok dari `from` (inklusif) ke bawah sebanyak `count`.
 * Height yang tidak ada / di bawah 0 dilewati diam-diam.
 */
const fetchBlockRange = async (
	from: number,
	count: number,
): Promise<blockSummary[]> => {
	const limit = Math.min(Math.max(Math.trunc(count) || 10, 1), 50)
	const start = Math.trunc(from)
	const heights = Array.from({ length: limit }, (_, i) => start - i).filter(
		(h) => h >= 0,
	)
	const blocks = await Promise.all(
		heights.map((h) => getBlockByHeight(h).catch(() => undefined)),
	)
	return blocks
		.filter((block): block is Block => block !== undefined && block !== null)
		.map(toBlockSummary)
}

// Normalisasi params: number | {count} | [count] | undefined → count
const parseCount = (params: unknown): number | undefined => {
	if (typeof params === 'number') return params
	if (Array.isArray(params))
		return typeof params[0] === 'number' ? params[0] : undefined
	if (params && typeof params === 'object') {
		const count = (params as Record<string, unknown>).count
		return typeof count === 'number' ? count : undefined
	}
	return undefined
}

// Normalisasi params range: {from,count} | [from,count] | number(from)
const parseRangeParams = (
	params: unknown,
): {
	from: number | undefined
	count: number | undefined
} => {
	const num = (value: unknown): number | undefined =>
		typeof value === 'number' && Number.isFinite(value) ? value : undefined
	if (typeof params === 'number') return { from: num(params), count: undefined }
	if (Array.isArray(params))
		return { from: num(params[0]), count: num(params[1]) }
	if (params && typeof params === 'object') {
		const record = params as Record<string, unknown>
		return { from: num(record.from), count: num(record.count) }
	}
	return { from: undefined, count: undefined }
}

const rpc = new JSONRPCServer()

rpc.addMethod('echo', (message: any) => {
	return message
})

// Block

rpc.addMethod('nex_getBlockByHash', async (hash: string): Promise<any> => {
	const block = await getBlockByHash(hash!)
	return block ? toRpcBlock(block) : block
})

rpc.addMethod('nex_getBlockByHeight', async (blockNumber: number) => {
	const block = await getBlockByHeight(blockNumber!)
	return block ? toRpcBlock(block) : block
})

rpc.addMethod('nex_getBlockTransactionByHeight', async (height: number) => {
	const block = (await getBlockByHeight(height)) as Block
	return block.block.transactions.length
})

rpc.addMethod('nex_getBlockTransactionByHash', async (hash: string) => {
	const block = (await getBlockByHash(hash)) as Block
	return block.block.transactions.length
})

rpc.addMethod('nex_getBlockState', async () => {
	return await getBlockState()
})

rpc.addMethod('nex_getCurrentBlock', async () => {
	const block = await getCurrentBlock()
	return block ? toRpcBlock(block) : block
})

rpc.addMethod('nex_getChainId', async () => {
	return CHAIN_ID
})

// Explorer: daftar blok terbaru (dihitung dari currentBlockHeight di state)
// Params: number(count) | {count} | [count] | kosong
// Return: blockSummary[] JSON polos
rpc.addMethod('nex_getRecentBlocks', async (params?: unknown) => {
	const state = await getBlockState()
	if (!state) return []
	return await fetchBlockRange(
		state.currentBlockHeight,
		parseCount(params) ?? 10,
	)
})

// Explorer: pagination blok dari height `from` ke bawah
// Params: {from, count} | [from, count] | number(from)
// Return: blockSummary[] JSON polos
rpc.addMethod('nex_getBlocksRange', async (params?: unknown) => {
	const { from, count } = parseRangeParams(params)
	if (from === undefined) return []
	return await fetchBlockRange(from, count ?? 10)
})

// Explorer: transaksi yang masih menunggu di mempool (maks 100)
// Return: TxInterface[] JSON polos
rpc.addMethod('nex_getMempool', async () => {
	return await loadMempool()
})

// Wallet: tx pending MILIK SATU alamat saja (indeks `mpf:<from>:`, ≤16 entri).
// Aditif — `nex_getMempool` tetap apa adanya untuk explorer. Tanpa method ini
// wallet harus mengunduh pool global yang dipotong 100 entri, sehingga tx
// pending pengirim bisa hilang dari Riwayat saat mempool ramai.
rpc.addMethod('nex_getPendingByAddress', async (address: string) => {
	if (typeof address !== 'string' || !isValidAddress(address)) return []
	return await getPendingBySender(address)
})

// Status sinkronisasi P2P (JSON polos, BUKAN hex). `syncing: true` berarti
// `nex_getWork` sementara ditolak sampai rantai menyusul peer (IBD). Bila P2P
// mati atau node sudah menyusul, `syncing` bernilai false dan mining normal.
// Lihat `src/core/events/syncState.ts`.
rpc.addMethod('nex_getSyncStatus', () => {
	return getSyncStatus()
})

// Peer observability (JSON polos, BUKAN hex).
// Tidak mengekspor data sensitif; hanya status jaringan peer yang terhubung.
rpc.addMethod('nex_getPeerInfo', () => {
	return getPeerStateSnapshot()
})

// Account

rpc.addMethod('nex_getPendingReserve', async (address: string) => {
	return await getPendingReserve(address)
})

rpc.addMethod('nex_getAccount', async (address: string) => {
	return await getAccount(address)
})

rpc.addMethod('nex_getBalance', async (address: string) => {
	const account = await getAccount(address)
	// Presisi penuh, tanpa artefak floating point:
	// `toNxc(balance).toFixed(18)` sebelumnya membagi float lalu membulatkan
	// ke 18 digit — menghasilkan ekor seperti "100.00049999999901" untuk
	// saldo yang sebenarnya bulat. `formatNxcWithUnit` memotong string di
	// posisi titik desimal yang tepat.
	return formatNxcWithUnit(account?.balance!)
})

// Nonce akun (angka polos, agar mudah dipakai wallet client)
rpc.addMethod('nex_getNonceAccount', async (address: string) => {
	const account = await getAccount(address)
	return account?.nonce ?? 0
})

/**
 * Nonce yang DIPERLUKAN transaksi berikutnya = nonce akun + jumlah transaksi
 * sender yang masih pending di mempool.
 *
 * Aturannya sama persis dengan `validateTransactionNonce`. Tanpa penambahan
 * jumlah pending ini, `nex_getNonceAccount` hanya memberi nonce blok yang
 * sudah dikonfirmasi, sehingga transaksi ke-2 dari akun yang sama SELALU
 * ditolak node ("expected 1, got 0") sampai blok berikutnya ter-mining.
 *
 * Dihitung di server supaya wallet tidak perlu mengunduh seluruh mempool
 * hanya untuk menghitung transaksinya sendiri.
 *
 * P1: `pendingCount` diambil dari indeks per-pengirim (`countPendingBySender`),
 * BUKAN `loadMempool().filter(...)` yang terpotong 100 entri global — kalau
 * mempool ramai, angka palsu kecil membuat wallet mengulang nonce yang sama
 * dan transaksinya ditolak (atau, pada validator, lolos ganda). Nilai kini
 * identik dengan hasil `validateTransactionNonce`.
 */
rpc.addMethod('nex_getNextNonce', async (address: string) => {
	const account = await getAccount(address)
	const pendingCount = await countPendingBySender(address)
	return (account?.nonce ?? 0) + pendingCount
})

// Transaction

rpc.addMethod('nex_getTransactionCount', async (address: string) => {
	const account = (await getAccount(address)) as structBalance
	return account?.transactionCount
})

rpc.addMethod('nex_getTransactionByTxHash', async (txHash: string) => {
	return await getHistoryByTxHash(txHash)
})

/**
 * Riwayat alamat — DUA bentuk parameter, keduanya sah:
 *
 *   "NxC..."                              → { count, history }        (lama)
 *   { address, page?, pageSize? }         → { count, history, page, pageSize, totalPages }
 *
 * Bentuk string DIPERTAHANKAN apa adanya karena explorer (`api/methods.ts`),
 * `explorer/scripts/smoke.ts`, dan `scripts/stateCheck.ts` memakainya, dan
 * explorer memaginasi di sisi klien. Wallet memakai bentuk objek supaya tidak
 * lagi menarik seluruh riwayat satu alamat sekaligus.
 *
 * `count` tetap berarti TOTAL di kedua bentuk — bukan panjang halaman — agar
 * "halaman 3 dari 47" bisa dihitung tanpa panggilan kedua.
 */
rpc.addMethod('nex_getTransactionsByAddress', async (params?: unknown) => {
	if (typeof params === 'string') return await getHistoryByAddress(params)

	const query = (params ?? {}) as Record<string, unknown>
	const address = typeof query.address === 'string' ? query.address : ''
	if (address === '')
		throw new Error(
			'nex_getTransactionsByAddress: address wajib diisi (string alamat atau {address, page?, pageSize?})',
		)

	return await getHistoryByAddress(address, {
		page: typeof query.page === 'number' ? query.page : undefined,
		pageSize: typeof query.pageSize === 'number' ? query.pageSize : undefined,
	})
})

rpc.addMethod('nex_sendTransaction', async (data: string) => {
	const decodedData: TxInterface = decodeTx(data)
	return await addTxToMempool(decodedData)
})

// Kirim transaksi yang SUDAH di-sign di client (browser wallet).
// Node tidak memegang private key — hanya memvalidasi signature & memasukkan ke mempool.
// Return: { status, txHash, error? }
rpc.addMethod('nex_sendRawTransaction', async (data: string) => {
	try {
		if (typeof data !== 'string' || data.length === 0) {
			return { status: false, error: 'Invalid raw transaction data' }
		}
		const decodedData: TxInterface = decodeTx(data)

		// Pastikan field wajib ada sebelum validasi signature
		if (!decodedData.txHash || !decodedData.sign) {
			return { status: false, error: 'Transaction is not signed' }
		}

		const result = await addTxToMempool(decodedData)
		return {
			status: result,
			txHash: decodedData.txHash,
			error: result ? undefined : 'Transaction rejected by mempool',
		}
	} catch (error) {
		return {
			status: false,
			error: error instanceof Error ? error.message : 'Unknown error',
		}
	}
})

// `nex_createWallet` DIHAPUS. Node tidak boleh punya wallet/akun sendiri:
// mining sepenuhnya keyless (miner mengirim `minerAddress` ke `nex_getWork`),
// dan genesis membayar ke burned address tanpa wallet node. Method itu hanya
// membuat akun saldo 0 lalu mengembalikan mnemonic ke pemanggil — tidak ada
// konsumen, dan keberadaannya menyiratkan node memegang kunci.

// Mining (job eksternal) — node menyusun template + difficulty adaptif
// target 60 detik; miner eksternal yang menghitung PoW lewat HTTP sehingga
// RPC tetap hidup selama mining. Lihat nexchain/miner/work.ts.
// Params getWork: {minerAddress} | [minerAddress] | minerAddress | kosong
//   → {status, jobId, payload, difficulty: "0x…", height, ...}
// Params submitWork: {jobId, nonce, hash} → {status, height?, hash?, error?}
rpc.addMethod('nex_getWork', async (params?: unknown) => {
	return await getWork(params)
})

rpc.addMethod('nex_submitWork', async (params?: unknown) => {
	return await submitWork(params)
})

// Statistik mining in-memory (bukan state rantai). Read-only, tanpa auth.
// Angka hilang saat restart — memang observabilitas proses, bukan konsensus.
rpc.addMethod('nex_getMiningStats', () => {
	return getMiningStats()
})

// Telemetry miner (hashrate). Hanya menyimpan angka di memori; miner boleh
// gagal melapor tanpa memengaruhi `nex_submitWork`.
rpc.addMethod('nex_reportMining', (params?: unknown) => {
	return reportMining(params)
})

/**
 * Uji kredensial method tulis — TIDAK mengerjakan apa pun.
 *
 * KENAPA ada: wallet perlu membuktikan kredensial RPC-nya benar SEBELUM
 * transaksi pertama gagal. Method baca tidak bisa dipakai karena tidak pernah
 * meminta auth, dan `nex_getWork` terlalu berat — ia menyusun template blok
 * dan membuat job yang harus menunggu TTL untuk kedaluwarsa.
 *
 * Terdaftar di `WRITE_METHODS` (`src/rpc/authLogic.ts`) supaya middleware auth
 * memperlakukannya sama persis dengan method tulis sungguhan. Efek sampingnya
 * nol, jadi aman dipanggil berkali-kali; rate limiter global tetap berlaku.
 */
rpc.addMethod('nex_authCheck', () => {
	return { status: true }
})

export { rpc }
