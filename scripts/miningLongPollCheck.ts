/**
 * Gerbang regresi "mining stats + long-poll `nex_getWork`".
 *
 * Jalankan:  bun run check:mining
 *
 * Yang dibuktikan:
 *
 *   1. `nex_getWork` biasa tetap mengembalikan job (baseline).
 *   2. Long-poll dengan `jobId` yang masih aktif TERTAHAN, lalu bangun saat
 *      `publishTip()` (event netral, bukan blok P2P) dan mengembalikan job
 *      yang sama bila tip belum berubah.
 *   3. `jobId` basi / tidak dikirim TIDAK menahan response (langsung jawab).
 *   4. Request long-poll kedua untuk alamat yang sama langsung dijawab —
 *      satu waiter per alamat.
 *   5. Registry waiter: timeout, cap `MAX_WORK_WAITERS`, dan wake-all.
 *   6. Statistik mining (`nex_getMiningStats`) dan telemetry hashrate
 *      (`nex_reportMining`) terisi, serta input invalid ditolak.
 *
 * Memakai `NEX_DATA_DIR` sementara (LevelDB nyata, dibuang setelahnya).
 * Modul DB diimpor SESUDAH env diset.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let pass = 0
let fail = 0
const ok = (name: string, cond: boolean, extra = ''): void => {
	if (cond) {
		pass++
		console.log(`  v  ${name}`)
	} else {
		fail++
		console.log(`  X  ${name}${extra ? `  [${extra}]` : ''}`)
	}
}

const delay = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms))

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nex-mining-'))
process.env.NEX_DATA_DIR = tmpDir

const { rocksState } = await import('src/core/state/db/chain')
const { rocksHistory } = await import('src/core/state/db/chain')
const { rocksBlock } = await import('src/core/state/db/chain')
const { rocksJournal } = await import('src/core/state/db/chain')
const { getGenesisBlock } = await import('src/core/block/genesis')
const { putAccount } = await import('src/core/state/account/putAccount')
const { saveBlock } = await import('src/core/state/storage/block/saveBlock')
const { getWork, reportMining } = await import('src/core/consensus/work')
const { MAX_WORK_WAITERS, resetWorkWaiters, waitForWorkChange } =
	await import('src/core/consensus/workWaiters')
const { getMiningStats, resetMiningStats } =
	await import('src/core/consensus/miningStats')
const { publishTip } = await import('src/core/events/nodeEvents')

await rocksState.open()
await rocksHistory.open()
await rocksBlock.open()
await rocksJournal.open()

const MINER = `NxC${'ab'.repeat(20)}`
const OTHER = `NxC${'cd'.repeat(20)}`

// Bootstrap genesis lewat jalur yang sama dengan `server.ts` / gate reorg.
{
	const genesis = getGenesisBlock()
	const receiver = genesis.block.coinbaseTransaction.receiver
	await putAccount(receiver, {
		address: receiver,
		balance: genesis.block.coinbaseTransaction.amount,
		transactionCount: 1,
		lastTransactionDate: 1_700_000_000_000,
		nonce: 0,
	})
	ok('bootstrap genesis tersimpan', (await saveBlock(genesis)) === true)
}

resetMiningStats()
resetWorkWaiters()

// ---------------------------------------------------------------------------
// 1. Baseline getWork
// ---------------------------------------------------------------------------
console.log('\nGROUP 1 — getWork biasa:')

const normal = await getWork({ minerAddress: MINER })
ok(
	'getWork biasa mengembalikan job',
	normal.status === true && normal.jobId.length === 64,
	JSON.stringify(normal),
)
if (!normal.status) {
	console.log('  (tidak bisa lanjut tanpa job)')
	process.exit(1)
}
ok(
	'payload adalah hex genap & non-kosong',
	/^[0-9a-f]+$/.test(normal.payload) && normal.payload.length % 2 === 0,
)

// ---------------------------------------------------------------------------
// 2. Long-poll ditahan lalu dibangunkan publishTip
// ---------------------------------------------------------------------------
console.log('\nGROUP 2 — long-poll ditahan lalu dibangunkan:')

const longPoll = getWork({
	minerAddress: MINER,
	longPoll: true,
	jobId: normal.jobId,
	timeoutMs: 5_000,
})
const settledEarly = await Promise.race([
	longPoll.then(() => true),
	delay(100).then(() => false),
])
ok('request ditahan sebelum tip berubah', settledEarly === false)

publishTip()
const woken = await longPoll
ok(
	'publishTip membangunkan waiter',
	woken.status === true && woken.jobId === normal.jobId,
	woken.status ? woken.jobId : woken.error,
)

// ---------------------------------------------------------------------------
// 3. jobId basi / tidak ada tidak menahan
// ---------------------------------------------------------------------------
console.log('\nGROUP 3 — jobId basi / kosong:')

const startedStale = Date.now()
const stale = await getWork({
	minerAddress: MINER,
	longPoll: true,
	jobId: 'deadbeef',
	timeoutMs: 5_000,
})
ok(
	'jobId basi langsung dijawab',
	stale.status === true && Date.now() - startedStale < 1_000,
	`${Date.now() - startedStale}ms`,
)

const startedNoId = Date.now()
const noId = await getWork({
	minerAddress: MINER,
	longPoll: true,
	timeoutMs: 5_000,
})
ok(
	'tanpa jobId langsung dijawab',
	noId.status === true && Date.now() - startedNoId < 1_000,
	`${Date.now() - startedNoId}ms`,
)

// ---------------------------------------------------------------------------
// 4. Satu waiter per alamat
// ---------------------------------------------------------------------------
console.log('\nGROUP 4 — satu waiter per alamat:')

const otherJob = await getWork({ minerAddress: OTHER })
if (!otherJob.status) {
	console.log('  (tidak bisa lanjut: job OTHER gagal)')
	process.exit(1)
}
const firstWaiter = getWork({
	minerAddress: OTHER,
	longPoll: true,
	jobId: otherJob.jobId,
	timeoutMs: 5_000,
})
await delay(100)
const startedSecond = Date.now()
const second = await getWork({
	minerAddress: OTHER,
	longPoll: true,
	jobId: otherJob.jobId,
	timeoutMs: 5_000,
})
ok(
	'request kedua langsung dijawab (tidak menumpuk waiter)',
	second.status === true && Date.now() - startedSecond < 1_000,
	`${Date.now() - startedSecond}ms`,
)
publishTip()
await firstWaiter

// ---------------------------------------------------------------------------
// 5. Registry waiter murni
// ---------------------------------------------------------------------------
console.log('\nGROUP 5 — registry waiter:')

const timeoutReason = await waitForWorkChange({
	minerAddress: `NxC${'11'.repeat(20)}`,
	timeoutMs: 20,
})
ok('timeout mengembalikan reason timeout', timeoutReason === 'timeout')

const pending = Array.from({ length: MAX_WORK_WAITERS }, (_, index) =>
	waitForWorkChange({
		minerAddress: `NxC${index.toString(16).padStart(40, '0')}`,
		timeoutMs: 5_000,
	}),
)
const overflow = await waitForWorkChange({
	minerAddress: `NxC${'ff'.repeat(20)}`,
	timeoutMs: 5_000,
})
ok('cap waiter mengembalikan overflow', overflow === 'overflow')
resetWorkWaiters()
const allWoken = await Promise.all(pending)
ok(
	'reset/wake-all membangunkan semua waiter',
	allWoken.every((reason) => reason === 'superseded'),
)

// ---------------------------------------------------------------------------
// 6. Statistik + telemetry
// ---------------------------------------------------------------------------
console.log('\nGROUP 6 — statistik + telemetry:')

const stats = getMiningStats()
ok('workRequests terisi', stats.workRequests >= 4, String(stats.workRequests))
ok(
	'longPollRequests terisi',
	stats.longPollRequests >= 3,
	String(stats.longPollRequests),
)
ok(
	'longPollWakes terisi',
	stats.longPollWakes >= 2,
	String(stats.longPollWakes),
)
ok(
	'activeWaiters kembali 0',
	stats.activeWaiters === 0,
	String(stats.activeWaiters),
)
ok('lastJob terisi', stats.lastJob !== null)

const reported = reportMining({
	minerAddress: MINER,
	hashRate: 1_234.5,
	jobId: normal.jobId,
	height: normal.height,
})
ok('nex_reportMining menerima laporan valid', reported.status === true)
const withTelemetry = getMiningStats()
ok(
	'telemetry miner tersimpan',
	withTelemetry.miners.some(
		(entry) =>
			entry.minerAddress === MINER &&
			entry.hashRate === 1_234.5 &&
			entry.height === normal.height,
	),
)
ok(
	'hashRate negatif ditolak',
	reportMining({ minerAddress: MINER, hashRate: -1 }).status === false,
)
ok(
	'alamat invalid ditolak',
	reportMining({ minerAddress: 'NxCzz', hashRate: 1 }).status === false,
)

// ---------------------------------------------------------------------------
// teardown
// ---------------------------------------------------------------------------
resetWorkWaiters()
await rocksState.close().catch(() => undefined)
await rocksHistory.close().catch(() => undefined)
await rocksBlock.close().catch(() => undefined)
await rocksJournal.close().catch(() => undefined)
try {
	fs.rmSync(tmpDir, { recursive: true, force: true })
} catch {
	console.log(`  (catatan) tidak bisa menghapus ${tmpDir} — dilewati`)
}

console.log(`\n  ============ ${pass} OK / ${fail} FAIL ============`)
process.exit(fail > 0 ? 1 : 0)
